// MCP level: the compiled server (`dist/index.js`) over stdio, against a 127.0.0.1 boat mock. Tool results
// that contain secrets (command output, echoed input, doctor output) come back redacted.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SandboxManager } from "../src/sandboxes.ts";
import { FakeBoat, FakeT3 } from "./helpers/fake-boat.ts";
import { ROUND4_KEPT, ROUND4_SECRETS, ROUND4_STDOUT } from "./helpers/round4.ts";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const KEY = `boat_${"Mk4Nq8".repeat(6)}`;
const OAT = `sk-ant-oat01-${"Hj5Kl6".repeat(10)}`;
const OAI = `sk-proj-${"Vb3Nm4".repeat(8)}`;
const GH = `ghp_${"A1b2C3d4".repeat(5)}`;
const PAIR = "Pz8-Qx7-Rw6-PAIR";

const SECRET_OUTPUT = [
  `CLAUDE_CODE_OAUTH_TOKEN=${OAT}`,
  `OPENAI_API_KEY=${OAI}`,
  `remote: https://x-access-token:${GH}@github.com/natedog23z/t3boat.git`,
  `{"credential":"${PAIR}","label":"t3boat t"}`,
  `curl -H "Authorization: Bearer ${KEY}" https://boat.dev/api/v1/sandboxes`,
].join("\n");

const EMAIL = "owner.person@example.com";
const allSecrets = [KEY, OAT, OAI, GH, PAIR];
const creates = (requests: string[]) => requests.filter((r) => r === "POST /sandboxes");
const textOf = (r: any): string => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

describe("MCP tool results are redacted", { skip: !existsSync(server) && "dist/index.js missing (run npm run build)" }, () => {
  let http: Server;
  let dir: string;
  let client: Client;
  let proxyMode: "off" | "forbidden" | "email" = "off";
  const requests: string[] = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-mcp-"));
    // A managed sandbox record (keepAlive, so the reaper leaves it alone), written by the real manager.
    const seed = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: dir, env: { T3BOAT_T3_VERSION: "0.0.0-test" } });
    await seed.create({ name: "t", keepAlive: true });

    http = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/sandboxes/sbx_1/commands") {
          const cmd = JSON.parse(body || "{}").command ?? "";
          // Only the test's own command returns secrets; reaper scans get an unreadable listing.
          res.end(
            JSON.stringify(
              cmd === "print-secrets"
                ? { ok: true, exitCode: 0, stdout: SECRET_OUTPUT, stderr: `token ${OAT}` }
                : cmd === "print-round4"
                  ? { ok: true, exitCode: 0, stdout: ROUND4_STDOUT, stderr: ROUND4_STDOUT }
                  : { ok: true, exitCode: 1, stdout: "", stderr: "" },
            ),
          );
        } else if (req.url === "/ai-proxy") {
          if (proxyMode === "email") {
            res.statusCode = 500;
            res.end(JSON.stringify({ ok: false, error: { code: "internal", message: `account ${EMAIL} is locked` } }));
          } else if (proxyMode === "forbidden") {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, error: { code: "api_key_action_forbidden", message: "needs account.admin" } }));
          } else res.end(JSON.stringify({ ok: true, enabled: false, org: false, accountId: "usr_1" }));
        } else if (req.url?.startsWith("/sandboxes/sbx_1")) {
          res.end(JSON.stringify({ ok: true, sandbox: { id: "sbx_1", state: "ready" } }));
        } else {
          res.end(JSON.stringify({ ok: true, sandboxes: [], pageInfo: { hasMore: false } }));
        }
      });
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        BOAT_API_KEY: KEY,
        BOAT_API_BASE: base,
        T3BOAT_STATE_DIR: dir,
        T3BOAT_ALLOWED_OWNERS: "natedog23z",
        T3BOAT_SKIP_LINK: "1",
        T3BOAT_T3_CLI: join(dir, "no-t3"),
        T3BOAT_T3_HOME: join(dir, "t3home"),
        T3BOAT_REAP_INTERVAL_SECONDS: "3600",
      },
      stderr: "ignore",
    });
    client = new Client({ name: "t3boat-test", version: "0.0.0" });
    await client.connect(transport);
  });

  after(async () => {
    await client?.close().catch(() => {});
    await new Promise<void>((r) => http.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists boat_doctor and publishes RE2-safe parameter schemas (no Perl lookarounds)", async () => {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "boat_doctor"));
    for (const tool of tools) {
      const schemaJson = JSON.stringify(tool.inputSchema ?? {});
      assert.ok(
        !/\(\?[<!=]/.test(schemaJson),
        `${tool.name} inputSchema contains unsupported RE2/Perl lookaround: ${schemaJson}`,
      );
    }
  });

  it("still rejects unsafe git refs at runtime via isValidRef", async () => {
    for (const badRef of ["-leading-dash", "a..b", "foo.lock", "a//b"]) {
      const r = await client.callTool({
        name: "boat_sandbox_create",
        arguments: { repo: "https://github.com/natedog23z/t3boat.git", ref: badRef },
      });
      assert.equal(r.isError, true, `expected rejection for ref ${badRef}`);
      assert.match(textOf(r), /ref must be/);
    }
    assert.deepEqual(creates(requests), []);
  });

  it("boat_sandbox_exec output", async () => {
    const r = await client.callTool({ name: "boat_sandbox_exec", arguments: { id: "sbx_1", command: "print-secrets" } });
    const out = textOf(r);
    assert.equal(r.isError, undefined, out);
    for (const s of allSecrets) assert.ok(!out.includes(s), `leaked ${s.slice(0, 12)}…: ${out}`);
    assert.match(out, /CLAUDE_CODE_OAUTH_TOKEN=\*\*\*/);
    assert.match(out, /\\"credential\\":\*\*\*/);
    // JSON escaping survives redaction
    assert.doesNotThrow(() => JSON.parse(out));
  });

  it("boat_sandbox_exec: empty assignments, lowercase/prefixed labels and PEM keys (QA round 4)", async () => {
    const r = await client.callTool({ name: "boat_sandbox_exec", arguments: { id: "sbx_1", command: "print-round4" } });
    const out = textOf(r);
    assert.equal(r.isError, undefined, out);
    const parsed = JSON.parse(out);
    for (const s of ROUND4_SECRETS) assert.ok(!out.includes(s), `leaked ${s}: ${out}`);
    for (const stream of [parsed.stdout, parsed.stderr]) {
      const lines = String(stream).split("\n");
      for (const k of ROUND4_KEPT) assert.ok(lines.includes(k), `lost ${k}: ${stream}`);
    }
  });

  it("errors that echo input", async () => {
    const r = await client.callTool({ name: "boat_sandbox_exec", arguments: { id: OAT, command: "true" } });
    const out = textOf(r);
    assert.equal(r.isError, true);
    assert.match(out, /no managed sandbox \*\*\*/);
    assert.ok(!out.includes(OAT));
  });

  it("boat_sandbox_list", async () => {
    const out = textOf(await client.callTool({ name: "boat_sandbox_list", arguments: { refresh: false } }));
    assert.match(out, /sbx_1/);
    for (const s of allSecrets) assert.ok(!out.includes(s));
  });

  for (const strict of [false, true]) {
    it(`boat_doctor fails clearly when the proxy is off${strict ? " (strict)" : ""}, without printing the key`, async () => {
      proxyMode = "off";
      const r = await client.callTool({ name: "boat_doctor", arguments: strict ? { strict } : {} });
      const out = textOf(r);
      assert.equal(r.isError, true);
      assert.match(out, /FAIL +aiProxy/);
      assert.match(out, /boat ai proxy on/);
      assert.ok(!out.includes(KEY));
    });
  }

  it("boat_doctor: a 403 on the proxy switch is a warning, not an error result", async () => {
    proxyMode = "forbidden";
    const r = await client.callTool({ name: "boat_doctor", arguments: {} });
    const out = textOf(r);
    assert.equal(r.isError, undefined, out);
    assert.match(out, /UNKNOWN \(warning\) aiProxy: AI credentials proxy state could not be verified/);
    assert.match(out, /doctor: ok with warnings/);
    assert.ok(!out.includes(KEY));
  });

  it("boat_doctor strict: true turns the 403 into an error result", async () => {
    proxyMode = "forbidden";
    const r = await client.callTool({ name: "boat_doctor", arguments: { strict: true } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /UNKNOWN \(strict: failure\) aiProxy/);
  });

  describe("create rejects credential env before any boat call", () => {
    for (const [what, env] of [
      ["a credential name", { CLAUDE_CODE_OAUTH_TOKEN: OAT }],
      ["a secret-shaped value under an ordinary name", { FOO: OAT }],
      ["HTTP_AUTHORIZATION with a Basic credential", { HTTP_AUTHORIZATION: `Basic ${OAT}` }],
      ["a Basic credential under a neutral name", { UPSTREAM: "Basic dXNlcjpwYXNz" }],
    ] as const) {
      it(what, async () => {
        const before = creates(requests).length;
        const r = await client.callTool({ name: "boat_sandbox_create", arguments: { repo: "none", env } });
        const out = textOf(r);
        assert.equal(r.isError, true, out);
        assert.match(out, /env must not carry credentials/);
        assert.ok(!out.includes(OAT) && !out.includes("dXNlcjpwYXNz"), out);
        assert.equal(creates(requests).length, before, "a sandbox create reached boat");
      });
    }
  });

  it("input validation errors (zod) are redacted", async () => {
    const r = await client.callTool({ name: "boat_sandbox_create", arguments: { repo: "none", size: OAI } });
    const out = textOf(r);
    assert.equal(r.isError, true);
    assert.match(out, /Input validation error/);
    assert.ok(!out.includes(OAI), out);
    const r2 = await client.callTool({ name: "boat_sandbox_exec", arguments: { id: "sbx_1", command: "x", timeoutSeconds: OAI } });
    assert.equal(r2.isError, true);
    assert.ok(!textOf(r2).includes(OAI), textOf(r2));
  });

  it("an unknown tool named like a secret is redacted", async () => {
    const r = await client.callTool({ name: OAI, arguments: {} }).catch((e: Error) => ({ isError: true, content: [{ type: "text", text: e.message }] }));
    assert.ok(!textOf(r).includes(OAI), textOf(r));
  });

  it("boat_doctor never echoes upstream error text (account email)", async () => {
    proxyMode = "email";
    const out = textOf(await client.callTool({ name: "boat_doctor", arguments: {} }));
    assert.match(out, /boat answered HTTP 500 internal/);
    assert.ok(!out.includes(EMAIL) && !out.includes("locked"), out);
    proxyMode = "off";
  });
});

describe("MCP server without BOAT_API_KEY", { skip: !existsSync(server) && "dist/index.js missing (run npm run build)" }, () => {
  let dir: string;
  let client: Client;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-mcp-nokey-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        BOAT_API_BASE: "http://127.0.0.1:9",
        T3BOAT_STATE_DIR: dir,
        T3BOAT_ALLOWED_OWNERS: "natedog23z",
        T3BOAT_SKIP_LINK: "1",
        T3BOAT_T3_CLI: join(dir, "no-t3"),
        T3BOAT_T3_HOME: join(dir, "t3home"),
      },
      stderr: "ignore",
    });
    client = new Client({ name: "t3boat-test", version: "0.0.0" });
    await client.connect(transport);
  });
  after(async () => {
    await client?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts, and boat_doctor reports the missing key", async () => {
    const r = await client.callTool({ name: "boat_doctor", arguments: {} });
    const out = textOf(r);
    assert.equal(r.isError, true);
    assert.match(out, /FAIL +boatKeySet: BOAT_API_KEY is not set/);
  });

  for (const [name, args] of [
    ["boat_sandbox_list", {}],
    ["boat_sandbox_create", { repo: "none" }],
    ["boat_sandbox_exec", { id: "x", command: "true" }],
    ["boat_sandbox_destroy", { id: "x" }],
    ["boat_sandbox_configure", { id: "x", keepAlive: true }],
  ] as const) {
    it(`${name} answers with a clear "BOAT_API_KEY is not set" error`, async () => {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /BOAT_API_KEY is not set/);
    });
  }
});

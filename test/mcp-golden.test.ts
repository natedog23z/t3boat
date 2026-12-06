// MCP level: the new golden-boot tools (boat_bake, boat_sandbox_resume) on the compiled server (`dist/index.js`)
// over stdio, against a 127.0.0.1 boat mock whose errors echo secrets. Results come back redacted.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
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

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const KEY = `boat_${"Zx4Cv8".repeat(6)}`;
const OAT = `sk-ant-oat01-${"Qw5Er6".repeat(10)}`;
const GH = `ghp_${"P1o2I3u4".repeat(5)}`;
const textOf = (r: any): string => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

function stateText(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
}

describe("golden-boot MCP tools are redacted", { skip: !existsSync(server) && "dist/index.js missing (run npm run build)" }, () => {
  let http: Server;
  let dir: string;
  let client: Client;
  const requests: string[] = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-mcp-golden-"));
    const seed = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: dir, env: { T3BOAT_T3_VERSION: "0.0.0-test" } });
    await seed.create({ name: "t", keepAlive: true });

    http = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        const err = (status: number, code: string, message: string) => {
          res.statusCode = status;
          res.end(JSON.stringify({ ok: false, error: { code, message } }));
        };
        if (req.method === "POST" && req.url === "/sandboxes") {
          err(400, "invalid_env", `bad env CLAUDE_CODE_OAUTH_TOKEN=${OAT} for https://x-access-token:${GH}@github.com/a/b.git`);
        } else if (req.method === "POST" && req.url === "/sandboxes/sbx_1/resume") {
          err(409, "resume_failed", `resume failed: Authorization: Bearer ${KEY}`);
        } else if (req.url === "/sandboxes/sbx_1") {
          res.end(JSON.stringify({ ok: true, sandbox: { id: "sbx_1", state: "archived", labels: {} } }));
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
        T3BOAT_SKIP_LINK: "1",
        T3BOAT_T3_VERSION: "0.0.0-test",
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

  it("lists boat_bake and boat_sandbox_resume", async () => {
    const { tools } = await client.listTools();
    for (const name of ["boat_bake", "boat_sandbox_resume"]) assert.ok(tools.some((t) => t.name === name), name);
  });

  it("boat_bake: a boat error echoing secrets comes back redacted", async () => {
    const r = await client.callTool({ name: "boat_bake", arguments: {} });
    const out = textOf(r);
    assert.equal(r.isError, true, out);
    assert.match(out, /invalid_env/);
    for (const s of [OAT, GH, KEY]) assert.ok(!out.includes(s), `leaked ${s.slice(0, 10)}…: ${out}`);
    assert.ok(requests.includes("POST /sandboxes"));
  });

  it("boat_sandbox_resume: resumes through boat; its error is redacted in the result and in state", async () => {
    const r = await client.callTool({ name: "boat_sandbox_resume", arguments: { id: "sbx_1" } });
    const out = textOf(r);
    assert.equal(r.isError, true, out);
    assert.match(out, /resume_failed/);
    assert.ok(requests.includes("POST /sandboxes/sbx_1/resume"));
    assert.ok(!out.includes(KEY), out);
    const disk = stateText(dir);
    for (const s of [OAT, GH, KEY]) assert.ok(!disk.includes(s), `state leaked ${s.slice(0, 10)}…`);
  });
});

describe("boat_bake reports bakeSandboxDeleted", { skip: !existsSync(server) && "dist/index.js missing (run npm run build)" }, () => {
  let http: Server;
  let dir: string;
  let client: Client;
  const requests: string[] = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-mcp-bake-"));
    http = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        const ok = (v: unknown) => res.end(JSON.stringify({ ok: true, ...(v as object) }));
        const sb = { id: "sbx_b", state: "ready", labels: {} };
        if (req.method === "POST" && req.url === "/sandboxes") ok({ sandbox: { ...sb, state: "provisioning" } });
        else if (req.method === "GET" && req.url === "/sandboxes/sbx_b") ok({ sandbox: sb });
        else if (req.method === "POST" && req.url === "/sandboxes/sbx_b/commands") ok({ exitCode: 0, stdout: "install done\nT3BOAT_TOOLS=ok\n", stderr: "" });
        else if (req.method === "PATCH" && req.url === "/sandboxes/sbx_b") ok({ sandbox: sb });
        else if (req.method === "POST" && req.url === "/saved-snapshots") {
          const { name } = JSON.parse(body);
          ok({ snapshot: { name, status: "ready", snapshotId: "snap_1" } });
        } else if (req.method === "DELETE" && req.url === "/sandboxes/sbx_b") {
          res.statusCode = 409;
          res.end(JSON.stringify({ ok: false, error: { code: "sandbox_busy", message: "busy" } }));
        } else ok({ sandboxes: [], pageInfo: { hasMore: false } });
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
        T3BOAT_SKIP_LINK: "1",
        T3BOAT_T3_VERSION: "0.0.0-test",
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

  it("a bake whose source DELETE failed succeeds with bakeSandboxDeleted: false", async () => {
    const r = await client.callTool({ name: "boat_bake", arguments: {} });
    const out = textOf(r);
    assert.notEqual(r.isError, true, out);
    assert.ok(requests.includes("DELETE /sandboxes/sbx_b"), requests.join("\n"));
    const parsed = JSON.parse(out);
    assert.equal(parsed.bakeSandboxDeleted, false);
    assert.ok(!out.includes(KEY));
  });
});

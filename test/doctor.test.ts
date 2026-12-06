// `runDoctor` with fakes, and the compiled `t3boat doctor` against a 127.0.0.1 boat mock.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BoatError } from "../src/boat.ts";
import { type DoctorBoat, formatDoctor, runDoctor } from "../src/doctor.ts";
import { FakeT3 } from "./helpers/fake-boat.ts";

const KEY = `boat_${"Kx7".repeat(12)}`;

function boat(opts: { ping?: () => Promise<void>; proxy?: () => Promise<{ enabled: boolean; org?: boolean }> } = {}): DoctorBoat {
  return {
    ping: opts.ping ?? (async () => {}),
    getAiProxy: opts.proxy ?? (async () => ({ enabled: true, org: false })),
  };
}
const status = (r: Awaited<ReturnType<typeof runDoctor>>, name: string) => r.checks.find((c) => c.name === name)?.status;

describe("runDoctor", () => {
  it("ok when the key works, the proxy is on and nothing is forwarded", async () => {
    const r = await runDoctor({ boat: boat(), t3: new FakeT3(), env: { T3BOAT_ALLOWED_OWNERS: "acme,Other", T3BOAT_MAX_SIZE: "medium" } });
    assert.equal(r.ok, true, formatDoctor(r));
    assert.equal(status(r, "boatKeySet"), "ok");
    assert.equal(status(r, "boatKeyAccepted"), "ok");
    assert.equal(status(r, "aiProxy"), "ok");
    assert.equal(status(r, "forwardEnvUnset"), "ok");
    assert.equal(status(r, "linkedEnvironments"), "ok");
    assert.deepEqual(r.settings, { allowedOwners: ["acme", "other"], maxSize: "medium", ttlCeilingMinutes: 480 });
  });

  it("fails with a fix hint when the proxy is off", async () => {
    const r = await runDoctor({ boat: boat({ proxy: async () => ({ enabled: false, org: true }) }), t3: new FakeT3(), env: {} });
    assert.equal(r.ok, false);
    const c = r.checks.find((x) => x.name === "aiProxy")!;
    assert.equal(c.status, "fail");
    assert.match(c.detail, /off for the organization/);
    assert.match(c.fix!, /boat ai proxy on/);
  });

  it("reports the proxy as unknown (never ok) when it cannot be read", async () => {
    const r = await runDoctor({
      boat: boat({ proxy: async () => Promise.reject(new BoatError(403, "api_key_action_forbidden", "nope", false)) }),
      t3: new FakeT3(),
      env: {},
    });
    assert.equal(r.ok, false);
    assert.equal(status(r, "aiProxy"), "unknown");
    assert.match(r.checks.find((x) => x.name === "aiProxy")!.detail, /account\.admin/);
  });

  it("fails on a rejected key (401) without echoing it, and does not claim the proxy state", async () => {
    const r = await runDoctor({
      boat: boat({ ping: async () => Promise.reject(new BoatError(401, "unauthorized", `bad key ${KEY}`, false)) }),
      t3: new FakeT3(),
      env: {},
    });
    assert.equal(r.ok, false);
    assert.equal(status(r, "boatKeyAccepted"), "fail");
    assert.equal(status(r, "aiProxy"), "unknown");
    assert.ok(!JSON.stringify(r).includes(KEY));
  });

  it("fails when BOAT_API_KEY is missing", async () => {
    const r = await runDoctor({ boat: undefined, t3: new FakeT3(), env: {} });
    assert.equal(r.ok, false);
    assert.equal(status(r, "boatKeySet"), "fail");
  });

  it("fails when T3BOAT_FORWARD_ENV is set, naming only the variable", async () => {
    const r = await runDoctor({ boat: boat(), t3: new FakeT3(), env: { T3BOAT_FORWARD_ENV: "CLAUDE_CODE_OAUTH_TOKEN", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRETSECRETSECRET" } });
    assert.equal(r.ok, false);
    assert.equal(status(r, "forwardEnvUnset"), "fail");
    assert.ok(!JSON.stringify(r).includes("SECRETSECRET"));
  });
});

// ---- compiled CLI ----------------------------------------------------------------------------------
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

describe("compiled `t3boat doctor`", { skip: !existsSync(cli) && "dist/cli.js missing (run npm run build)" }, () => {
  let server: Server;
  let base: string;
  let dir: string;
  let proxy: { code: number; body: unknown };
  let pingCode = 200;
  let auth: string[] = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-doctor-"));
    server = createServer((req, res) => {
      auth.push(String(req.headers.authorization));
      res.setHeader("content-type", "application/json");
      if (pingCode !== 200) {
        res.statusCode = pingCode;
        res.end(JSON.stringify({ ok: false, error: { code: "unauthorized", message: "Send a valid bearer token." } }));
      } else if (req.url?.startsWith("/sandboxes")) {
        res.end(JSON.stringify({ ok: true, sandboxes: [], pageInfo: { hasMore: false } }));
      } else if (req.url === "/ai-proxy") {
        res.statusCode = proxy.code;
        res.end(JSON.stringify(proxy.body));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    pingCode = 200;
    auth = [];
    proxy = { code: 200, body: { ok: true, type: "ai_proxy.info", success: true, accountId: "usr_1", org: false, enabled: true, enabledAt: null, proxyUrl: "https://boat.dev/api/aiproxy" } };
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  function run(extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, "doctor"], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          BOAT_API_KEY: KEY,
          BOAT_API_BASE: base,
          T3BOAT_STATE_DIR: dir,
          T3BOAT_SKIP_LINK: "1",
          T3BOAT_T3_CLI: join(dir, "no-t3"),
          T3BOAT_T3_HOME: join(dir, "t3home"),
          ...extraEnv,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }
  const noKey = (r: { stdout: string; stderr: string }) => assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), "key printed");

  it("exits 0 when the proxy is on, and sends the key only as a bearer header", async () => {
    const r = await run();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).ok, true);
    assert.match(r.stderr, /doctor: ok/);
    assert.ok(auth.length >= 2 && auth.every((a) => a === `Bearer ${KEY}`));
    noKey(r);
  });

  it("exits 1 with a fix hint when the proxy is off", async () => {
    proxy.body = { ...(proxy.body as object), enabled: false };
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /FAIL +aiProxy/);
    assert.match(r.stderr, /fix: .*boat ai proxy on/);
    noKey(r);
  });

  it("exits 1 and reports unknown when /ai-proxy is forbidden for the key", async () => {
    proxy = { code: 403, body: { ok: false, error: { code: "api_key_action_forbidden", message: "needs account.admin" } } };
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /UNKNOWN +aiProxy/);
    noKey(r);
  });

  it("exits 1 and reports unknown when /ai-proxy has no `enabled` field", async () => {
    proxy.body = { ok: true };
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /UNKNOWN +aiProxy/);
  });

  it("exits 1 on a rejected key (401) without printing it", async () => {
    pingCode = 401;
    const r = await run();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /FAIL +boatKeyAccepted: boat rejected the key \(401\)/);
    noKey(r);
  });

  it("exits 1 when T3BOAT_FORWARD_ENV is set, without printing forwarded values", async () => {
    const r = await run({ T3BOAT_FORWARD_ENV: "CLAUDE_CODE_OAUTH_TOKEN", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRETSECRETSECRET" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /FAIL +forwardEnvUnset/);
    assert.ok(!r.stdout.includes("SECRETSECRET") && !r.stderr.includes("SECRETSECRET"));
  });

  it("runs without BOAT_API_KEY and exits 1", async () => {
    const r = await run({ BOAT_API_KEY: "" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /FAIL +boatKeySet/);
  });
});

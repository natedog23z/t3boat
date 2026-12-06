// The compiled CLI (`dist/cli.js`, built by `pretest`) against a 127.0.0.1 boat mock:
// bad minute flags never reach boat, and a failure after the VM exists still deletes it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const FAKE_OAI = `sk-proj-${"Ab3Cd4".repeat(8)}`;
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let server: Server;
let base: string;
let dir: string;
let requests: string[] = [];

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        BOAT_API_KEY: "test-key",
        BOAT_API_BASE: base,
        T3BOAT_STATE_DIR: dir,
        T3BOAT_T3_VERSION: "0.0.0-test",
        T3BOAT_SKIP_LINK: "1",
        T3BOAT_T3_CLI: join(dir, "no-t3"),
        T3BOAT_T3_HOME: join(dir, "t3home"),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("compiled CLI create", { skip: !existsSync(cli) && "dist/cli.js missing (run npm run build)" }, () => {
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-cli-create-"));
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/sandboxes") {
        res.end(JSON.stringify({ ok: true, sandbox: { id: "bx_aaaaaaaa", state: "starting" } }));
      } else if (req.method === "GET" && req.url?.startsWith("/sandboxes/bx_aaaaaaaa")) {
        // Fails right after the VM exists (not retryable).
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: { code: "internal", message: "exploded" } }));
      } else if (req.method === "DELETE") {
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end(JSON.stringify({ sandboxes: [], pageInfo: { hasMore: false } }));
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    requests = [];
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  for (const args of [["--ttl", "30m"], ["--ttl", ""], ["--ttl", "2"], ["--max-ttl", "1e3"], ["--idle", "abc"]]) {
    it(`rejects ${args.join(" ")} before any boat call`, async () => {
      const r = await runCli(["create", "--repo", "none", ...args]);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /invalid (--|ttl|idle|maxTtl)/);
      assert.deepEqual(requests, []);
    });
  }

  it("deletes the VM when setup fails right after it was created", async () => {
    const r = await runCli(["create", "--repo", "none", "--ttl", "30"]);
    assert.equal(r.code, 1);
    assert.ok(requests.includes("POST /sandboxes"), requests.join(", "));
    assert.ok(requests.includes("DELETE /sandboxes/bx_aaaaaaaa"), requests.join(", "));
    // deleted VM: tombstone, no live record
    const files = readdirSync(join(dir, "sandboxes"));
    assert.deepEqual(files.filter((f) => f.endsWith(".json")), []);
    assert.ok(files.includes("bx_aaaaaaaa.deleted"));
  });

  for (const args of [[`--api-key=${FAKE_OAI}`], [`--${FAKE_OAI}`], ["list", "--size"], ["create", `--token`, FAKE_OAI]]) {
    it(`argument errors are redacted (${args.join(" ").slice(0, 20)}…)`, async () => {
      const r = await runCli(args);
      assert.notEqual(r.code, 0);
      assert.ok(!r.stderr.includes(FAKE_OAI) && !r.stdout.includes(FAKE_OAI), r.stderr);
      assert.deepEqual(requests, []);
    });
  }
});

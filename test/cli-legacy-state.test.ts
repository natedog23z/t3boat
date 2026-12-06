// Runs the compiled CLI (`dist/cli.js list`, built by `pretest`) against a legacy state.json that holds
// credential-bearing URLs. Boat is a local mock server on 127.0.0.1; nothing leaves the machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SECRET = `p'w"d%3A:tok`;
const RAW = `https://user:${SECRET}@github.com/natedog23z/x.git`;
const OTHER = "https://bot:hunter2'@gitlab.example/acme/y.git";
const TOKEN = `ghp_${"Q7w".repeat(10)}`;

let server: Server;
let base: string;
let dir: string;
const requests: string[] = [];

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        BOAT_API_KEY: "test-key",
        BOAT_API_BASE: base,
        T3BOAT_STATE_DIR: dir,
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

describe("compiled CLI with legacy state", { skip: !existsSync(cli) && "dist/cli.js missing (run npm run build)" }, () => {
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-cli-"));
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ sandboxes: [], pageInfo: { hasMore: false } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const record = (id: string, repo: string, error: string) => ({
      sandboxId: id,
      name: id,
      phase: "failed",
      createdAt: new Date().toISOString(),
      repo,
      error,
      access: "full-access",
      idleMinutes: 10,
      ttlMinutes: 120,
      keepAlive: false,
      sawThread: false,
    });
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify([
        record("sbx_a", RAW, `clone failed:\nfatal: repository '${RAW}' not found`),
        record("sbx_b", OTHER, `boat 401: token ${TOKEN} rejected; also x-access-token:abc@github.com`),
      ]),
    );
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("list output and the rewritten state contain no credentials", async () => {
    const r = await runCli(["list"]);
    assert.equal(r.code, 0, r.stderr);
    const listed = JSON.parse(r.stdout);
    assert.equal(listed.sandboxes[0].repo, "natedog23z/x");
    assert.equal(listed.sandboxes[1].repo, "https://gitlab.example/acme/y.git");
    // Migrated into per-sandbox files; the legacy file (with credentials) is removed.
    assert.equal(existsSync(join(dir, "state.json")), false);
    const records = readdirSync(join(dir, "sandboxes")).filter((n) => n.endsWith(".json"));
    assert.deepEqual(records.sort(), ["sbx_a.json", "sbx_b.json"]);
    const rewritten = readdirSync(dir)
      .filter((n) => n !== "sandboxes" && n !== "t3home")
      .concat(records.map((n) => join("sandboxes", n)))
      .map((n) => readFileSync(join(dir, n), "utf8"))
      .join("\n");
    for (const out of [r.stdout, r.stderr, rewritten]) {
      for (const leak of [SECRET, ":tok", "%3A", "p'w", "hunter2", "user:", "bot:", TOKEN, "abc@"]) {
        assert.ok(!out.includes(leak), `${JSON.stringify(leak)} leaked in:\n${out}`);
      }
    }
    assert.ok(requests.every((q) => q.startsWith("GET /sandboxes")), requests.join(", "));
  });
});

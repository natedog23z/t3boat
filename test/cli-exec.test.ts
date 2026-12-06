// The compiled CLI's `exec` (`dist/cli.js`) against a 127.0.0.1 boat mock: output with an empty credential
// assignment, lower/mixed-case labels and a PEM private key prints as valid JSON, later lines intact, no secrets.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SandboxManager } from "../src/sandboxes.ts";
import { FakeBoat, FakeT3 } from "./helpers/fake-boat.ts";
import { ROUND4_KEPT, ROUND4_SECRETS, ROUND4_STDOUT } from "./helpers/round4.ts";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

describe("compiled CLI exec output (QA round 4)", { skip: !existsSync(cli) && "dist/cli.js missing (run npm run build)" }, () => {
  let server: Server;
  let base: string;
  let dir: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "t3boat-cli-exec-"));
    const seed = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: dir, env: { T3BOAT_T3_VERSION: "0.0.0-test" } });
    await seed.create({ name: "t", keepAlive: true });
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/sandboxes/sbx_1/commands") {
          const cmd = JSON.parse(body || "{}").command ?? "";
          res.end(JSON.stringify(cmd === "print-round4" ? { ok: true, exitCode: 0, stdout: ROUND4_STDOUT, stderr: ROUND4_STDOUT } : { ok: true, exitCode: 1, stdout: "", stderr: "" }));
        } else if (req.url?.startsWith("/sandboxes/sbx_1")) {
          res.end(JSON.stringify({ ok: true, sandbox: { id: "sbx_1", state: "ready" } }));
        } else {
          res.end(JSON.stringify({ ok: true, sandboxes: [], pageInfo: { hasMore: false } }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("prints valid JSON, keeps later lines and leaks nothing", async () => {
    const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, "exec", "sbx_1", "print-round4"], {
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
    assert.equal(r.code, 0, r.stderr);
    for (const s of ROUND4_SECRETS) assert.ok(!r.stdout.includes(s) && !r.stderr.includes(s), `leaked ${s}`);
    const parsed = JSON.parse(r.stdout);
    for (const stream of [parsed.stdout, parsed.stderr]) {
      const lines = String(stream).split("\n");
      for (const k of ROUND4_KEPT) assert.ok(lines.includes(k), `lost ${k}: ${stream}`);
    }
  });
});

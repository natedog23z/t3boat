// TTL extension, question-pending threads, idle cleanup and shared state between managers.
// Boat is the in-process fake (or a 127.0.0.1 mock server for the real client); nothing leaves the machine.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BoatClient } from "../src/boat.ts";
import { ATTENTION_JQ, isAwaitingInput, threadAttentionCommand } from "../src/bootstrap.ts";
import { type ManagedSandbox, SandboxManager } from "../src/sandboxes.ts";
import { StateStore } from "../src/state.ts";
import { FakeBoat, FakeT3, type ThreadRow, tempStateDir } from "./helpers/fake-boat.ts";

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

let state: ReturnType<typeof tempStateDir>;
beforeEach(() => {
  state = tempStateDir();
});
afterEach(() => state.cleanup());

function manager(boat: FakeBoat, env: NodeJS.ProcessEnv = {}, t3 = new FakeT3()) {
  return new SandboxManager(boat, { t3, stateDir: state.dir, env: { T3BOAT_T3_VERSION: "0.0.0-test", ...env } });
}

function records(dir = state.dir): ManagedSandbox[] {
  const d = join(dir, "sandboxes");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => JSON.parse(readFileSync(join(d, n), "utf8")));
}

/** A ready sandbox, with `patch` applied to its record (e.g. to age it). */
async function ready(m: SandboxManager, patch: Partial<ManagedSandbox> = {}, opts: Parameters<SandboxManager["create"]>[0] = {}) {
  const s = await m.create({ name: `t${Math.random().toString(36).slice(2, 6)}`, ...opts });
  m.update(s, patch);
  return s;
}

const running: ThreadRow[] = [{ threadId: "t1", title: "work", status: "running" }];
const done: ThreadRow[] = [{ threadId: "t1", title: "work", status: "completed", settled: false, updatedAt: iso(Date.now()) }];

function collect() {
  const logs: string[] = [];
  return { logs, log: (m: string) => logs.push(m) };
}

describe("TTL extension", () => {
  it("extends a busy sandbox near its deadline with PATCH ttlSeconds (extendOnly)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    assert.ok(Math.abs(Date.parse(s.expiresAt!) - (Date.parse(s.createdAt) + 120 * MIN)) < 1000);
    assert.equal(s.maxTtlMinutes, 480);
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
    const { logs, log } = collect();
    const before = Date.now();
    await m.reap(log);
    assert.equal(boat.updates.length, 1);
    assert.deepEqual(boat.updates[0], { id: s.sandboxId, input: { ttlSeconds: 30 * 60, extendOnly: true } });
    const rec = records()[0]!;
    assert.ok(Math.abs(Date.parse(rec.expiresAt!) - (before + 30 * MIN)) < 2000, rec.expiresAt);
    assert.ok(rec.ttlExtendedAt);
    assert.ok(logs.some((l) => /extended .* TTL/.test(l)), logs.join("\n"));
    assert.deepEqual(boat.deleted, []);
  });

  it("does not extend while plenty of TTL is left", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 60 * MIN) };
    await m.reap();
    assert.deepEqual(boat.updates, []);
    // the record tracks boat's deadline
    assert.ok(Math.abs(Date.parse(records()[0]!.expiresAt!) - (Date.now() + 60 * MIN)) < 2000);
  });

  it("does not extend an idle sandbox", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    boat.threads[s.sandboxId] = done;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 2 * MIN) };
    await m.reap();
    assert.deepEqual(boat.updates, []);
    assert.deepEqual(boat.deleted, []); // not idle long enough yet
  });

  it("does not extend when boat's auto-stop is disabled", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: null };
    await m.reap();
    assert.deepEqual(boat.updates, []);
  });

  it("falls back to the recorded expiry when boat does not report one", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    m.update(s, { expiresAt: iso(Date.now() + 3 * MIN) });
    boat.threads[s.sandboxId] = running;
    await m.reap();
    assert.equal(boat.updates.length, 1);
  });

  it("never extends past the hard ceiling, then stops and logs once", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "60" });
    const created = Date.now() - 50 * MIN;
    const s = await ready(m, { createdAt: iso(created) }, { ttlMinutes: 30 });
    assert.equal(s.maxTtlMinutes, 60);
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
    await m.reap();
    // only 10 minutes left to the ceiling (created + 60 min), not the 30 min step
    assert.equal(boat.updates.length, 1);
    const ttl = boat.updates[0]!.input.ttlSeconds;
    assert.ok(ttl <= 10 * 60 && ttl >= 10 * 60 - 5, String(ttl));

    // At the ceiling: no PATCH, logged once across ticks.
    m.update(s, { createdAt: iso(Date.now() - 59.5 * MIN) });
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 0.5 * MIN) };
    const { logs, log } = collect();
    await m.reap(log);
    await m.reap(log);
    assert.equal(boat.updates.length, 1);
    assert.equal(logs.filter((l) => /lifetime ceiling/.test(l)).length, 1, logs.join("\n"));
    assert.equal(records()[0]!.ttlCeilingReached, true);
  });

  it("caps a per-sandbox maxTtlMinutes by the env ceiling, and never below the initial TTL", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "240" });
    assert.equal((await ready(m, {}, { ttlMinutes: 30, maxTtlMinutes: 45 })).maxTtlMinutes, 45);
    assert.equal((await ready(m, {}, { ttlMinutes: 30, maxTtlMinutes: 1000 })).maxTtlMinutes, 240);
    assert.equal((await ready(m, {}, { ttlMinutes: 300 })).maxTtlMinutes, 300);
  });

  it("honours T3BOAT_TTL_EXTEND_MARGIN_MINUTES and keeps the step above the margin", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_EXTEND_MARGIN_MINUTES: "45", T3BOAT_TTL_EXTEND_STEP_MINUTES: "20" });
    assert.equal(m.ttlMarginMinutes, 45);
    assert.equal(m.ttlStepMinutes, 46);
    const s = await ready(m);
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 40 * MIN) };
    await m.reap();
    assert.equal(boat.updates[0]?.input.ttlSeconds, 46 * 60);
  });

  it("tolerates a PATCH failure (logged, redacted) and retries next tick", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
    const token = `ghp_${"Ab1".repeat(10)}`;
    boat.updateError = new Error(`boat 500 internal: token ${token} at https://u:pw@boat.test/x`);
    const { logs, log } = collect();
    await m.reap(log);
    assert.deepEqual(boat.updates, []);
    assert.ok(logs.some((l) => /could not extend the TTL/.test(l)), logs.join("\n"));
    for (const l of logs) {
      assert.ok(!l.includes(token) && !l.includes("pw@"), l);
    }
    assert.equal(m.list().length, 1);
    assert.deepEqual(boat.deleted, []);
    boat.updateError = undefined;
    await m.reap(log);
    assert.equal(boat.updates.length, 1);
  });
});

describe("a thread waiting on the user is not idle", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });

  it("a completed turn ending with a question keeps the sandbox (and extends the TTL)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = done;
    boat.attention[s.sandboxId] = `${JSON.stringify({ threadId: "t1", pendingRequestCount: 0, endedWithQuestion: true })}\n`;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    const rec = records()[0]!;
    assert.equal(rec.threads?.[0]?.awaitingInput, true);
    assert.ok(Date.now() - Date.parse(rec.lastBusyAt!) < 5000);
    assert.equal(boat.updates.length, 1);
    // the check ran `t3 thread show` for that thread only
    assert.ok(boat.commands.some((c) => c.includes("thread show") && c.includes("'t1'")));
  });

  it("a pending request count keeps the sandbox", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = done;
    boat.attention[s.sandboxId] = JSON.stringify({ threadId: "t1", pendingRequestCount: 2, endedWithQuestion: false });
    await m.reap();
    assert.deepEqual(boat.deleted, []);
  });

  for (const row of [
    { status: "waiting" },
    { status: "awaiting_input" },
    { status: "needs-input" },
    { status: "completed", hasPendingQuestion: true },
    { status: "completed", pendingApproval: true },
    { status: "completed", pendingUserInput: true },
    { status: "completed", pendingRequestCount: 1 },
  ]) {
    it(`keeps the sandbox for ${JSON.stringify(row)}`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.threads[s.sandboxId] = [{ threadId: "t1", ...row }];
      await m.reap();
      assert.deepEqual(boat.deleted, []);
    });
  }

  it("a settled thread is idle even if it ended with a question", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = [{ threadId: "t1", status: "completed", settled: true }];
    boat.attention[s.sandboxId] = JSON.stringify({ threadId: "t1", pendingRequestCount: 0, endedWithQuestion: true });
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("isAwaitingInput ignores unrelated fields", () => {
    assert.equal(isAwaitingInput({ status: "completed", settled: false, pendingBackgroundTasks: [] }), false);
    assert.equal(isAwaitingInput({ status: "failed" }), false);
    assert.equal(isAwaitingInput({ status: "completed", blockedOnThreadWait: true }), true);
  });

  it("threadAttentionCommand quotes ids and drops unsafe ones", () => {
    const cmd = threadAttentionCommand(["thread:mcp:a%3Ab:0", "x; rm -rf ~"]);
    assert.match(cmd, /for t in 'thread:mcp:a%3Ab:0'; do/);
    assert.ok(!cmd.includes("rm -rf"));
  });

  it("the jq question check works on real `t3 thread show --json` shapes", { skip: !hasJq() && "jq not installed" }, () => {
    const check = (messages: unknown[], pendingRequestCount = 0) =>
      JSON.parse(
        execFileSync("jq", ["-c", ATTENTION_JQ], {
          input: JSON.stringify({ thread: { threadId: "t1", pendingRequestCount }, messages, error: null }),
        }).toString(),
      );
    const a = (text: string) => ({ role: "assistant", runId: "r", text });
    assert.deepEqual(check([a("Should I also update the docs?")]), { threadId: "t1", pendingRequestCount: 0, endedWithQuestion: true });
    assert.equal(check([a("Want **this**?**\n")]).endedWithQuestion, true);
    assert.equal(check([a("Is it `x`?`")]).endedWithQuestion, true);
    assert.equal(check([a("Done. Tests pass.")]).endedWithQuestion, false);
    assert.equal(check([a("Why? Because.")]).endedWithQuestion, false);
    assert.equal(check([{ role: "user", text: "ok?" }]).endedWithQuestion, false);
    assert.equal(check([]).endedWithQuestion, false);
    assert.equal(check([a("done")], 1).pendingRequestCount, 1);
  });
});

function hasJq() {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("idle cleanup still works", () => {
  it("deletes a sandbox idle past idleMinutes", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const s = await ready(m, { sawThread: true, lastBusyAt: iso(Date.now() - 11 * MIN) });
    boat.threads[s.sandboxId] = done;
    const { logs, log } = collect();
    await m.reap(log);
    assert.deepEqual(boat.deleted, [s.sandboxId]);
    assert.deepEqual(t3.unlinks, [s.environmentId]);
    assert.deepEqual(records(), []);
    assert.ok(logs.some((l) => /reaped .*idle/.test(l)));
  });

  it("deletes a forgotten sandbox (no thread within idleMinutes * 3)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { createdAt: iso(Date.now() - 31 * MIN) });
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("keeps a keepAlive sandbox", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { keepAlive: true, createdAt: iso(Date.now() - 31 * MIN) });
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.equal(m.list()[0]?.sandboxId, s.sandboxId);
  });

  it("deletes failed records and sandboxes boat already archived", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const a = await ready(m, { phase: "failed" });
    const b = await ready(m);
    boat.info[b.sandboxId] = { state: "archived" };
    await m.reap();
    assert.deepEqual(boat.deleted.sort(), [a.sandboxId, b.sandboxId].sort());
    assert.deepEqual(records(), []);
  });
});

describe("several managers on one state dir", () => {
  it("create, update and reap without losing each other's records", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const m2 = manager(boat, {}, t3);
    // Interleaved creates (each awaits between its own state writes).
    const [a, b] = await Promise.all([m1.create({ name: "a" }), m2.create({ name: "b" })]);
    assert.deepEqual(records().map((r) => r.name).sort(), ["a", "b"]);
    assert.deepEqual(m1.list().map((s) => s.name).sort(), ["a", "b"]);
    assert.deepEqual(m2.list().map((s) => s.name).sort(), ["a", "b"]);

    // m2 changes a's policy; m1 (holding an older copy of a) then writes threads: both changes survive.
    const a2 = m2.find("a")!;
    m2.update(a2, { keepAlive: true });
    m1.update(a, { threads: [{ threadId: "t9", status: "running" }] });
    const ra = records().find((r) => r.name === "a")!;
    assert.equal(ra.keepAlive, true);
    assert.equal(ra.threads?.[0]?.threadId, "t9");
    assert.ok(records().some((r) => r.name === "b"));

    // Both reap at once: every idle sandbox is deleted exactly once.
    m1.update(a, { keepAlive: false, sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
    m2.update(m2.find("b")!, { sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
    await Promise.all([m1.reap(), m2.reap()]);
    assert.deepEqual(boat.deleted.sort(), [a.sandboxId, b.sandboxId].sort());
    assert.deepEqual(t3.unlinks.sort(), [a.environmentId, b.environmentId].sort());
    assert.deepEqual(records(), []);
    assert.deepEqual(m1.list(), []);
    assert.deepEqual(m2.list(), []);
  });

  it("a record deleted by one manager is not resurrected by another's stale write", async () => {
    const boat = new FakeBoat();
    const m1 = manager(boat);
    const m2 = manager(boat);
    const a = await m1.create({ name: "a" });
    const stale = m2.find("a")!;
    await m1.destroy("a");
    m2.update(stale, { threads: [] });
    assert.deepEqual(records(), []);
    assert.equal(m2.find("a"), undefined);
    assert.deepEqual(boat.deleted, [a.sandboxId]);
  });

  it("a second reaper skips a sandbox another manager is deleting", async () => {
    const boat = new FakeBoat();
    const m1 = manager(boat);
    const m2 = manager(boat);
    const s = await ready(m1, { phase: "failed" });
    m1.update(s, { reapClaim: { by: "someone-else", at: iso(Date.now()) } });
    await m2.reap();
    assert.deepEqual(boat.deleted, []);
    // an abandoned claim is taken over
    m1.update(s, { reapClaim: { by: "someone-else", at: iso(Date.now() - 10 * MIN) } });
    await m2.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("separate processes: locked read-modify-write loses no updates", async () => {
    const store = new StateStore<{ sandboxId: string; n: number }>(state.dir);
    store.put({ sandboxId: "sbx_c", n: 0 });
    const script = `
      const { StateStore } = await import(${JSON.stringify(stateModule)});
      const s = new StateStore(process.argv[1]);
      for (let i = 0; i < 40; i++) s.withLock("sbx_c", () => { const r = s.read("sbx_c"); r.n++; s.put(r); });
    `;
    await Promise.all(Array.from({ length: 4 }, () => runNode(script, [state.dir])));
    assert.equal(store.read("sbx_c")!.n, 160);
    assert.deepEqual(readdirSync(join(state.dir, "sandboxes")), ["sbx_c.json"]);
  });

  it("separate processes: per-sandbox writes never clobber each other", async () => {
    const script = `
      const { StateStore } = await import(${JSON.stringify(stateModule)});
      const s = new StateStore(process.argv[1]);
      for (let i = 0; i < 25; i++) s.withLock(process.argv[2] + i, () => s.put({ sandboxId: process.argv[2] + i }));
    `;
    await Promise.all(["p", "q", "r"].map((p) => runNode(script, [state.dir, p])));
    assert.equal(new StateStore(state.dir).readAll().length, 75);
  });
});

const stateModule = fileURLToPath(new URL("../src/state.ts", import.meta.url));

function runNode(script: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err}`))));
  });
}

describe("legacy state.json migration", () => {
  const legacy = (ids: string[]) =>
    ids.map((id) => ({
      sandboxId: id,
      name: id,
      phase: "ready",
      createdAt: iso(Date.now()),
      repo: `https://user:secret@github.com/natedog23z/${id}.git`,
      access: "full-access",
      idleMinutes: 10,
      ttlMinutes: 120,
      keepAlive: false,
      sawThread: false,
    }));

  it("migrates once, keeps existing per-sandbox records, and removes the legacy file", () => {
    mkdirSync(join(state.dir, "sandboxes"), { recursive: true });
    writeFileSync(join(state.dir, "state.json"), JSON.stringify(legacy(["sbx_1", "sbx_2"])));
    // sbx_2 already has a newer per-sandbox record: migration must not overwrite it
    writeFileSync(join(state.dir, "sandboxes", "sbx_2.json"), JSON.stringify({ ...legacy(["sbx_2"])[0], repo: "natedog23z/sbx_2", keepAlive: true }));
    const m = manager(new FakeBoat());
    assert.deepEqual(m.list().map((s) => s.sandboxId), ["sbx_1", "sbx_2"]);
    assert.equal(records()[1]!.keepAlive, true);
    assert.equal(records()[0]!.repo, "natedog23z/sbx_1");
    assert.equal(existsSync(join(state.dir, "state.json")), false);
    assert.deepEqual(readdirSync(state.dir).sort(), ["sandboxes"]);
    assert.ok(!JSON.stringify(records()).includes("secret"));
  });

  it("several processes migrating at once keep every record exactly once", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `sbx_${i}`);
    writeFileSync(join(state.dir, "state.json"), JSON.stringify(legacy(ids)));
    const script = `
      const { StateStore } = await import(${JSON.stringify(stateModule)});
      new StateStore(process.argv[1]).migrateLegacy((r) => ({ ...r, repo: "clean" }));
    `;
    await Promise.all(Array.from({ length: 4 }, () => runNode(script, [state.dir])));
    assert.deepEqual(records().map((r) => r.sandboxId).sort(), [...ids].sort());
    assert.ok(records().every((r) => r.repo === "clean"));
    assert.deepEqual(readdirSync(state.dir), ["sandboxes"]);
  });

  it("picks up a migration that crashed half way", () => {
    const claim = join(state.dir, "state.json.migrating.999.deadbeef");
    writeFileSync(claim, JSON.stringify(legacy(["sbx_9"])));
    const old = new Date(Date.now() - 5 * MIN);
    utimesSync(claim, old, old);
    const m = manager(new FakeBoat());
    assert.deepEqual(m.list().map((s) => s.sandboxId), ["sbx_9"]);
    assert.equal(existsSync(claim), false);
  });
});

describe("BoatClient.updateSandbox (127.0.0.1 mock)", () => {
  it("sends PATCH /sandboxes/{id} with a JSON ttlSeconds body; delete treats 404 as done", async () => {
    const seen: { method?: string; url?: string; body: string; auth?: string; type?: string }[] = [];
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, body, auth: req.headers.authorization, type: req.headers["content-type"] });
        res.setHeader("content-type", "application/json");
        if (req.method === "DELETE") {
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "no such sandbox" } }));
          return;
        }
        res.end(JSON.stringify({ ok: true, sandbox: { id: "bx_abc", state: "running", archiveAfter: "2030-01-01T00:00:00Z" } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const client = new BoatClient("test-key", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const out = await client.updateSandbox("bx_abc", { ttlSeconds: 1800, extendOnly: true });
      assert.equal(out.archiveAfter, "2030-01-01T00:00:00Z");
      await client.deleteSandbox("bx_abc"); // 404 = already gone, no throw
      assert.equal(seen[0]!.method, "PATCH");
      assert.equal(seen[0]!.url, "/sandboxes/bx_abc");
      assert.deepEqual(JSON.parse(seen[0]!.body), { ttlSeconds: 1800, extendOnly: true });
      assert.equal(seen[0]!.auth, "Bearer test-key");
      assert.equal(seen[0]!.type, "application/json");
      assert.equal(seen[1]!.method, "DELETE");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("surfaces a PATCH error as a BoatError", async () => {
    const server: Server = createServer((_req, res) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: false, error: { code: "internal", message: "nope" } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const client = new BoatClient("k", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await assert.rejects(client.updateSandbox("bx_abc", { ttlSeconds: 60 }), /boat 500 internal: nope/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

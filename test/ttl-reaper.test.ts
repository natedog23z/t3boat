// TTL extension, question-pending threads, idle cleanup and shared state between managers.
// Boat is the in-process fake (or a 127.0.0.1 mock server for the real client); nothing leaves the machine.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BoatClient, EXEC_ATTEMPTS } from "../src/boat.ts";
import {
  ATTENTION_JQ,
  FINAL_SCAN,
  FINAL_SCAN_TIMEOUT_SECONDS,
  finalScanCommand,
  isAwaitingInput,
  threadAttentionCommand,
  threadListCommand,
} from "../src/bootstrap.ts";
import { IDLE_CLAIM_MS, type ManagedSandbox, SandboxManager, writeStateFile } from "../src/sandboxes.ts";
import { StaleWriteError, StateStore } from "../src/state.ts";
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
    // only 10 minutes left to the ceiling (created + 60 min), minus the slack, not the 30 min step
    assert.equal(boat.updates.length, 1);
    const ttl = boat.updates[0]!.input.ttlSeconds;
    assert.ok(ttl <= 9 * 60 && ttl >= 9 * 60 - 5, String(ttl));

    // At the ceiling: no PATCH, logged once across ticks.
    const t0 = Date.now();
    m.update(s, { createdAt: iso(t0 - 59.5 * MIN) });
    // one second inside the ceiling (createdAt + 60 min), so no pull-back either
    boat.info[s.sandboxId] = { archiveAfter: iso(t0 + 0.5 * MIN - 1000) };
    const { logs, log } = collect();
    await m.reap(log);
    await m.reap(log);
    assert.equal(boat.updates.length, 1);
    assert.equal(logs.filter((l) => /lifetime ceiling/.test(l)).length, 1, logs.join("\n"));
    assert.equal(records()[0]!.ttlCeilingReached, true);
  });

  it("caps a per-sandbox maxTtlMinutes by the env ceiling, and the initial TTL by the ceiling", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "240" });
    assert.equal((await ready(m, {}, { ttlMinutes: 30, maxTtlMinutes: 45 })).maxTtlMinutes, 45);
    assert.equal((await ready(m, {}, { ttlMinutes: 30, maxTtlMinutes: 1000 })).maxTtlMinutes, 240);
    const big = await ready(m, {}, { ttlMinutes: 300 });
    assert.equal(big.maxTtlMinutes, 240);
    assert.equal(big.ttlMinutes, 240);
    // gap 4: a 120 min initial TTL with a 30 min maxTtlMinutes asks boat for 30 min, not 120
    const small = await ready(m, {}, { ttlMinutes: 120, maxTtlMinutes: 30 });
    assert.equal(small.ttlMinutes, 30);
    assert.equal(boat.created.at(-1)!.ttlSeconds, 30 * 60);
    assert.equal(boat.created.find((c) => c.name === big.name)!.ttlSeconds, 240 * 60);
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
          input: JSON.stringify({ thread: { threadId: "t1", status: "completed", settled: false, latestRunId: "r1", activeRunId: null, updatedAt: "2026-01-01T00:00:00.000Z", pendingRequestCount }, messages, error: null }),
        }).toString(),
      );
    const a = (text: string) => ({ role: "assistant", runId: "r", text });
    assert.deepEqual(check([a("Should I also update the docs?")]), {
      threadId: "t1",
      status: "completed",
      settled: false,
      latestRunId: "r1",
      activeRunId: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
      pendingRequestCount: 0,
      endedWithQuestion: true,
    });
    assert.equal(check([a("Want **this**?**\n")]).endedWithQuestion, true);
    assert.equal(check([a("Is it `x`?`")]).endedWithQuestion, true);
    assert.equal(check([a("Done. Tests pass.")]).endedWithQuestion, false);
    assert.equal(check([a("Why? Because.")]).endedWithQuestion, false);
    assert.equal(check([{ role: "user", text: "ok?" }]).endedWithQuestion, false);
    assert.equal(check([]).endedWithQuestion, false);
    assert.equal(check([a("done")], 1).pendingRequestCount, 1);
  });
});

/**
 * Writes T3's project registry (the table `REGISTRY_SCRIPT` reads) under `home`'s T3 data dir, as
 * T3 0.1.13 lays it out.
 */
function writeRegistry(home: string, projects: { id: string | null | Uint8Array; root: string; deleted?: boolean }[]) {
  const dir = join(home, ".t3", "userdata");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec(
    "CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, " +
      "scripts_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)",
  );
  const add = db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, '[]', 'now', 'now', ?)");
  for (const p of projects) add.run(p.id, String(p.id), p.root, p.deleted ? "2026-01-01T00:00:00.000Z" : null);
  db.close();
}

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
    const store = new StateStore<{ sandboxId: string; n: number; version?: number }>(state.dir);
    store.mutate("sbx_c", () => ({ sandboxId: "sbx_c", n: 0 }));
    const script = `
      const { StateStore } = await import(${JSON.stringify(stateModule)});
      const s = new StateStore(process.argv[1]);
      for (let i = 0; i < 40; i++) s.mutate("sbx_c", (r) => ({ ...r, n: r.n + 1 }));
    `;
    await Promise.all(Array.from({ length: 4 }, () => runNode(script, [state.dir])));
    assert.equal(store.read("sbx_c")!.n, 160);
    assert.equal(store.read("sbx_c")!.version, 161);
    assert.deepEqual(readdirSync(join(state.dir, "sandboxes")), ["sbx_c.json"]);
  });

  it("separate processes: per-sandbox writes never clobber each other", async () => {
    const script = `
      const { StateStore } = await import(${JSON.stringify(stateModule)});
      const s = new StateStore(process.argv[1]);
      for (let i = 0; i < 25; i++) s.mutate(process.argv[2] + i, () => ({ sandboxId: process.argv[2] + i }));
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

// ---------------------------------------------------------------------------------------------------
// Regression tests for the QA findings on e624a4f (one block per gap).

describe("gap 2: deleting needs a complete scan", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
  const completed = (n: number): ThreadRow[] =>
    Array.from({ length: n }, (_, i) => ({ threadId: `t${i + 1}`, status: "completed", settled: false, updatedAt: iso(Date.now() - i * 1000) }));

  it("a question on the sixth-newest completed thread keeps the sandbox", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = completed(7);
    boat.attention[s.sandboxId] = completed(7)
      .map((t) => JSON.stringify({ threadId: t.threadId, pendingRequestCount: 0, endedWithQuestion: t.threadId === "t6" }))
      .join("\n");
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.threads!.find((t) => t.threadId === "t6")!.awaitingInput, true);
  });

  it("a question check that throws (transport error) never deletes", async () => {
    const boat = new FakeBoat();
    const exec = boat.exec.bind(boat);
    boat.exec = async (id, command, t) => {
      if (command.includes("thread show")) throw new Error("boat 502: bad gateway");
      return exec(id, command, t);
    };
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = completed(1);
    const { logs, log } = collect();
    await m.reap(log);
    assert.deepEqual(boat.deleted, []);
    assert.ok(logs.some((l) => /incomplete, treating it as busy/.test(l)), logs.join("\n"));
  });

  for (const [what, out] of [
    ["an error marker for the thread", JSON.stringify({ threadId: "t1", t3boatError: true })],
    ["no line for one of the threads", JSON.stringify({ threadId: "t1", pendingRequestCount: 0, endedWithQuestion: false })],
    ["garbage output", "not json"],
  ] as const) {
    it(`a question check with ${what} never deletes`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.threads[s.sandboxId] = completed(2);
      boat.attention[s.sandboxId] = out;
      await m.reap();
      assert.deepEqual(boat.deleted, []);
    });
  }

  it("more candidates than one tick checks is treated as busy (no cap-based idle)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = completed(101);
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.ok(!boat.commands.some((c) => c.includes("thread show")));
  });

  for (const [what, result] of [
    ["a failed project listing (error row)", { exitCode: 0, stdout: JSON.stringify([{ t3boatListError: true }]), stderr: "" }],
    ["a non-zero exit", { exitCode: 1, stdout: "", stderr: "jq: error" }],
    ["empty output", { exitCode: 0, stdout: "", stderr: "" }],
    ["a non-array", { exitCode: 0, stdout: "{}", stderr: "" }],
    ["a malformed row", { exitCode: 0, stdout: JSON.stringify([{ title: "no id" }]), stderr: "" }],
  ] as const) {
    it(`a thread list with ${what} never deletes (and counts as busy for the TTL)`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.listResult[s.sandboxId] = result;
      boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
      await m.reap();
      assert.deepEqual(boat.deleted, []);
      assert.equal(boat.updates.length, 1);
    });
  }

  it("the attention command reports a thread it could not read (bash + jq + stub t3)", { skip: !hasJq() && "jq not installed" }, () => {
    const home = join(state.dir, "home");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    const stub = join(home, ".local", "bin", "t3");
    writeFileSync(
      stub,
      `#!/usr/bin/env bash\ncase "$3" in\n  good) echo '{"thread":{"threadId":"good","pendingRequestCount":0},"messages":[{"role":"assistant","text":"Shall I?"}]}' ;;\n  *) echo "boom" >&2; exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const out = execFileSync("bash", ["-c", threadAttentionCommand(["good", "bad"])], { env: { HOME: home, PATH: process.env.PATH } }).toString();
    const rows = out.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows, [
      { threadId: "good", status: null, settled: null, latestRunId: null, activeRunId: null, updatedAt: null, pendingRequestCount: 0, endedWithQuestion: true },
      { threadId: "bad", t3boatError: true },
    ]);
  });

  it("the thread list command marks a failed project listing (bash + jq + stub t3)", { skip: !hasJq() && "jq not installed" }, () => {
    const home = join(state.dir, "home2");
    for (const d of ["proj/.git", "notproj/.git", "broken/.git", ".local/bin"]) mkdirSync(join(home, d), { recursive: true });
    writeRegistry(home, []);
    writeFileSync(
      join(home, ".local", "bin", "t3"),
      `#!/usr/bin/env bash\ncase "$5" in\n  */proj) echo '[{"threadId":"a","status":"running"}]' ;;\n  */notproj) echo "No T3 Code project matches '$5'." >&2; exit 1 ;;\n  *) echo "database locked" >&2; exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const out = execFileSync("bash", ["-c", threadListCommand()], { env: { HOME: home, PATH: process.env.PATH } }).toString();
    const rows = JSON.parse(out);
    assert.ok(rows.some((r: any) => r.threadId === "a"));
    assert.ok(rows.some((r: any) => r.t3boatListError === true), out);
  });
});

describe("gap 3: a delete re-checks the record it was decided on", () => {
  it("another manager recording activity between the idle scan and the delete aborts the delete", async () => {
    const boat = new FakeBoat();
    const m2 = manager(boat);
    let interleaved = 0;
    const m1 = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test" },
      hooks: {
        beforeClaim: (s) => {
          // Manager B sees a running thread right now and records it.
          interleaved++;
          m2.update(m2.find(s.sandboxId)!, { lastBusyAt: iso(Date.now()), threads: [{ threadId: "t1", status: "running" }] });
        },
      },
    });
    const s = await ready(m1, { sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
    boat.threads[s.sandboxId] = done;
    await m1.reap();
    assert.equal(interleaved, 1);
    assert.deepEqual(boat.deleted, []);
    const rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal(rec.reapClaim, undefined);
    // Next tick A sees B's fresh activity: still not idle.
    await m2.reap();
    assert.deepEqual(boat.deleted, []);
  });

  it("every write bumps the record version", async () => {
    const m = manager(new FakeBoat());
    const s = await ready(m);
    const v = records()[0]!.version!;
    m.update(s, { keepAlive: true });
    assert.equal(records()[0]!.version, v + 1);
  });
});

describe("gap 4: the ceiling holds when boat applies the TTL late", () => {
  async function nearCeiling(delays: number[]) {
    const boat = new FakeBoat();
    boat.applyDelaysMs = delays;
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "60" });
    const s = await ready(m, { createdAt: iso(Date.now() - 50 * MIN) }, { ttlMinutes: 30 });
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
    await m.reap();
    const ceilingAt = Date.parse(records()[0]!.createdAt) + 60 * MIN;
    return { boat, ceilingAt, rec: records()[0]! };
  }

  it("a PATCH applied 2 s late stays below the ceiling", async () => {
    const { boat, ceilingAt, rec } = await nearCeiling([2_000]);
    assert.equal(boat.updates.length, 1);
    assert.ok(Date.parse(rec.expiresAt!) <= ceilingAt, `${rec.expiresAt} > ${iso(ceilingAt)}`);
  });

  it("a deadline boat reports past the ceiling is pulled back (without extendOnly)", async () => {
    const { boat, ceilingAt, rec } = await nearCeiling([120_000, 0]);
    assert.equal(boat.updates.length, 2);
    assert.equal(boat.updates[1]!.input.extendOnly, undefined);
    assert.ok(Date.parse(rec.expiresAt!) <= ceilingAt, `${rec.expiresAt} > ${iso(ceilingAt)}`);
  });
});

describe("gap 1: bad minute values are rejected before any VM exists", () => {
  for (const opts of [{ ttlMinutes: Number.NaN }, { ttlMinutes: 2 }, { ttlMinutes: 99999 }, { maxTtlMinutes: 0 }, { idleMinutes: -1 }, { ttlMinutes: "30m" as unknown as number }]) {
    it(`rejects ${JSON.stringify(opts, (_k, v) => (Number.isNaN(v) ? "NaN" : v))}`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      await assert.rejects(m.create({ name: "x", ...opts }), /invalid (ttl|maxTtl|idle)Minutes/);
      assert.deepEqual(boat.created, []);
    });
  }
});

describe("gap 5: lock takeover and compare-and-swap", () => {
  it("never takes a lock from a live holder before ALIVE_LOCK_STEAL_MS", () => {
    const store = new StateStore<{ sandboxId: string; n: number; version?: number }>(state.dir);
    store.mutate("sbx_l", () => ({ sandboxId: "sbx_l", n: 0 }));
    const lock = `${store.fileFor("sbx_l")}.lock`;
    // Held by this (alive) process for 30 s: well past the old 10 s stale threshold.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "holder", at: Date.now() - 30_000 }));
    store.lockTimeoutMs = 200;
    assert.throws(() => store.mutate("sbx_l", (r) => ({ ...r!, n: 1 })), /busy/);
    assert.equal(store.read("sbx_l")!.n, 0);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "holder");
  });

  it("takes over a lock whose holder process is gone", async () => {
    const child = spawn(process.execPath, ["-e", ""]);
    const pid = child.pid!;
    await new Promise((r) => child.on("close", r));
    const store = new StateStore<{ sandboxId: string; n: number; version?: number }>(state.dir);
    store.mutate("sbx_d", () => ({ sandboxId: "sbx_d", n: 0 }));
    writeFileSync(`${store.fileFor("sbx_d")}.lock`, JSON.stringify({ pid, token: "dead", at: Date.now() }));
    store.lockTimeoutMs = 2_000;
    store.mutate("sbx_d", (r) => ({ ...r!, n: 1 }));
    assert.equal(store.read("sbx_d")!.n, 1);
    assert.equal(existsSync(`${store.fileFor("sbx_d")}.lock`), false);
  });

  it("a deposed lock holder's late write fails instead of overwriting, and it never removes a lock it lost", () => {
    const a = new StateStore<{ sandboxId: string; who: string; version?: number }>(state.dir);
    const b = new StateStore<{ sandboxId: string; who: string; version?: number }>(state.dir);
    a.mutate("sbx_s", () => ({ sandboxId: "sbx_s", who: "init" }));
    const lock = `${a.fileFor("sbx_s")}.lock`;
    a.beforeCommit = () => {
      a.beforeCommit = undefined;
      // A is paused while holding the lock; B takes it over and writes.
      rmSync(lock);
      b.mutate("sbx_s", (r) => ({ ...r!, who: "b" }));
      // C holds the lock now.
      writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "c", at: Date.now() }));
    };
    assert.throws(() => a.mutate("sbx_s", (r) => ({ ...r!, who: "a" })), StaleWriteError);
    assert.equal(a.read("sbx_s")!.who, "b");
    assert.equal(a.read("sbx_s")!.version, 2);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "c");
  });
});

describe("gap 6: deletions are never undone", () => {
  it("a failed write in one manager never re-creates a record another manager deleted", async () => {
    const boat = new FakeBoat();
    const m1 = manager(boat);
    let fail = false;
    const m2 = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test" },
      writeState: (file, json) => {
        if (fail) throw new Error("EIO");
        writeStateFile(file, json);
      },
    });
    const a = await m1.create({ name: "a" });
    const stale = m2.find("a")!;
    fail = true;
    assert.throws(() => m2.update(stale, { keepAlive: true }), /EIO/);
    fail = false;
    await m1.destroy("a");
    m2.update(stale, { keepAlive: true });
    m2.list();
    await m2.reap();
    assert.deepEqual(records(), []);
    assert.ok(existsSync(join(state.dir, "sandboxes", `${a.sandboxId}.deleted`)));
    assert.equal(m2.find("a"), undefined);
  });

  it("legacy migration skips tombstoned ids", () => {
    mkdirSync(join(state.dir, "sandboxes"), { recursive: true });
    writeFileSync(join(state.dir, "sandboxes", "sbx_2.deleted"), "{}");
    writeFileSync(join(state.dir, "state.json"), JSON.stringify(["sbx_1", "sbx_2"].map((id) => ({ sandboxId: id, name: id }))));
    const store = new StateStore<{ sandboxId: string; name: string; version?: number }>(state.dir);
    assert.equal(store.migrateLegacy((r) => r), 1);
    assert.deepEqual(store.readAll().map((r) => r.sandboxId), ["sbx_1"]);
    // idempotent: running it again changes nothing
    assert.equal(store.migrateLegacy((r) => r), 0);
  });

  it("a partial migration retries only the rows it did not write, and never revives a deleted one", () => {
    writeFileSync(join(state.dir, "state.json"), JSON.stringify(["sbx_1", "sbx_2"].map((id) => ({ sandboxId: id, name: id }))));
    let failOn: string | undefined = "sbx_2";
    const write = (file: string, json: string) => {
      if (failOn && file.includes(failOn)) throw new Error("ENOSPC");
      writeStateFile(file, json);
    };
    const store = new StateStore<{ sandboxId: string; name: string; version?: number }>(state.dir, write);
    assert.throws(() => store.migrateLegacy((r) => r), /ENOSPC/);
    assert.deepEqual(store.readAll().map((r) => r.sandboxId), ["sbx_1"]);
    assert.deepEqual(JSON.parse(readFileSync(join(state.dir, "state.json"), "utf8")).map((r: any) => r.sandboxId), ["sbx_2"]);
    // sbx_1 is deleted before the retry
    store.remove("sbx_1");
    failOn = undefined;
    assert.equal(store.migrateLegacy((r) => r), 1);
    assert.deepEqual(store.readAll().map((r) => r.sandboxId), ["sbx_2"]);
  });
});

// ---------------------------------------------------------------------------------------------------
// Regression tests for QA round 2 on 2381f7a.

describe("round 2 / 1: project discovery fails closed", () => {
  function stubHome(name: string) {
    const home = join(state.dir, name);
    mkdirSync(join(home, "active checkout", ".git"), { recursive: true });
    mkdirSync(join(home, "notproj", ".git"), { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeRegistry(home, []);
    writeFileSync(
      join(home, ".local", "bin", "t3"),
      `#!/usr/bin/env bash\ncase "$5" in\n  *"/active checkout") echo '[{"threadId":"a","status":"waiting"}]' ;;\n  *) echo "No T3 Code project matches '$5'." >&2; exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    return home;
  }
  const run = (home: string, dirs: string[] = []) =>
    JSON.parse(execFileSync("bash", ["-c", threadListCommand(dirs)], { env: { HOME: home, PATH: process.env.PATH } }).toString());

  it("keeps a checkout path with spaces whole", { skip: !hasJq() && "jq not installed" }, () => {
    const rows = run(stubHome("h1"));
    assert.deepEqual(rows, [{ threadId: "a", status: "waiting" }, { t3boatProjectsScanned: 1 }]);
  });

  it("a failing find is reported, and the recorded checkout is still listed", { skip: !hasJq() && "jq not installed" }, () => {
    const home = stubHome("h2");
    writeFileSync(join(home, ".local", "bin", "find"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.deepEqual(run(home), [{ t3boatListError: true }, { t3boatProjectsScanned: 0 }]);
    assert.deepEqual(run(home, [join(home, "active checkout")]), [
      { threadId: "a", status: "waiting" },
      { t3boatListError: true },
      { t3boatProjectsScanned: 1 },
    ]);
  });

  it("the scan passes the recorded checkout dir to the VM", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { workspacePath: "/home/user/my repo" });
    await m.reap();
    assert.ok(boat.commands.some((c) => c.includes("thread list") && c.includes("for d in '/home/user/my repo'; do")));
    assert.ok(s);
  });

  it("zero projects on a sandbox with a checkout is not idle", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { workspacePath: "/home/user/repo", sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
    boat.projects[s.sandboxId] = 0;
    await m.reap();
    assert.deepEqual(boat.deleted, []);
  });

  it("zero projects on a sandbox that had threads is not idle", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
    boat.projects[s.sandboxId] = 0;
    await m.reap();
    assert.deepEqual(boat.deleted, []);
  });

  it("zero projects on a repo-less sandbox that never ran a thread is still reaped as forgotten", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { createdAt: iso(Date.now() - 31 * MIN) });
    boat.projects[s.sandboxId] = 0;
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("output without the project count (truncated) is not idle", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { createdAt: iso(Date.now() - 31 * MIN) });
    boat.listResult[s.sandboxId] = { exitCode: 0, stdout: "[]", stderr: "" };
    await m.reap();
    assert.deepEqual(boat.deleted, []);
  });
});

describe("round 2 / 2: the idle decision uses one consistent snapshot", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
  const listed: ThreadRow[] = [{ threadId: "t1", status: "completed", settled: false, latestRunId: "r1", updatedAt: "2026-01-01T00:00:00.000Z" }];

  for (const [what, change] of [
    ["status", { status: "running" }],
    ["latest run", { latestRunId: "r2" }],
    ["updatedAt", { updatedAt: "2026-01-01T00:00:05.000Z" }],
    ["active run", { activeRunId: "r2" }],
  ] as const) {
    it(`a thread whose ${what} changed during the question check keeps the sandbox`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.threads[s.sandboxId] = listed;
      boat.attention[s.sandboxId] = JSON.stringify({
        ...boat.showRow(listed[0]),
        ...change,
        threadId: "t1",
        pendingRequestCount: 0,
        endedWithQuestion: false,
      });
      await m.reap();
      assert.deepEqual(boat.deleted, []);
      assert.ok(Date.now() - Date.parse(records()[0]!.lastBusyAt!) < 5000);
    });
  }

  it("an unchanged idle thread is still reaped (after a final rescan)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = listed;
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
    assert.equal(boat.commands.filter((c) => c.includes("thread list")).length, 2);
  });

  it("a thread that starts before the delete (final rescan) keeps the sandbox and releases the claim", async () => {
    const boat = new FakeBoat();
    let s!: ManagedSandbox;
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test" },
      hooks: { beforeFinalScan: () => (boat.threads[s.sandboxId] = running) },
    });
    s = await ready(m, old());
    boat.threads[s.sandboxId] = listed;
    const { logs, log } = collect();
    await m.reap(log);
    assert.deepEqual(boat.deleted, []);
    const rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal(rec.reapClaim, undefined);
    assert.ok(Date.now() - Date.parse(rec.lastBusyAt!) < 5000);
    assert.ok(logs.some((l) => /became busy before deletion/.test(l)), logs.join("\n"));
    // and the next tick does not treat it as "destroying"
    await m.reap();
    assert.deepEqual(boat.deleted, []);
  });

  it("a final rescan that fails keeps the sandbox", async () => {
    const boat = new FakeBoat();
    let s!: ManagedSandbox;
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test" },
      hooks: { beforeFinalScan: () => (boat.finalScanResult[s.sandboxId] = { exitCode: 1, stdout: "", stderr: "boom" }) },
    });
    s = await ready(m, old());
    boat.threads[s.sandboxId] = listed;
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
  });
});

describe("round 2 / 3: a deadline past the ceiling is pulled back on every tick", () => {
  it("after a late PATCH whose correction failed, the next healthy tick pulls it back", async () => {
    const boat = new FakeBoat();
    boat.applyDelaysMs = [70_000];
    const realUpdate = boat.updateSandbox.bind(boat);
    let calls = 0;
    boat.updateSandbox = async (id, input) => {
      calls++;
      if (calls === 2) throw new Error(`boat 503 unavailable token ghp_${"Xy1".repeat(10)}`);
      return realUpdate(id, input);
    };
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "60" });
    const s = await ready(m, { createdAt: iso(Date.now() - 50 * MIN) }, { ttlMinutes: 30 });
    const ceilingAt = Date.parse(s.createdAt) + 60 * MIN;
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN) };
    const { logs, log } = collect();
    await m.reap(log);
    assert.equal(calls, 2); // extension (applied late) + failed correction
    assert.ok(logs.some((l) => /could not pull/.test(l)), logs.join("\n"));
    assert.ok(logs.every((l) => !l.includes("ghp_")));
    // boat now reports the late deadline, past the ceiling
    const over = Date.now() + 70_000 + boat.updates[0]!.input.ttlSeconds * 1000;
    assert.ok(over > ceilingAt);
    boat.info[s.sandboxId] = { archiveAfter: iso(over) };
    // next tick, sandbox idle this time (not busy): still corrected
    boat.threads[s.sandboxId] = [];
    await m.reap(log);
    const fix = boat.updates.at(-1)!;
    assert.equal(fix.input.extendOnly, undefined);
    assert.ok(Date.now() + fix.input.ttlSeconds * 1000 <= ceilingAt, String(fix.input.ttlSeconds));
    assert.ok(Date.parse(records()[0]!.expiresAt!) <= ceilingAt);
  });

  it("keeps retrying while the pull-back fails, and logs redacted", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "60" });
    const s = await ready(m, {}, { ttlMinutes: 30 });
    boat.threads[s.sandboxId] = running;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.parse(s.createdAt) + 90 * MIN) };
    boat.updateError = new Error("boat 500 https://u:secret@boat.test");
    const { logs, log } = collect();
    await m.reap(log);
    await m.reap(log);
    assert.equal(logs.filter((l) => /past its ceiling and pulling it back failed/.test(l)).length, 2);
    assert.ok(logs.every((l) => !l.includes("secret")));
    boat.updateError = undefined;
    await m.reap(log);
    assert.equal(boat.updates.length, 1);
    assert.equal(boat.updates[0]!.input.extendOnly, undefined);
  });
});

describe("round 3 / 1: an idle claim is intent only; only its holder deletes, while it lasts", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
  const idle: ThreadRow[] = [{ threadId: "t1", status: "completed", settled: false, latestRunId: "r1", updatedAt: "2026-01-01T00:00:00.000Z" }];
  const recordFile = (id: string) => join(state.dir, "sandboxes", `${id}.json`);
  /** Moves the claim's expiry into the past without touching anything else (simulates the clock). */
  const expireClaim = (id: string) => {
    const rec = JSON.parse(readFileSync(recordFile(id), "utf8"));
    rec.reapClaim.until = iso(Date.now() - 1000);
    writeFileSync(recordFile(id), JSON.stringify(rec));
  };
  /** Stalls the first final scan after its first listing until `release()`. */
  function stallFirstFinalScan(boat: FakeBoat) {
    let release!: () => void;
    let reached!: () => void;
    const stalled = new Promise<void>((r) => (reached = r));
    let first = true;
    boat.duringFinalScan = () => {
      if (!first) return;
      first = false;
      reached();
      return new Promise<void>((r) => (release = r));
    };
    return { stalled, release: () => release() };
  }

  it("the idle claim outlasts the worst-case final scan (every exec retry)", () => {
    assert.ok(IDLE_CLAIM_MS >= EXEC_ATTEMPTS * (FINAL_SCAN_TIMEOUT_SECONDS + 90) * 1000, String(IDLE_CLAIM_MS));
  });

  it("A claims and stalls; its claim expires; B only releases it; A resumes and does not delete", async () => {
    const boat = new FakeBoat();
    const gate = stallFirstFinalScan(boat);
    const a = manager(boat);
    const s = await ready(a, old());
    boat.threads[s.sandboxId] = idle;
    const aTick = a.reap();
    await gate.stalled;
    let rec = records()[0]!;
    assert.equal(rec.phase, "claimed");
    assert.ok(Math.abs(Date.parse(rec.reapClaim!.until!) - (Date.now() + IDLE_CLAIM_MS)) < 5000);
    expireClaim(s.sandboxId);

    const b = manager(boat);
    const { logs, log } = collect();
    await b.reap(log);
    assert.deepEqual(boat.deleted, []);
    rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal(rec.reapClaim, undefined);
    assert.ok(logs.some((l) => /released an abandoned idle claim/.test(l)), logs.join("\n"));
    // B sent nothing that deletes and ran no final scan of its own on that tick.
    assert.equal(boat.commands.filter((c) => c.includes(FINAL_SCAN.first)).length, 1);

    gate.release();
    await aTick;
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");

    // Liveness: B decides from scratch on its next tick, with its own proof.
    await b.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("A's claim ran out while it scanned and nobody took over: A still does not delete", async () => {
    const boat = new FakeBoat();
    const gate = stallFirstFinalScan(boat);
    const a = manager(boat);
    const s = await ready(a, old());
    boat.threads[s.sandboxId] = idle;
    const { logs, log } = collect();
    const aTick = a.reap(log);
    await gate.stalled;
    expireClaim(s.sandboxId);
    gate.release();
    await aTick;
    assert.deepEqual(boat.deleted, []);
    const rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal(rec.reapClaim, undefined);
    assert.ok(logs.some((l) => /changed during the final check/.test(l)), logs.join("\n"));
  });

  it("B leaves a fresh claim alone, and activity B sees makes A's commit fail", async () => {
    const boat = new FakeBoat();
    const gate = stallFirstFinalScan(boat);
    const a = manager(boat);
    const s = await ready(a, old());
    boat.threads[s.sandboxId] = idle;
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 2 * MIN) };
    const aTick = a.reap();
    await gate.stalled;

    // A thread runs briefly while A is stalled; B (claim still fresh) sees it.
    boat.threads[s.sandboxId] = running;
    const b = manager(boat);
    await b.reap();
    assert.deepEqual(boat.deleted, []);
    let rec = records()[0]!;
    assert.equal(rec.phase, "claimed"); // not released: the claim is fresh
    assert.ok(Date.now() - Date.parse(rec.lastBusyAt!) < 5000);
    assert.equal(boat.updates.length, 1); // busy: TTL extended
    // ...and finishes before A's second listing, so A's own scan looks idle.
    boat.threads[s.sandboxId] = idle;
    gate.release();
    await aTick;
    assert.deepEqual(boat.deleted, []);
    rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal(rec.reapClaim, undefined);
  });

  it("an abandoned delete claim (phase destroying) is taken over and the delete retried", async () => {
    const boat = new FakeBoat();
    const a = manager(boat);
    const s = await ready(a);
    a.update(s, { phase: "destroying", reapClaim: { by: "dead-manager", at: iso(Date.now() - 10 * MIN) } });
    await manager(boat).reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("the DELETE is the very next call after the final scan, before the unlink", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = idle;
    const from = boat.calls.length;
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
    const calls = boat.calls.slice(from).map((c) => (c.method === "exec" && String(c.args[1]).includes(FINAL_SCAN.first) ? "finalScan" : c.method));
    assert.equal(calls.at(-1), "deleteSandbox");
    assert.equal(calls.at(-2), "finalScan");
    assert.deepEqual(t3.unlinks, [s.environmentId]);
  });
});

describe("round 3 / 2: the final scan brackets itself", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
  const idle: ThreadRow[] = [{ threadId: "t1", status: "completed", settled: false, latestRunId: "r1", updatedAt: "2026-01-01T00:00:00.000Z" }];

  for (const [what, change] of [
    ["a thread added after the first listing", (rows: ThreadRow[]) => [...rows, { threadId: "t2", status: "completed", settled: false }]],
    ["a new run started on a listed thread", (rows: ThreadRow[]) => rows.map((r) => ({ ...r, status: "starting" }))],
    ["a listed thread's updatedAt changed", (rows: ThreadRow[]) => rows.map((r) => ({ ...r, updatedAt: "2026-01-01T00:00:09.000Z" }))],
    ["a new project appeared", null],
  ] as const) {
    it(`${what} during the final scan: no DELETE`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.threads[s.sandboxId] = idle;
      boat.duringFinalScan = (id) => {
        if (change) boat.threads[id] = change(boat.threads[id]!);
        else boat.projects[id] = 2;
      };
      const { logs, log } = collect();
      await m.reap(log);
      assert.deepEqual(boat.deleted, []);
      const rec = records()[0]!;
      assert.equal(rec.phase, "ready");
      assert.equal(rec.reapClaim, undefined);
      assert.ok(logs.some((l) => /became busy before deletion/.test(l)), logs.join("\n"));
    });
  }

  it("output missing its second listing is not proof: no DELETE", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = idle;
    boat.finalScanResult[s.sandboxId] = {
      exitCode: 0,
      stdout: `${FINAL_SCAN.first}${JSON.stringify([...idle, { t3boatProjectsScanned: 1 }])}\n`,
      stderr: "",
    };
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
  });

  it("the same listing in a different row/key order is still idle", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    const rows = [
      { threadId: "t1", status: "completed", settled: true, updatedAt: "u1" },
      { threadId: "t2", status: "completed", settled: true, updatedAt: "u2" },
    ];
    boat.threads[s.sandboxId] = rows;
    const first = JSON.stringify([...rows, { t3boatProjectsScanned: 1 }]);
    const second = JSON.stringify([{ t3boatProjectsScanned: 1 }, { updatedAt: "u2", settled: true, status: "completed", threadId: "t2" }, rows[0]]);
    boat.finalScanResult[s.sandboxId] = { exitCode: 0, stdout: `${FINAL_SCAN.first}${first}\n${FINAL_SCAN.second}${second}\n`, stderr: "" };
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("the real command lists, checks, then lists again in one shell run", { skip: !hasJq() && "jq missing" }, () => {
    const home = join(state.dir, "home");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(join(home, "repo", ".git"), { recursive: true });
    writeRegistry(home, []);
    const t3 = join(home, ".local", "bin", "t3");
    writeFileSync(
      t3,
      [
        "#!/usr/bin/env bash",
        'if [ "$2" = list ]; then',
        '  n=$(cat "$HOME/calls" 2>/dev/null || echo 0); echo $((n+1)) > "$HOME/calls"',
        `  if [ "$n" = 0 ]; then echo '[{"threadId":"t1","status":"Completed","settled":false,"updatedAt":"u1"}]';`,
        `  else echo '[{"threadId":"t1","status":"Completed","settled":false,"updatedAt":"u1"},{"threadId":"t9","status":"starting"}]'; fi; exit 0; fi`,
        `if [ "$2" = show ]; then echo '{"thread":{"threadId":"'"$3"'","status":"Completed","settled":false,"updatedAt":"u1"},"messages":[{"role":"assistant","text":"done?"}]}'; exit 0; fi`,
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );
    const out = execFileSync("bash", ["-c", finalScanCommand([])], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
    const lines = out.trim().split("\n");
    assert.equal(lines.length, 3, out);
    assert.ok(lines[0]!.startsWith(FINAL_SCAN.first));
    assert.ok(lines[1]!.startsWith(FINAL_SCAN.attention));
    assert.equal(JSON.parse(lines[1]!.slice(FINAL_SCAN.attention.length)).endedWithQuestion, true);
    assert.ok(lines[2]!.startsWith(FINAL_SCAN.second));
    assert.equal(JSON.parse(lines[0]!.slice(FINAL_SCAN.first.length)).length, 2);
    assert.equal(JSON.parse(lines[2]!.slice(FINAL_SCAN.second.length)).length, 3);
  });
});

describe("round 4", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
  const idle: ThreadRow[] = [{ threadId: "t1", status: "completed", settled: false, latestRunId: "r1", updatedAt: "2026-01-01T00:00:00.000Z" }];
  const tick = () => new Promise((r) => setTimeout(r, 5));
  async function until(cond: () => boolean) {
    for (let i = 0; i < 400 && !cond(); i++) await tick();
    assert.ok(cond(), "condition not reached");
  }
  /** Stalls the final scan of `only` (or the first one) after its first listing until `release()`. */
  function stallFinalScan(boat: FakeBoat, only?: string) {
    let release!: () => void;
    let reached!: () => void;
    const stalled = new Promise<void>((r) => (reached = r));
    let first = true;
    boat.duringFinalScan = (id) => {
      if (!first || (only && id !== only)) return;
      first = false;
      reached();
      return new Promise<void>((r) => (release = r));
    };
    return { stalled, release: () => release() };
  }

  describe("1: a settings write during the final scan voids the claim", () => {
    it("the claim holder itself sets keepAlive mid-scan: no DELETE", async () => {
      const boat = new FakeBoat();
      const gate = stallFinalScan(boat);
      const a = manager(boat);
      const s = await ready(a, old());
      boat.threads[s.sandboxId] = idle;
      const t = a.reap();
      await gate.stalled;
      a.update(a.find(s.sandboxId)!, { keepAlive: true });
      gate.release();
      await t;
      assert.deepEqual(boat.deleted, []);
      const rec = records()[0]!;
      assert.equal(rec.keepAlive, true);
      assert.equal(rec.phase, "ready");
      assert.equal(rec.reapClaim, undefined);
    });

    it("another manager sets keepAlive and the holder reloads (list) mid-scan: no DELETE", async () => {
      const boat = new FakeBoat();
      const gate = stallFinalScan(boat);
      const a = manager(boat);
      const s = await ready(a, old());
      boat.threads[s.sandboxId] = idle;
      const t = a.reap();
      await gate.stalled;
      const b = manager(boat);
      b.update(b.find(s.sandboxId)!, { keepAlive: true });
      a.list(); // refreshes A's in-memory copy, version included
      gate.release();
      await t;
      assert.deepEqual(boat.deleted, []);
      assert.equal(records()[0]!.keepAlive, true);
      assert.equal(records()[0]!.phase, "ready");
    });

    it("idleMinutes raised mid-scan (no longer due): no DELETE", async () => {
      const boat = new FakeBoat();
      const gate = stallFinalScan(boat);
      const a = manager(boat);
      const s = await ready(a, old());
      boat.threads[s.sandboxId] = idle;
      const t = a.reap();
      await gate.stalled;
      const b = manager(boat);
      b.update(b.find(s.sandboxId)!, { idleMinutes: 240 });
      a.list();
      gate.release();
      await t;
      assert.deepEqual(boat.deleted, []);
    });
  });

  describe("2: the final listing re-lists every project", () => {
    /** A stub t3 with projects A and B; listing B (first time) flips A's thread to waiting. */
    function stubHome(flip: boolean) {
      const home = join(state.dir, `home-${flip}`);
      for (const p of ["A", "B"]) mkdirSync(join(home, p, ".git"), { recursive: true });
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      writeRegistry(home, []);
      writeFileSync(
        join(home, ".local", "bin", "t3"),
        [
          "#!/usr/bin/env bash",
          'if [ "$2" = list ]; then',
          '  case "$5" in',
          `    */A) if [ -e "$HOME/flipped" ]; then echo '[{"threadId":"a1","status":"waiting","settled":false,"updatedAt":"u2","pendingRequestCount":1}]'; else echo '[{"threadId":"a1","status":"completed","settled":false,"updatedAt":"u1"}]'; fi ;;`,
          `    */B) if [ ! -e "$HOME/b-listed" ]; then touch "$HOME/b-listed"; sleep 0.3; ${flip ? 'touch "$HOME/flipped";' : ""} fi; echo '[{"threadId":"b1","status":"completed","settled":true,"updatedAt":"u1"}]' ;;`,
          `    *) echo "No T3 Code project matches $5" >&2; exit 1 ;;`,
          "  esac; exit 0; fi",
          `if [ "$2" = show ]; then echo '{"thread":{"threadId":"'"$3"'","status":"completed","settled":false,"updatedAt":"u1"},"messages":[{"role":"assistant","text":"done"}]}'; exit 0; fi`,
          "exit 1",
        ].join("\n"),
        { mode: 0o755 },
      );
      return home;
    }
    async function scanWith(home: string) {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.exec = async (_id, command) => {
        const stdout = execFileSync("bash", ["-c", command], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
        return { exitCode: 0, stdout, stderr: "" };
      };
      return m.finalScan(s);
    }

    it("a thread in project A flips to waiting while project B is still being listed: busy", { skip: !hasJq() && "jq missing" }, async () => {
      const scan = await scanWith(stubHome(true));
      assert.equal(scan.busy, true);
    });

    it("control: the same two projects without the flip are idle and complete", { skip: !hasJq() && "jq missing" }, async () => {
      const scan = await scanWith(stubHome(false));
      assert.equal(scan.known, true);
      assert.equal(scan.busy, false);
    });
  });

  describe("3: a released claim is never written back", () => {
    it("B loaded A's claim; A releases it; B's later settings write does not restore it", async () => {
      const boat = new FakeBoat();
      const gate = stallFinalScan(boat);
      const a = manager(boat);
      const s = await ready(a, old());
      boat.threads[s.sandboxId] = idle;
      const t = a.reap();
      await gate.stalled;
      const b = manager(boat);
      const bs = b.find(s.sandboxId)!;
      assert.equal(bs.phase, "claimed");
      assert.ok(bs.reapClaim);
      boat.threads[s.sandboxId] = running; // A's second listing differs: A releases
      gate.release();
      await t;
      assert.equal(records()[0]!.phase, "ready");
      b.update(bs, { idleMinutes: 20 });
      const rec = records()[0]!;
      assert.equal(rec.idleMinutes, 20);
      assert.equal(rec.phase, "ready");
      assert.equal(rec.reapClaim, undefined);
      // and B's own copy no longer carries the claim after a reload
      assert.equal(b.find(s.sandboxId)!.reapClaim, undefined);
      // a fresh manager can claim it normally once it is idle again
      boat.threads[s.sandboxId] = idle;
      const c = manager(boat);
      c.update(c.find(s.sandboxId)!, { lastBusyAt: iso(Date.now() - 60 * MIN) });
      await c.reap();
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });
  });

  describe("4: a slow sandbox never holds up TTL upkeep of the others (mocked clock)", () => {
    afterEach(() => mock.timers.reset());

    it("X's final scan hangs 11 min; busy Y still gets its PATCH before its deadline", async () => {
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const boat = new FakeBoat();
      const m = manager(boat);
      const x = await ready(m, old());
      boat.threads[x.sandboxId] = idle;
      const gate = stallFinalScan(boat, x.sandboxId);
      const y = await ready(m);
      boat.threads[y.sandboxId] = running;
      const deadline = Date.now() + 20 * MIN;
      boat.info[y.sandboxId] = { archiveAfter: iso(deadline) };
      const patchedAt: number[] = [];
      const upd = boat.updateSandbox.bind(boat);
      boat.updateSandbox = async (id, input) => {
        if (id === y.sandboxId) patchedAt.push(Date.now());
        return upd(id, input);
      };

      const first = m.reap(); // X's final scan hangs inside this tick
      await gate.stalled;
      for (let minute = 1; minute <= 11; minute++) {
        mock.timers.tick(MIN);
        await m.reap(); // the timer's next ticks: X is skipped (in flight), Y is handled
      }
      assert.ok(patchedAt.length >= 1, "Y got no PATCH");
      assert.ok(patchedAt[0]! < deadline, "PATCH came after the deadline");
      assert.deepEqual(boat.deleted, []);
      gate.release();
      await first;
    });

    it("Y's own scan hangs: the TTL step alone still extends it (last known busy)", async () => {
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const boat = new FakeBoat();
      const m = manager(boat);
      const y = await ready(m);
      boat.threads[y.sandboxId] = running;
      const deadline = Date.now() + 20 * MIN;
      boat.info[y.sandboxId] = { archiveAfter: iso(deadline) };
      await m.reap(); // busy, nothing to extend yet
      assert.equal(boat.updates.length, 0);
      let release!: () => void;
      const hang = new Promise<void>((r) => (release = r));
      const exec = boat.exec.bind(boat);
      let hung = 0;
      boat.exec = async (id, command, timeout) => {
        if (command.includes("thread list")) {
          hung++;
          await hang;
        }
        return exec(id, command, timeout);
      };
      const stuck = m.reap(); // Y's scan hangs from here on
      await until(() => hung === 1);
      for (let minute = 1; minute <= 11; minute++) {
        mock.timers.tick(MIN);
        await m.reap();
      }
      assert.equal(hung, 1); // no second scan was started while the first hung
      assert.ok(boat.updates.length >= 1, "no PATCH while the scan hung");
      assert.ok(Date.parse(records()[0]!.expiresAt!) > deadline);
      release();
      await stuck;
    });
  });
});

describe("round 5: projects come from T3's registry, plus Git checkouts at any depth", () => {
  /**
   * A VM home: a non-Git folder registered in T3 (id proj-1), a deleted registry entry, a checkout nested
   * four levels deep, a worktree whose `.git` is a file, and checkouts in a dot-dir and in node_modules
   * (both must be skipped). The stub t3 answers per project; anything unexpected is a hard failure, so
   * it would show up as an error row.
   */
  function vmHome(name: string, registry = true) {
    const home = join(state.dir, name);
    mkdirSync(join(home, "notes"), { recursive: true }); // registered, not a Git checkout
    mkdirSync(join(home, "work", "clients", "acme", "deep repo", ".git"), { recursive: true });
    mkdirSync(join(home, "wt"), { recursive: true });
    writeFileSync(join(home, "wt", ".git"), "gitdir: /elsewhere/.git/worktrees/wt\n");
    mkdirSync(join(home, ".cache", "x", ".git"), { recursive: true });
    mkdirSync(join(home, "app", "node_modules", "dep", ".git"), { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    if (registry) {
      writeRegistry(home, [
        { id: "proj-1", root: join(home, "notes") },
        { id: "proj-gone", root: join(home, "old"), deleted: true },
      ]);
    }
    writeFileSync(
      join(home, ".local", "bin", "t3"),
      [
        "#!/usr/bin/env bash",
        '[ "$2" = list ] || exit 1',
        'case "$5" in',
        `  proj-1) echo '[{"threadId":"n1","status":"waiting","pendingRequestCount":1}]' ;;`,
        `  */"deep repo") echo '[{"threadId":"d1","status":"running"}]' ;;`,
        `  */wt) echo '[{"threadId":"w1","status":"queued"}]' ;;`,
        `  *) echo "unexpected project $5" >&2; exit 1 ;;`,
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    return home;
  }
  const list = (home: string) =>
    JSON.parse(execFileSync("bash", ["-c", threadListCommand()], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" }));

  it("a non-Git folder registered in T3 is listed by its project id (a deleted one is not)", { skip: !hasJq() && "jq missing" }, () => {
    const rows = list(vmHome("r1"));
    assert.ok(rows.some((r: any) => r.threadId === "n1" && r.status === "waiting"), JSON.stringify(rows));
    assert.ok(!rows.some((r: any) => r.t3boatListError), JSON.stringify(rows)); // proj-gone was not listed
  });

  it("a checkout nested four levels deep is listed", { skip: !hasJq() && "jq missing" }, () => {
    assert.ok(list(vmHome("r2")).some((r: any) => r.threadId === "d1"));
  });

  it("a worktree whose .git is a file is listed", { skip: !hasJq() && "jq missing" }, () => {
    assert.ok(list(vmHome("r3")).some((r: any) => r.threadId === "w1"));
  });

  it("dot-dirs and node_modules are skipped; the project count covers all three projects", { skip: !hasJq() && "jq missing" }, () => {
    const rows = list(vmHome("r4"));
    assert.ok(!rows.some((r: any) => r.t3boatListError), JSON.stringify(rows));
    assert.deepEqual(rows.at(-1), { t3boatProjectsScanned: 3 });
  });

  it("an unreadable registry makes the scan incomplete (fail closed)", { skip: !hasJq() && "jq missing" }, () => {
    const home = vmHome("r5", false);
    let rows = list(home); // no database at all
    assert.ok(rows.some((r: any) => r.t3boatListError === true), JSON.stringify(rows));
    mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
    writeFileSync(join(home, ".t3", "userdata", "statev2.sqlite"), "not a database");
    rows = list(home);
    assert.ok(rows.some((r: any) => r.t3boatListError === true), JSON.stringify(rows));
  });

  it("a registry id that is not a plain id makes the scan incomplete", { skip: !hasJq() && "jq missing" }, () => {
    const home = vmHome("r6", false);
    writeRegistry(home, [{ id: "--evil $(x)", root: "/x" }]);
    assert.ok(list(home).some((r: any) => r.t3boatListError === true));
  });

  /** Only a registered non-Git project (with a waiting thread, or idle), and the recorded checkout dir. */
  function registryOnlyHome(name: string, registered: boolean) {
    const home = join(state.dir, name);
    mkdirSync(join(home, "notes"), { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeRegistry(home, registered ? [{ id: "proj-1", root: join(home, "notes") }] : []);
    writeFileSync(
      join(home, ".local", "bin", "t3"),
      [
        "#!/usr/bin/env bash",
        'case "$2" in',
        "  list) case \"$5\" in",
        `    proj-1) echo '[{"threadId":"n1","status":"waiting","pendingRequestCount":1}]' ;;`,
        `    *) echo "No T3 Code project matches '$5'." >&2; exit 1 ;;`,
        "  esac ;;",
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    return home;
  }
  async function reapOn(home: string) {
    const boat = new FakeBoat();
    const m = manager(boat);
    // repo-less sandbox, never saw a thread, old enough to count as forgotten
    const s = await ready(m, { createdAt: iso(Date.now() - 60 * MIN) });
    const exec = boat.exec.bind(boat);
    boat.exec = async (id, command, timeout) => {
      if (!command.includes("thread list")) return exec(id, command, timeout);
      const stdout = execFileSync("bash", ["-c", command], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
      return { exitCode: 0, stdout, stderr: "" };
    };
    await m.reap();
    return { boat, s };
  }

  it("end to end: a waiting thread in a registered non-Git project keeps the sandbox", { skip: !hasJq() && "jq missing" }, async () => {
    const { boat } = await reapOn(registryOnlyHome("e1", true));
    assert.deepEqual(boat.deleted, []);
    assert.ok(records()[0]!.threads!.some((t) => t.threadId === "n1" && t.status === "waiting"));
  });

  it("control: with that project not registered, the same sandbox is reaped", { skip: !hasJq() && "jq missing" }, async () => {
    const { boat, s } = await reapOn(registryOnlyHome("e2", false));
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });
});

describe("round 6: one project listed twice never lets dedup order decide", () => {
  const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 60 * MIN) });
  const idleRow = { threadId: "t1", status: "completed", settled: true, updatedAt: "u1" };
  const waitingRow = { threadId: "t1", status: "waiting", settled: false, updatedAt: "u2", pendingRequestCount: 1 };
  const out = (rows: unknown[]) => ({ exitCode: 0, stdout: JSON.stringify([...rows, { t3boatProjectsScanned: 2 }]), stderr: "" });

  for (const [order, rows] of [
    ["idle copy first", [idleRow, waitingRow]],
    ["waiting copy first", [waitingRow, idleRow]],
  ] as const) {
    it(`regular scan, ${order}: busy, no DELETE`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.listResult[s.sandboxId] = out([...rows]);
      await m.reap();
      assert.deepEqual(boat.deleted, []);
      const rec = records()[0]!;
      assert.ok(Date.now() - Date.parse(rec.lastBusyAt!) < 5000);
      assert.deepEqual(rec.threads!.map((t) => t.status), ["waiting"]); // the busiest copy is kept
    });
  }

  it("a disagreeing pair in the final scan's first listing: no DELETE", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = [idleRow];
    const l = JSON.stringify([idleRow, waitingRow, { t3boatProjectsScanned: 2 }]);
    boat.finalScanResult[s.sandboxId] = { exitCode: 0, stdout: `${FINAL_SCAN.first}${l}\n${FINAL_SCAN.second}${l}\n`, stderr: "" };
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
  });

  it("a disagreeing pair only in the final scan's second listing: no DELETE", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    boat.threads[s.sandboxId] = [idleRow];
    const l1 = JSON.stringify([idleRow, { t3boatProjectsScanned: 2 }]);
    const l2 = JSON.stringify([idleRow, waitingRow, { t3boatProjectsScanned: 2 }]);
    boat.finalScanResult[s.sandboxId] = { exitCode: 0, stdout: `${FINAL_SCAN.first}${l1}\n${FINAL_SCAN.second}${l2}\n`, stderr: "" };
    await m.reap();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
  });

  /** One checkout, registered as proj-1: listed by path it shows `byPath`, by id `byId`. */
  function twiceHome(name: string, byPath: object, byId: object) {
    const home = join(state.dir, name);
    mkdirSync(join(home, "repo", ".git"), { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeRegistry(home, [{ id: "proj-1", root: join(home, "repo") }]);
    writeFileSync(
      join(home, ".local", "bin", "t3"),
      [
        "#!/usr/bin/env bash",
        '[ "$2" = list ] || exit 1',
        'case "$5" in',
        `  proj-1) echo '${JSON.stringify([byId])}' ;;`,
        `  */repo) echo '${JSON.stringify([byPath])}' ;;`,
        `  *) echo "No T3 Code project matches '$5'." >&2; exit 1 ;;`,
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    return home;
  }
  const list = (home: string, cmd = threadListCommand()) =>
    execFileSync("bash", ["-c", cmd], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });

  it("the shell merge keeps both disagreeing copies, and collapses identical ones", { skip: !hasJq() && "jq missing" }, () => {
    let rows = JSON.parse(list(twiceHome("m1", idleRow, waitingRow)));
    assert.deepEqual(rows.filter((r: any) => r.threadId === "t1").map((r: any) => r.status).sort(), ["completed", "waiting"]);
    rows = JSON.parse(list(twiceHome("m2", idleRow, idleRow)));
    assert.equal(rows.filter((r: any) => r.threadId === "t1").length, 1);
  });

  for (const [name, byPath, byId] of [
    ["path idle, id waiting", idleRow, waitingRow],
    ["path waiting, id idle", waitingRow, idleRow],
  ] as const) {
    it(`end to end through the real command (${name}): no DELETE`, { skip: !hasJq() && "jq missing" }, async () => {
      const home = twiceHome(`e-${name.replace(/\W/g, "")}`, byPath, byId);
      const boat = new FakeBoat();
      const m = manager(boat);
      await ready(m, old());
      const exec = boat.exec.bind(boat);
      boat.exec = async (id, command, timeout) => {
        if (!command.includes("thread list")) return exec(id, command, timeout);
        return { exitCode: 0, stdout: list(home, command), stderr: "" };
      };
      await m.reap();
      assert.deepEqual(boat.deleted, []);
    });
  }

  it("control: the same project twice with identical rows is idle and reaped", { skip: !hasJq() && "jq missing" }, async () => {
    const home = twiceHome("e-same", idleRow, idleRow);
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    const exec = boat.exec.bind(boat);
    boat.exec = async (id, command, timeout) => {
      if (!command.includes("thread list")) return exec(id, command, timeout);
      return { exitCode: 0, stdout: list(home, command), stderr: "" };
    };
    await m.reap();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  for (const [what, id] of [
    ["NULL", null],
    ["empty", ""],
    ["non-string (blob)", new Uint8Array([112, 49])],
  ] as const) {
    it(`a ${what} project id in the registry makes the scan incomplete`, { skip: !hasJq() && "jq missing" }, () => {
      const home = join(state.dir, `bad-${what.replace(/\W/g, "")}`);
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      writeRegistry(home, [{ id: "proj-1", root: "/x" }, { id, root: "/y" }]);
      writeFileSync(join(home, ".local", "bin", "t3"), `#!/usr/bin/env bash\necho '[]'\n`, { mode: 0o755 });
      const rows = JSON.parse(list(home));
      assert.ok(rows.some((r: any) => r.t3boatListError === true), JSON.stringify(rows));
    });
  }
});

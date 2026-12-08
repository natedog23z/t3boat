// Idle = stop renewing; boat parks (stops) the sandbox; only the slow single-owner GC (or an explicit
// destroy) deletes. Also: UNKNOWN's shorter ceiling, record migration, and start pacing.
// Boat is the in-process fake; nothing leaves the machine.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { type Clock, DEFAULT_START_LIMITS, StartLimitError, StartPacer, StartPacingError, startLimitsFromEnv, startWait } from "../src/pacing.ts";
import { GC_LOCK_STALE_MS, type ManagedSandbox, PROTECTED_LABEL, SandboxManager } from "../src/sandboxes.ts";
import { StateStore } from "../src/state.ts";
import { FakeBoat, FakeT3, type ThreadRow, tempStateDir } from "./helpers/fake-boat.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

let state: ReturnType<typeof tempStateDir>;
beforeEach(() => {
  state = tempStateDir();
});
afterEach(() => state.cleanup());

function manager(boat: FakeBoat, env: NodeJS.ProcessEnv = {}, t3 = new FakeT3(), clock?: Clock) {
  return new SandboxManager(boat, { t3, stateDir: state.dir, env: { T3BOAT_T3_VERSION: "0.0.0-test", ...env }, clock });
}

function records(): ManagedSandbox[] {
  const d = join(state.dir, "sandboxes");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => JSON.parse(readFileSync(join(d, n), "utf8")));
}

async function ready(m: SandboxManager, patch: Partial<ManagedSandbox> = {}, opts: Parameters<SandboxManager["create"]>[0] = {}) {
  const s = await m.create({ name: `t${Math.random().toString(36).slice(2, 6)}`, ...opts });
  m.update(s, patch);
  return s;
}

const running: ThreadRow[] = [{ threadId: "t1", status: "running" }];
const idle: ThreadRow[] = [{ threadId: "t1", status: "completed", settled: true }];
const waiting: ThreadRow[] = [{ threadId: "t1", status: "waiting", pendingRequestCount: 1 }];
const old = () => ({ sawThread: true, lastBusyAt: iso(Date.now() - 600 * MIN) });
const near = (boat: FakeBoat, s: ManagedSandbox, extra: Record<string, unknown> = {}) =>
  (boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 5 * MIN), ...extra });
const renewals = (boat: FakeBoat, s: ManagedSandbox) => boat.updates.filter((u) => u.id === s.sandboxId);

function collect() {
  const logs: string[] = [];
  return { logs, log: (m: string) => logs.push(m) };
}

/**
 * Ages the current park past (or within) the GC grace period: the record's parkedAt (this park already
 * observed as archived) and boat's stoppedAt, the evidence an automatic delete needs.
 */
function parkedFor(m: SandboxManager, s: ManagedSandbox, ms: number) {
  const t = Date.now() - ms;
  const at = iso(t);
  const rec = m.find(s.sandboxId)!;
  // pinned to boat's stoppedAt; the sandbox existed before it stopped
  const createdAt = Date.parse(rec.createdAt) > t - MIN ? iso(t - MIN) : rec.createdAt;
  m.update(rec, { parkedAt: at, parkStoppedAt: t, lastBoatState: "archived", createdAt });
  const boat = m.boat as FakeBoat;
  boat.info[s.sandboxId] = { ...boat.info[s.sandboxId], stoppedAt: at };
}

describe("idle = stop renewing: no idle DELETE path", () => {
  it("an idle sandbox is never renewed and never deleted, however long it idles", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { ...old(), createdAt: iso(Date.now() - 100 * MIN) });
    boat.threads[s.sandboxId] = idle;
    near(boat, s);
    for (let i = 0; i < 3; i++) await m.reap();
    assert.deepEqual(renewals(boat, s), []);
    assert.deepEqual(boat.deleted, []);
    assert.ok(!boat.calls.some((c) => c.method === "deleteSandbox"));
    assert.equal(records()[0]!.phase, "ready");
  });

  it("a never-used (forgotten) sandbox is not renewed and not deleted either", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { createdAt: iso(Date.now() - 300 * MIN) });
    near(boat, s);
    await m.reap();
    assert.deepEqual(renewals(boat, s), []);
    assert.deepEqual(boat.deleted, []);
  });

  for (const [what, threads] of [
    ["busy", running],
    ["waiting on the user", waiting],
  ] as const) {
    it(`a ${what} sandbox is renewed with extendOnly`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.threads[s.sandboxId] = [...threads];
      near(boat, s);
      await m.reap();
      assert.equal(renewals(boat, s).length, 1);
      assert.deepEqual(renewals(boat, s)[0]!.input, { ttlSeconds: 30 * 60, extendOnly: true });
    });
  }

  it("an UNKNOWN scan is renewed with extendOnly and a loud, redacted warning", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, old());
    const token = `ghp_${"Zz9".repeat(10)}`;
    boat.listResult[s.sandboxId] = { exitCode: 1, stdout: "", stderr: `boom ${token}` };
    near(boat, s);
    const { logs, log } = collect();
    await m.reap(log);
    assert.equal(renewals(boat, s).length, 1);
    assert.equal(renewals(boat, s)[0]!.input.extendOnly, true);
    assert.ok(logs.some((l) => /^WARNING: renewing .* UNKNOWN/.test(l)), logs.join("\n"));
    assert.ok(logs.every((l) => !l.includes(token)), logs.join("\n"));
  });
});

describe("parked: boat stopped it", () => {
  for (const boatState of ["archived", "archiving"]) {
    it(`boat state ${boatState} turns the record parked (no DELETE, no renewal)`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, old());
      boat.info[s.sandboxId] = { state: boatState, archiveAfter: iso(Date.now() - MIN) };
      const { logs, log } = collect();
      await m.reap(log);
      const rec = records()[0]!;
      assert.equal(rec.phase, "parked");
      assert.ok(Date.now() - Date.parse(rec.parkedAt!) < 5000);
      assert.deepEqual(boat.deleted, []);
      assert.deepEqual(boat.updates, []);
      assert.ok(logs.some((l) => /is parked/.test(l)), logs.join("\n"));
      // later ticks leave it alone (no scan of a stopped VM, no second parkedAt)
      const commands = boat.commands.length;
      await m.reap();
      assert.equal(records()[0]!.parkedAt, rec.parkedAt);
      assert.equal(boat.commands.length, commands);
    });
  }

  it("regression: a sandbox waiting on the user that boat archives at its ceiling is parked, NOT deleted", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, { T3BOAT_TTL_HARD_CEILING_MINUTES: "60" }, t3);
    const s = await ready(m, { createdAt: iso(Date.now() - 61 * MIN), lastBusyAt: iso(Date.now()), sawThread: true });
    boat.threads[s.sandboxId] = waiting;
    boat.info[s.sandboxId] = { state: "archived" };
    await m.reap();
    await m.reap();
    await m.gc(); // within the grace period: the GC keeps it too
    assert.deepEqual(boat.deleted, []);
    assert.deepEqual(t3.unlinks, []);
    assert.equal(records()[0]!.phase, "parked");
  });

  it("a parked sandbox boat reports running again goes back to ready", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    boat.info[s.sandboxId] = { state: "archived" };
    await m.reap();
    assert.equal(records()[0]!.phase, "parked");
    boat.info[s.sandboxId] = { state: "ready" };
    await m.reap();
    assert.equal(records()[0]!.phase, "ready");
    assert.equal(records()[0]!.parkedAt, undefined);
  });

  it("gone on boat (404): the record is cleared after unlinking, with no DELETE", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const s = await ready(m);
    boat.gone.add(s.sandboxId);
    await m.reap();
    assert.deepEqual(records(), []);
    assert.deepEqual(t3.unlinks, [s.environmentId]);
    assert.deepEqual(boat.deleted, []);
  });

  it("a failed (kept) sandbox is never renewed, parks, and is GC'd like any other", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { phase: "failed" });
    near(boat, s);
    await m.reap();
    assert.deepEqual(boat.updates, []);
    assert.deepEqual(boat.deleted, []);
    boat.info[s.sandboxId] = { state: "archived" };
    await m.reap();
    assert.equal(records()[0]!.phase, "parked");
    parkedFor(m, s, 25 * HOUR);
    await m.gc();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });
});

describe("UNKNOWN gets a shorter ceiling", () => {
  it("renews only up to T3BOAT_TTL_UNKNOWN_CEILING_MINUTES after the last complete scan, then warns and stops", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_UNKNOWN_CEILING_MINUTES: "40" });
    assert.equal(m.unknownCeilingMinutes, 40);
    // created 30 min ago, never a complete scan: UNKNOWN renewals stop at created + 40 min
    const s = await ready(m, { ...old(), createdAt: iso(Date.now() - 30 * MIN) });
    boat.listResult[s.sandboxId] = { exitCode: 0, stdout: "[]", stderr: "" }; // truncated: UNKNOWN
    near(boat, s);
    const { logs, log } = collect();
    await m.reap(log);
    assert.equal(renewals(boat, s).length, 1);
    const ttl = renewals(boat, s)[0]!.input.ttlSeconds;
    assert.ok(ttl <= 10 * 60 && ttl >= 10 * 60 - 5, String(ttl)); // capped at the UNKNOWN ceiling, not the 30 min step
    assert.ok(logs.some((l) => /WARNING: renewing/.test(l)));

    // at the UNKNOWN ceiling: no more renewals, a warning each time, no ttlCeilingReached
    m.update(m.find(s.sandboxId)!, { createdAt: iso(Date.now() - 40 * MIN + 30_000) });
    boat.info[s.sandboxId] = { archiveAfter: iso(Date.now() + 30_000) };
    logs.length = 0;
    await m.reap(log);
    await m.reap(log);
    assert.equal(renewals(boat, s).length, 1);
    assert.equal(logs.filter((l) => /WARNING: .*UNKNOWN for 40 min; not renewing/.test(l)).length, 2, logs.join("\n"));
    assert.equal(records()[0]!.ttlCeilingReached, undefined);
    assert.deepEqual(boat.deleted, []);
  });

  it("a scan that keeps failing outright is UNKNOWN on every tick (never promoted to busy by the TTL step)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_UNKNOWN_CEILING_MINUTES: "40" });
    const s = await ready(m, { ...old(), createdAt: iso(Date.now() - 41 * MIN) }); // UNKNOWN ceiling already passed
    const exec = boat.exec.bind(boat);
    boat.exec = async (id, command, t) => {
      if (command.includes("thread list")) throw new Error("boat 502");
      return exec(id, command, t);
    };
    near(boat, s);
    const { logs, log } = collect();
    for (let i = 0; i < 3; i++) await m.reap(log);
    assert.deepEqual(renewals(boat, s), []);
    assert.ok(logs.filter((l) => /UNKNOWN for 40 min; not renewing/.test(l)).length >= 3, logs.join("\n"));
  });

  it("the UNKNOWN ceiling counts from the last complete scan", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_UNKNOWN_CEILING_MINUTES: "40" });
    const s = await ready(m, { createdAt: iso(Date.now() - 200 * MIN) });
    boat.threads[s.sandboxId] = running;
    near(boat, s);
    await m.reap(); // complete and busy: renewed, scanKnownAt recorded
    assert.ok(Date.now() - Date.parse(records()[0]!.scanKnownAt!) < 5000);
    assert.equal(renewals(boat, s).length, 1);
    // the scan turns UNKNOWN (seen by a fresh manager, so only the UNKNOWN reason applies); busy activity
    // is older than the margin. Counted from createdAt the UNKNOWN ceiling ran out long ago.
    m.update(m.find(s.sandboxId)!, { lastBusyAt: iso(Date.now() - 60 * MIN) });
    boat.listResult[s.sandboxId] = { exitCode: 1, stdout: "", stderr: "x" };
    near(boat, s);
    const m2 = manager(boat, { T3BOAT_TTL_UNKNOWN_CEILING_MINUTES: "40" });
    const { logs, log } = collect();
    await m2.reap(log);
    assert.equal(renewals(boat, s).length, 2);
    assert.equal(renewals(boat, s)[1]!.input.ttlSeconds, 30 * 60); // 40 min of UNKNOWN left: the full step
    assert.ok(logs.some((l) => /WARNING: renewing/.test(l)), logs.join("\n"));
  });

  it("busy is capped by the normal ceiling only", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_TTL_UNKNOWN_CEILING_MINUTES: "10" });
    const s = await ready(m, { createdAt: iso(Date.now() - 200 * MIN) });
    boat.threads[s.sandboxId] = running;
    near(boat, s);
    await m.reap();
    assert.equal(renewals(boat, s)[0]!.input.ttlSeconds, 30 * 60);
  });
});

describe("GC: slow, single owner, parked past the grace period only", () => {
  async function parkedSandbox(m: SandboxManager, boat: FakeBoat, patch: Partial<ManagedSandbox> = {}, opts = {}) {
    const s = await ready(m, patch, opts);
    boat.info[s.sandboxId] = { state: "archived" };
    await m.reap();
    assert.equal(m.find(s.sandboxId)!.phase, "parked");
    return s;
  }

  it("deletes a sandbox parked longer than the grace (default 24 h), unlinking it", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    assert.equal(m.parkedGcHours, 24);
    const s = await parkedSandbox(m, boat);
    parkedFor(m, s, 25 * HOUR);
    const { logs, log } = collect();
    assert.equal(await m.gc(log), 1);
    assert.deepEqual(boat.deleted, [s.sandboxId]);
    assert.deepEqual(t3.unlinks, [s.environmentId]);
    assert.deepEqual(records(), []);
    assert.ok(logs.some((l) => /deleted .*parked 25\.0 h/.test(l)), logs.join("\n"));
  });

  it("keeps a sandbox parked for less than the grace, and every non-parked one", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const young = await parkedSandbox(m, boat);
    parkedFor(m, young, 23 * HOUR);
    const live = await ready(m, { ...old(), createdAt: iso(Date.now() - 48 * HOUR) });
    boat.threads[live.sandboxId] = idle;
    assert.equal(await m.gc(), 0);
    assert.deepEqual(boat.deleted, []);
  });

  it("T3BOAT_PARKED_GC_HOURS sets the grace", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_PARKED_GC_HOURS: "2" });
    const s = await parkedSandbox(m, boat);
    parkedFor(m, s, 3 * HOUR);
    await m.gc();
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("decides from boat's state: still archiving, in error, or running again, is never deleted", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const a = await parkedSandbox(m, boat);
    const b = await parkedSandbox(m, boat);
    const c = await parkedSandbox(m, boat);
    for (const x of [a, b, c]) parkedFor(m, x, 30 * HOUR);
    boat.info[a.sandboxId] = { state: "archiving" };
    boat.info[b.sandboxId] = { state: "ready" };
    boat.info[c.sandboxId] = { state: "error" };
    await m.gc();
    assert.deepEqual(boat.deleted, []);
    assert.equal(m.find(a.sandboxId)!.phase, "parked");
    assert.equal(m.find(b.sandboxId)!.phase, "ready");
    assert.equal(m.find(c.sandboxId)!.phase, "parked"); // error is not "running again"
  });

  it("never deletes a protected sandbox (record marker)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await parkedSandbox(m, boat, { protected: true });
    parkedFor(m, s, 100 * HOUR);
    const { logs, log } = collect();
    await m.gc(log, { force: true });
    assert.deepEqual(boat.deleted, []);
    assert.ok(logs.some((l) => /protected/.test(l)));
  });

  it("never deletes a protected sandbox (boat label only)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await parkedSandbox(m, boat);
    boat.info[s.sandboxId] = { state: "archived", labels: { [PROTECTED_LABEL]: "1" } };
    parkedFor(m, s, 100 * HOUR);
    await m.gc();
    assert.deepEqual(boat.deleted, []);
  });

  it("create({ protected }) sets the record marker and the boat label", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, {}, { protected: true });
    assert.equal(records()[0]!.protected, true);
    assert.equal(boat.created[0]!.labels?.[PROTECTED_LABEL], "1");
    assert.equal(s.protected, true);
  });

  it("two managers on one state dir: one GC deletes each sandbox exactly once", async () => {
    const boat = new FakeBoat();
    const m1 = manager(boat);
    const m2 = manager(boat);
    const a = await parkedSandbox(m1, boat);
    const b = await parkedSandbox(m1, boat);
    parkedFor(m1, a, 25 * HOUR);
    parkedFor(m1, b, 25 * HOUR);
    const deletes = boat.calls.filter((c) => c.method === "deleteSandbox");
    const results = await Promise.all([m1.gc(), m2.gc(), m1.gc()]);
    assert.deepEqual(results.filter((r) => r !== undefined), [2]); // one pass ran; the others skipped
    assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length - deletes.length, 2);
    assert.deepEqual(boat.deleted.sort(), [a.sandboxId, b.sandboxId].sort());
  });

  it("runs at most once per T3BOAT_GC_INTERVAL_MINUTES across managers (force skips the stamp, not the lock)", async () => {
    const boat = new FakeBoat();
    const m1 = manager(boat, { T3BOAT_GC_INTERVAL_MINUTES: "15" });
    const m2 = manager(boat, { T3BOAT_GC_INTERVAL_MINUTES: "15" });
    assert.equal(await m1.gc(), 0);
    const s = await parkedSandbox(m1, boat);
    parkedFor(m1, s, 25 * HOUR);
    assert.equal(await m2.gc(), undefined); // m1 ran a pass less than 15 min ago
    assert.deepEqual(boat.deleted, []);
    assert.equal(await m2.gc(() => {}, { force: true }), 1);
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("skips while another live process holds the gc lock", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await parkedSandbox(m, boat);
    parkedFor(m, s, 25 * HOUR);
    writeFileSync(join(state.dir, "gc.lock"), JSON.stringify({ pid: process.pid, token: "other", at: Date.now() }));
    assert.equal(await m.gc(), undefined);
    assert.deepEqual(boat.deleted, []);
    // a lock left by a dead process is taken over
    writeFileSync(join(state.dir, "gc.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, token: "dead", at: Date.now() }));
    assert.equal(await m.gc(), 1);
    assert.ok(!existsSync(join(state.dir, "gc.lock")));
  });

  it("a GC that changed nothing on the record but lost the race to a resume does not delete", async () => {
    const boat = new FakeBoat();
    const m1 = manager(boat);
    const m2 = manager(boat);
    const s = await parkedSandbox(m1, boat);
    parkedFor(m1, s, 25 * HOUR);
    // m2 sees the sandbox running again while m1's GC reads boat
    const get = boat.getSandbox.bind(boat);
    boat.getSandbox = async (id) => {
      const r = await get(id);
      m2.update(m2.find(id)!, { phase: "ready" });
      return r;
    };
    await m1.gc();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
  });
});

describe("explicit destroy", () => {
  it("deletes a running or parked sandbox right away", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const a = await ready(m, { name: "a" });
    const b = await ready(m, { name: "b" });
    boat.info[b.sandboxId] = { state: "archived" };
    await m.reap();
    await m.destroy("a");
    await m.destroy("b");
    assert.deepEqual(boat.deleted, [a.sandboxId, b.sandboxId]);
    assert.deepEqual(records(), []);
  });

  it("refuses a protected sandbox without force, deletes it with force", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, {}, { protected: true });
    await assert.rejects(m.destroy(s.sandboxId), /protected .*pass force/);
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
    await m.destroy(s.sandboxId, { force: true });
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("refuses a sandbox protected only by its boat label", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    boat.info[s.sandboxId] = { labels: { [PROTECTED_LABEL]: "1" } };
    await assert.rejects(m.destroy(s.sandboxId), /protected/);
    assert.deepEqual(boat.deleted, []);
  });

  it("a destroy whose unlink failed is retried by the GC (forced protected ones too, unforced never)", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    let failUnlink = true;
    const unlink = t3.unlink.bind(t3);
    t3.unlink = async (id) => {
      if (failUnlink) throw new Error("t3 busy");
      return unlink(id);
    };
    const m = manager(boat, {}, t3);
    const p = await ready(m, {}, { protected: true });
    await assert.rejects(m.destroy(p.sandboxId, { force: true }), /unlinking .* failed/);
    assert.equal(records()[0]!.phase, "destroying");
    assert.equal(records()[0]!.forceDestroy, true);
    boat.gone.add(p.sandboxId); // the DELETE went through
    failUnlink = false;
    await m.gc(() => {}, { force: true });
    assert.deepEqual(records(), []);
    // a protected record in "destroying" without force (e.g. written by hand or an older build) is kept,
    // even archived
    const q = await ready(m, { phase: "destroying" }, { protected: true });
    boat.info[q.sandboxId] = { state: "archived" };
    await m.gc(() => {}, { force: true });
    assert.equal(m.find(q.sandboxId)!.phase, "destroying");
    assert.ok(!boat.deleted.includes(q.sandboxId));
  });

  it("a failed create whose delete failed is left 'destroying' for the GC to retry", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    let failDelete = true;
    const del = boat.deleteSandbox.bind(boat);
    boat.deleteSandbox = async (id) => {
      if (failDelete) throw new Error("boat 503");
      return del(id);
    };
    const m = manager(boat);
    await assert.rejects(m.create({ name: "x" }), /install failed[\s\S]*the GC retries/);
    assert.equal(records()[0]!.phase, "destroying");
    failDelete = false;
    // the VM is still running: the GC never deletes a live VM; it goes back to "failed" (never renewed)
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "failed");
    // boat parks it at its TTL; after the grace the GC deletes it
    const id = records()[0]!.sandboxId;
    boat.info[id] = { state: "archived" };
    await m.reap();
    assert.equal(records()[0]!.phase, "parked");
    parkedFor(m, m.find(id)!, 25 * HOUR);
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, [id]);
    assert.deepEqual(records(), []);
  });

  it("fail closed: an unforced destroy is refused when boat's protection label can't be read", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    const get = boat.getSandbox.bind(boat);
    boat.getSandbox = async (id) => {
      throw Object.assign(new Error("boat 503 unavailable"), { status: 503 });
    };
    await assert.rejects(m.destroy(s.sandboxId), /could not verify .* not protected/);
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
    boat.getSandbox = get;
    await m.destroy(s.sandboxId);
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("a failed explicit DELETE of a live VM is not retried by the GC while it runs; once archived it is", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const s = await ready(m);
    const del = boat.deleteSandbox.bind(boat);
    let failDelete = true;
    boat.deleteSandbox = async (id) => {
      if (failDelete) throw new Error("boat 500");
      return del(id);
    };
    await assert.rejects(m.destroy(s.sandboxId), /boat 500/);
    assert.equal(records()[0]!.phase, "destroying");
    failDelete = false;
    await m.gc(() => {}, { force: true }); // live: back to ready, no DELETE
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
    // a second failed destroy, then boat parks it: the GC finishes the decided delete (no grace)
    failDelete = true;
    await assert.rejects(m.destroy(s.sandboxId), /boat 500/);
    failDelete = false;
    boat.info[s.sandboxId] = { state: "archived" };
    await m.gc(() => {}, { force: true }); // first sight of the park: recorded, nothing deleted this pass
    assert.deepEqual(boat.deleted, []);
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, [s.sandboxId]);
    assert.deepEqual(records(), []);
  });
});

describe("migration of records from the claim-based reaper", () => {
  function writeRecord(rec: Record<string, unknown>) {
    mkdirSync(join(state.dir, "sandboxes"), { recursive: true });
    writeFileSync(join(state.dir, "sandboxes", `${rec.sandboxId}.json`), JSON.stringify(rec));
  }
  const base = (id: string, phase: string) => ({
    sandboxId: id,
    name: id,
    phase,
    createdAt: iso(Date.now()),
    access: "full-access",
    idleMinutes: 10,
    ttlMinutes: 120,
    keepAlive: false,
    sawThread: true,
    version: 7,
    reapClaim: { by: "123-abc", at: iso(Date.now()), until: iso(Date.now() + HOUR) },
  });

  it("'claimed' becomes 'ready' (nothing was sent to boat), and claim fields are dropped", async () => {
    writeRecord(base("sbx_c", "claimed"));
    const boat = new FakeBoat();
    const m = manager(boat);
    const rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal((rec as any).reapClaim, undefined);
    assert.equal(m.find("sbx_c")!.phase, "ready");
    await m.reap();
    await m.gc();
    assert.deepEqual(boat.deleted, []);
  });

  it("a legacy 'destroying' record of a live VM is never deleted on upgrade; it goes back to ready", async () => {
    writeRecord(base("sbx_d", "destroying"));
    const boat = new FakeBoat(); // reports the VM running
    const m = manager(boat);
    assert.equal(records()[0]!.phase, "destroying");
    assert.equal((records()[0] as any).reapClaim, undefined);
    await m.reap();
    await m.gc();
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "ready");
  });

  it("a legacy 'destroying' record counts as automatic: deleted only archived AND parked for the grace", async () => {
    writeRecord(base("sbx_e", "destroying"));
    const boat = new FakeBoat();
    boat.info.sbx_e = { state: "archived", stoppedAt: iso(Date.now() - MIN) }; // QA repro: stopped 1 min ago
    const m = manager(boat);
    assert.equal(records()[0]!.destroyOrigin, "automatic");
    await m.reap();
    assert.deepEqual(boat.deleted, []); // the tick itself never deletes
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "destroying");
    // boat's stoppedAt alone does not age a park this manager first saw just now: the grace counts from then
    boat.info.sbx_e = { state: "archived", stoppedAt: iso(Date.now() - 25 * HOUR) };
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    parkedFor(m, m.find("sbx_e")!, 25 * HOUR); // the same park, 25 h later
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, ["sbx_e"]);
    assert.deepEqual(records(), []);
  });
});

describe("start pacing", () => {
  function fakeClock(start = 1_000_000_000_000) {
    let t = start;
    const sleeps: number[] = [];
    const clock: Clock = {
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    };
    return { clock, sleeps, advance: (ms: number) => (t += ms), now: () => t };
  }

  it("defaults to boat's $20 plan, configurable by env", () => {
    assert.deepEqual(DEFAULT_START_LIMITS, { perMinute: 12, perHour: 60, perDay: 200 });
    assert.deepEqual(startLimitsFromEnv({}), DEFAULT_START_LIMITS);
    assert.deepEqual(
      startLimitsFromEnv({ T3BOAT_STARTS_PER_MINUTE: "30", T3BOAT_STARTS_PER_HOUR: "210", T3BOAT_STARTS_PER_DAY: "840" }),
      { perMinute: 30, perHour: 210, perDay: 840 },
    );
    // nonsense falls back to the default
    assert.deepEqual(startLimitsFromEnv({ T3BOAT_STARTS_PER_MINUTE: "0", T3BOAT_STARTS_PER_HOUR: "x", T3BOAT_STARTS_PER_DAY: "-3" }), DEFAULT_START_LIMITS);
  });

  it("startWait: per-minute, per-hour and per-day windows", () => {
    const L = { perMinute: 2, perHour: 3, perDay: 4 };
    const now = 10 * 86_400_000;
    assert.deepEqual(startWait([], now, L), { waitMs: 0 });
    assert.deepEqual(startWait([now - 10_000, now - 5_000], now, L), { waitMs: 50_000, window: "minute" });
    assert.deepEqual(startWait([now - 50 * MIN, now - 2 * MIN, now - 90_000], now, L), { waitMs: 10 * MIN, window: "hour" });
    assert.deepEqual(startWait([now - 23 * HOUR, now - 5 * HOUR, now - 4 * HOUR, now - 3 * HOUR], now, L), { waitMs: HOUR, window: "day" });
    assert.deepEqual(startWait([now - 25 * HOUR, now - 2 * HOUR], now, L), { waitMs: 0 });
  });

  it("waits (up to 60 s) instead of failing, and reports each wait", async () => {
    const c = fakeClock();
    const pacer = new StartPacer(new StateStore(state.dir), { perMinute: 2, perHour: 100, perDay: 100 }, c.clock);
    const msgs: string[] = [];
    assert.equal(await pacer.acquire("create", (m) => msgs.push(m)), 0);
    assert.equal(await pacer.acquire("create", (m) => msgs.push(m)), 0);
    const waited = await pacer.acquire("create", (m) => msgs.push(m));
    assert.equal(waited, MIN);
    assert.deepEqual(c.sleeps, [MIN]);
    assert.match(msgs[0]!, /start pacing: create waits 60s for the per-minute start limit/);
  });

  it("long waits (hour/day windows) fail at once with the next free time instead of sleeping (B1)", async () => {
    const c = fakeClock();
    const pacer = new StartPacer(new StateStore(state.dir), { perMinute: 100, perHour: 1, perDay: 100 }, c.clock);
    await pacer.acquire("create");
    const msgs: string[] = [];
    const err = await pacer.acquire("resume", (m) => msgs.push(m)).then(
      () => assert.fail("expected a StartLimitError"),
      (e) => e,
    );
    assert.ok(err instanceof StartLimitError, String(err));
    assert.equal(err.kind, "start-rate");
    assert.equal(err.source, "pacer");
    assert.equal(err.window, "hour");
    assert.equal(err.nextStartAt, iso(c.now() + HOUR));
    assert.ok(err.message.includes(`nextStartAt ${iso(c.now() + HOUR)}`), err.message);
    assert.match(err.message, /limit kind start-rate/);
    assert.deepEqual(c.sleeps, []);
    assert.deepEqual(msgs, []);
    // nothing was recorded for the refused start
    assert.equal(JSON.parse(readFileSync(join(state.dir, "starts.json"), "utf8")).length, 1);
  });

  it("is shared by every manager (pacer) on the same state dir", async () => {
    const c = fakeClock();
    const L = { perMinute: 3, perHour: 100, perDay: 100 };
    const p1 = new StartPacer(new StateStore(state.dir), L, c.clock);
    const p2 = new StartPacer(new StateStore(state.dir), L, c.clock);
    await p1.acquire("create");
    await p2.acquire("create");
    await p1.acquire("create");
    assert.ok((await p2.acquire("create")) > 0);
    assert.equal(JSON.parse(readFileSync(join(state.dir, "starts.json"), "utf8")).length, 4);
  });

  it("fail closed: a pacer whose shared log can't be locked refuses (no per-process fallback)", async () => {
    const c = fakeClock();
    const store = new StateStore(state.dir);
    store.withNamedLock = () => {
      throw new Error("EROFS");
    };
    const pacer = new StartPacer(store, { perMinute: 1, perHour: 100, perDay: 100 }, c.clock);
    await assert.rejects(pacer.acquire("create"), StartPacingError);
  });

  it("fail closed: 13 fresh managers with an unusable shared log create nothing", async () => {
    const boat = new FakeBoat();
    mkdirSync(join(state.dir, "starts.json"), { recursive: true }); // unreadable/unwritable as a file
    const managers = Array.from({ length: 13 }, () => manager(boat));
    const results = await Promise.allSettled(managers.map((m, i) => m.create({ name: `p${i}` })));
    assert.ok(results.every((r) => r.status === "rejected" && /start pacing: the shared start log .* refusing/.test(String(r.reason))));
    assert.deepEqual(boat.created, []);
    assert.deepEqual(records(), []);
  });

  it("a corrupt shared log also refuses", async () => {
    const boat = new FakeBoat();
    writeFileSync(join(state.dir, "starts.json"), "{oops");
    await assert.rejects(manager(boat).create({ name: "x" }), /start pacing/);
    assert.deepEqual(boat.created, []);
  });

  it("13 fresh managers sharing a healthy log: the 13th create waits for the minute window", async () => {
    const c = fakeClock(Date.now());
    const boat = new FakeBoat();
    const managers = Array.from({ length: 13 }, () => manager(boat, {}, new FakeT3(), c.clock));
    for (const [i, m] of managers.entries()) await m.create({ name: `q${i}` });
    assert.equal(boat.created.length, 13);
    assert.deepEqual(c.sleeps, [MIN]);
  });

  it("create waits on the pacer before boat's create call, reporting it as progress", async () => {
    const c = fakeClock(Date.now());
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_STARTS_PER_MINUTE: "2" }, new FakeT3(), c.clock);
    await m.create({ name: "a" });
    await m.create({ name: "b" });
    const progress: string[] = [];
    await m.create({ name: "c" }, (p) => progress.push(p));
    assert.deepEqual(c.sleeps, [MIN]);
    assert.ok(progress.some((p) => /start pacing: create waits 60s for the per-minute start limit/.test(p)), progress.join("\n"));
    assert.equal(boat.created.length, 3);
  });

  it("no concurrency cap: many sandboxes can run at once", async () => {
    const boat = new FakeBoat();
    const m = manager(boat, { T3BOAT_STARTS_PER_MINUTE: "1000", T3BOAT_STARTS_PER_HOUR: "1000", T3BOAT_STARTS_PER_DAY: "1000" });
    await Promise.all(Array.from({ length: 25 }, (_, i) => m.create({ name: `n${i}` })));
    assert.equal(records().length, 25);
  });
});

describe("QA round 1 on ee71fdc: the GC fails closed", () => {
  async function parked(m: SandboxManager, boat: FakeBoat, opts = {}) {
    const s = await ready(m, {}, opts);
    boat.info[s.sandboxId] = { state: "archived" };
    await m.reap();
    assert.equal(m.find(s.sandboxId)!.phase, "parked");
    return s;
  }

  describe("1: protection on every GC path", () => {
    it("a 'destroying' retry checks boat's label too (label-only protected, archived): kept", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m, { phase: "destroying" });
      boat.info[s.sandboxId] = { state: "archived", labels: { [PROTECTED_LABEL]: "1" } };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.equal(records()[0]!.phase, "destroying");
    });

    it("an unforced destroy of a label-only protected sandbox is refused, and its record is untouched", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { labels: { [PROTECTED_LABEL]: "1" } };
      await assert.rejects(m.destroy(s.sandboxId), /is protected/);
      assert.equal(records()[0]!.phase, "ready");
      assert.deepEqual(boat.deleted, []);
    });

    it("boat answering without a usable body is treated as protected", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.getSandbox = async () => undefined as any;
      await assert.rejects(m.destroy(s.sandboxId), /could not verify/);
      assert.deepEqual(boat.deleted, []);
    });
  });

  describe("2: the GC deletes only what boat reports archived at that moment", () => {
    it("a decided delete (destroying) whose VM was resumed by hand is never deleted; destroy intent cleared", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await ready(m, {}, { protected: true });
      const del = boat.deleteSandbox.bind(boat);
      let fail = true;
      boat.deleteSandbox = async (id) => {
        if (fail) throw new Error("boat 500");
        return del(id);
      };
      await assert.rejects(m.destroy(s.sandboxId, { force: true }), /boat 500/);
      assert.equal(records()[0]!.forceDestroy, true);
      fail = false;
      boat.info[s.sandboxId] = { state: "running" }; // resumed by hand
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      const rec = records()[0]!;
      assert.equal(rec.phase, "ready");
      assert.equal(rec.forceDestroy, undefined);
      assert.equal(rec.parkedAt, undefined);
    });

    for (const state of ["archiving", "error", "provisioning"]) {
      it(`a decided delete is not sent while boat reports ${state}`, async () => {
        const boat = new FakeBoat();
        const m = manager(boat);
        const s = await ready(m, { phase: "destroying" });
        boat.info[s.sandboxId] = { state };
        await m.gc(() => {}, { force: true });
        assert.deepEqual(boat.deleted, []);
        assert.equal(records()[0]!.phase, "destroying");
      });
    }

    it("a GET failure during a retry sends nothing", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      await ready(m, { phase: "destroying" });
      boat.getSandbox = async () => {
        throw Object.assign(new Error("boat 503"), { status: 503 });
      };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
    });
  });

  describe("3: grace counts from the current park only", () => {
    it("parkedAt is cleared when boat reports the VM live, and set fresh (when the park is seen) on the next park", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await parked(m, boat);
      parkedFor(m, s, 30 * HOUR);
      boat.info[s.sandboxId] = { state: "ready" };
      await m.reap();
      assert.equal(records()[0]!.parkedAt, undefined);
      const stopped = Date.now() - 2 * MIN;
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(stopped) };
      await m.reap();
      assert.equal(records()[0]!.phase, "parked");
      assert.ok(Date.parse(records()[0]!.parkedAt!) >= stopped);
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < 5000);
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
    });

    it("a resume + repark the record missed: boat's later stoppedAt restarts the grace", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await parked(m, boat);
      parkedFor(m, s, 30 * HOUR);
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 5 * MIN) };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < 6 * MIN);
    });

    it("the same manager seeing a resume and a repark during the GC's GET: no delete", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await parked(m, boat);
      parkedFor(m, s, 30 * HOUR);
      const get = boat.getSandbox.bind(boat);
      let hooked = true;
      boat.getSandbox = async (id) => {
        if (hooked) {
          hooked = false;
          // resumed, ticked, re-parked, ticked: all inside the GC's GET, updating the shared record in place
          boat.info[id] = { state: "ready" };
          await m.reap();
          boat.info[id] = { state: "archived" };
          await m.reap();
        }
        return get(id);
      };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.equal(records()[0]!.phase, "parked");
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < MIN);
    });
  });

  describe("4: the GC lock has live-owner semantics", () => {
    afterEach(() => mock.timers.reset());

    it("a live GC owner stalled 11 min (mocked clock) keeps the lock: the second pass skips, one DELETE", async () => {
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m1 = manager(boat, {}, t3);
      const m2 = manager(boat, {}, t3);
      const s = await parked(m1, boat);
      parkedFor(m1, s, 30 * HOUR);
      let release!: () => void;
      const hang = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const inUnlink = new Promise<void>((r) => (entered = r));
      t3.unlink = async () => {
        entered();
        await hang;
      };
      const first = m1.gc(() => {}, { force: true });
      await inUnlink;
      mock.timers.tick(11 * MIN);
      assert.equal(await m2.gc(() => {}, { force: true }), undefined);
      release();
      assert.equal(await first, 1);
      assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length, 1);
    });

    it("a live pid's lock is taken over only when older than GC_LOCK_STALE_MS", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const lock = join(state.dir, "gc.lock");
      writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live", at: Date.now() - 11 * MIN }));
      assert.equal(await m.gc(() => {}, { force: true }), undefined);
      writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "wedged", at: Date.now() - GC_LOCK_STALE_MS - MIN }));
      assert.equal(await m.gc(() => {}, { force: true }), 0);
    });

    it("the holder refreshes the lock as it goes", async () => {
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const boat = new FakeBoat();
      const m = manager(boat);
      const a = await parked(m, boat);
      const b = await parked(m, boat);
      parkedFor(m, a, 30 * HOUR);
      parkedFor(m, b, 30 * HOUR);
      const stamps: number[] = [];
      const get = boat.getSandbox.bind(boat);
      boat.getSandbox = async (id) => {
        stamps.push(JSON.parse(readFileSync(join(state.dir, "gc.lock"), "utf8")).at);
        mock.timers.tick(HOUR);
        return get(id);
      };
      await m.gc(() => {}, { force: true });
      assert.equal(stamps.length, 4); // two boat reads per sandbox (decision, then right before the DELETE)
      assert.ok(stamps[2]! - stamps[0]! >= HOUR, String(stamps));
    });

    it("two passes acting on the same record version: only the first commits; no second DELETE", async () => {
      const boat = new FakeBoat();
      const m1 = manager(boat);
      const m2 = manager(boat);
      const s = await parked(m1, boat);
      parkedFor(m1, s, 30 * HOUR);
      const get = boat.getSandbox.bind(boat);
      let release!: () => void;
      const hang = new Promise<void>((r) => (release = r));
      let entered!: () => void;
      const inGet = new Promise<void>((r) => (entered = r));
      let first = true;
      boat.getSandbox = async (id) => {
        if (first) {
          first = false;
          entered();
          await hang; // m1 decided on version v and waits here
        }
        return get(id);
      };
      const p1 = m1.gc(() => {}, { force: true });
      await inGet;
      rmSync(join(state.dir, "gc.lock")); // as if the lock were lost: a second pass runs on version v too
      assert.equal(await m2.gc(() => {}, { force: true }), 1);
      release();
      assert.equal(await p1, 0); // its compare-and-swap fails: the record is gone/changed
      assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length, 1);
    });
  });
});

describe("QA round 2 on e2f96f0", () => {
  describe("1: only an explicit destroy skips the grace", () => {
    it("a failed GC DELETE, then resume + repark: the retry waits for the new park's full grace", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) };
      await m.reap();
      assert.equal(records()[0]!.phase, "parked");
      parkedFor(m, s, 30 * HOUR); // this park, observed for 30 h
      const del = boat.deleteSandbox.bind(boat);
      let fail = true;
      boat.deleteSandbox = async (id) => {
        if (fail) throw new Error("boat 500");
        return del(id);
      };
      await m.gc(() => {}, { force: true }); // decided (automatic), DELETE failed
      assert.equal(records()[0]!.phase, "destroying");
      assert.equal(records()[0]!.destroyOrigin, "automatic");
      fail = false;
      // resumed and parked again between passes: boat's stoppedAt is one minute old
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - MIN) };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < 2 * MIN);
      // once the new park reaches the grace, it goes
      parkedFor(m, s, 25 * HOUR);
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });

    it("a failed create's automatic delete also waits for archived + grace", async () => {
      const boat = new FakeBoat({ installExitCode: 1 });
      const del = boat.deleteSandbox.bind(boat);
      let fail = true;
      boat.deleteSandbox = async (id) => {
        if (fail) throw new Error("boat 503");
        return del(id);
      };
      const m = manager(boat);
      await assert.rejects(m.create({ name: "x" }));
      fail = false;
      const id = records()[0]!.sandboxId;
      assert.equal(records()[0]!.destroyOrigin, "automatic");
      boat.info[id] = { state: "archived", stoppedAt: iso(Date.now() - 10 * MIN) };
      await m.reap(); // notes the park on the destroying record
      assert.ok(records()[0]!.parkedAt);
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
    });

    it("an explicit destroy's retry needs archived only (no grace)", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      const del = boat.deleteSandbox.bind(boat);
      let fail = true;
      boat.deleteSandbox = async (id) => {
        if (fail) throw new Error("boat 500");
        return del(id);
      };
      await assert.rejects(m.destroy(s.sandboxId));
      assert.equal(records()[0]!.destroyOrigin, "explicit");
      fail = false;
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - MIN) };
      await m.gc(() => {}, { force: true }); // pins the park (a changed record is never deleted on that pass)
      assert.deepEqual(boat.deleted, []);
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });
  });

  describe("2: boat is re-read right before the DELETE; unlink comes after it", () => {
    async function oldParked(m: SandboxManager, boat: FakeBoat, t3?: FakeT3) {
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) };
      await m.reap();
      parkedFor(m, s, 30 * HOUR);
      return s;
    }

    it("a VM that resumes after the decision (during the commit and its awaits) gets no DELETE", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await oldParked(m, boat);
      const get = boat.getSandbox.bind(boat);
      let reads = 0;
      boat.getSandbox = async (id) => {
        const r = await get(id);
        if (++reads === 1) boat.info[id] = { state: "running" }; // resumes right after the decision's read
        return r;
      };
      await m.gc(() => {}, { force: true });
      assert.equal(reads, 2);
      assert.deepEqual(boat.deleted, []);
      assert.deepEqual(t3.unlinks, []);
      const rec = records()[0]!;
      assert.equal(rec.phase, "ready");
      assert.equal(rec.destroyOrigin, undefined);
      assert.equal(rec.parkedAt, undefined);
    });

    it("order: GET, GET, DELETE, then unlink; a failed unlink keeps the record 'destroying'", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const order: string[] = [];
      const m = manager(boat, {}, t3);
      const s = await oldParked(m, boat);
      const get = boat.getSandbox.bind(boat);
      boat.getSandbox = async (id) => {
        order.push("get");
        return get(id);
      };
      const del = boat.deleteSandbox.bind(boat);
      boat.deleteSandbox = async (id) => {
        order.push("delete");
        return del(id);
      };
      t3.unlink = async () => {
        order.push("unlink");
        throw new Error("t3 busy");
      };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(order, ["get", "get", "delete", "unlink"]);
      assert.equal(records()[0]!.phase, "destroying");
      // next pass: boat 404 -> unlink retried, record cleared, no second DELETE
      boat.gone.add(s.sandboxId);
      t3.unlink = async () => {
        order.push("unlink");
      };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(records(), []);
      assert.equal(order.filter((o) => o === "delete").length, 1);
    });
  });

  describe("3: strict parsing of boat's answer", () => {
    for (const [what, body] of [
      ["an empty 200 ({})", {}],
      ["another sandbox's id", { id: "sbx_other", state: "ready", labels: {} }],
      ["no labels", { state: "ready" }],
      ["non-object labels", { state: "ready", labels: "t3boatProtected=1" }],
      ["array labels", { state: "ready", labels: [] }],
      ["null", null],
    ] as const) {
      it(`${what} counts as protected: an unforced destroy is refused`, async () => {
        const boat = new FakeBoat();
        const m = manager(boat);
        const s = await ready(m);
        boat.getSandbox = async (id) => {
          if (body === null) return null as any;
          return ("id" in body ? { ...body } : { id, ...body }) as any;
        };
        await assert.rejects(m.destroy(s.sandboxId), /could not verify/);
        assert.deepEqual(boat.deleted, []);
      });
    }

    it("the real client turning an empty 200 into {} (127.0.0.1 mock) is refused, not deleted", async () => {
      const { createServer } = await import("node:http");
      const hits: string[] = [];
      const server = createServer((req, res) => {
        hits.push(`${req.method} ${req.url}`);
        res.writeHead(200).end(""); // empty body for everything
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const { BoatClient } = await import("../src/boat.ts");
        const port = (server.address() as import("node:net").AddressInfo).port;
        const client = new BoatClient("test-key", `http://127.0.0.1:${port}/api/v1`);
        const m = new SandboxManager(client, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: "0.0.0-test" } });
        const store = new StateStore<ManagedSandbox>(state.dir);
        store.mutate("sbx_p", () => ({
          sandboxId: "sbx_p", name: "p", phase: "ready", createdAt: iso(Date.now()), access: "full-access",
          idleMinutes: 10, ttlMinutes: 30, keepAlive: false, sawThread: false,
        }) as ManagedSandbox);
        await assert.rejects(m.destroy("sbx_p"), /could not verify/);
        assert.ok(!hits.some((h) => h.startsWith("DELETE")), hits.join("\n"));
      } finally {
        server.close();
      }
    });

    it("the GC's archived check is strict too: an archived body for another id, or without labels, deletes nothing", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) };
      await m.reap();
      boat.getSandbox = async () => ({ id: "sbx_other", state: "archived", labels: {} }) as any;
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      boat.getSandbox = async (id) => ({ id, state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) }) as any; // no labels
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.equal(records()[0]!.phase, "parked");
    });
  });
});

describe("QA round 3 on ae23d65: one parser, one delete predicate, current-park age", () => {
  /** A sandbox parked (this park observed) for 30 h, boat agreeing (archived, stoppedAt 30 h ago). */
  async function oldParked(m: SandboxManager, boat: FakeBoat) {
    const s = await ready(m);
    boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) };
    await m.reap();
    parkedFor(m, s, 30 * HOUR);
    return s;
  }

  /** boat answers the GC's second (final) GET with `body(id)` instead. */
  function finalRead(boat: FakeBoat, body: (id: string) => unknown) {
    const get = boat.getSandbox.bind(boat);
    let reads = 0;
    boat.getSandbox = async (id) => (++reads === 2 ? (body(id) as any) : get(id));
    return () => reads;
  }

  describe("B: the delete predicate runs on the final read too", () => {
    it("protected label on the final read: no DELETE, nothing unlinked", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await oldParked(m, boat);
      const stoppedAt = boat.info[s.sandboxId]!.stoppedAt; // the same park
      const reads = finalRead(boat, (id) => ({
        id,
        state: "archived",
        stoppedAt,
        labels: { [PROTECTED_LABEL]: "1" },
      }));
      const { logs, log } = collect();
      await m.gc(log, { force: true });
      assert.equal(reads(), 2);
      assert.deepEqual(boat.deleted, []);
      assert.deepEqual(t3.unlinks, []);
      assert.equal(records().length, 1);
      assert.ok(logs.some((l) => /final check.*protected/.test(l)), logs.join("\n"));
    });

    for (const [what, labels] of [
      ["omitted", undefined],
      ["array", ["t3boatProtected"]],
      ["null", null],
      ["string", "t3boatProtected=1"],
    ] as const) {
      it(`${what} labels on the final read: no DELETE`, async () => {
        const boat = new FakeBoat();
        const t3 = new FakeT3();
        const m = manager(boat, {}, t3);
        const s = await oldParked(m, boat);
        const stoppedAt = boat.info[s.sandboxId]!.stoppedAt;
        finalRead(boat, (id) => ({
          id,
          state: "archived",
          stoppedAt,
          ...(labels === undefined ? {} : { labels }),
        }));
        await m.gc(() => {}, { force: true });
        assert.deepEqual(boat.deleted, []);
        assert.deepEqual(t3.unlinks, []);
        assert.equal(records().length, 1);
      });
    }

    it("control: the same final read with plain labels deletes", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await oldParked(m, boat);
      const stoppedAt = boat.info[s.sandboxId]!.stoppedAt;
      finalRead(boat, (id) => ({ id, state: "archived", stoppedAt, labels: {} }));
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });

    it("an unforced explicit retry checks the final read's labels too; a forced one does not", async () => {
      for (const force of [false, true]) {
        state.cleanup();
        state = tempStateDir();
        const boat = new FakeBoat();
        const m = manager(boat);
        const s = await ready(m);
        const del = boat.deleteSandbox.bind(boat);
        let fail = true;
        boat.deleteSandbox = async (id) => {
          if (fail) throw new Error("boat 500");
          return del(id);
        };
        await assert.rejects(m.destroy(s.sandboxId, { force }));
        fail = false;
        boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - MIN) };
        await m.gc(() => {}, { force: true }); // pins the park
        assert.deepEqual(boat.deleted, []);
        finalRead(boat, (id) => ({ id, state: "archived", labels: { [PROTECTED_LABEL]: "1" } }));
        await m.gc(() => {}, { force: true });
        assert.deepEqual(boat.deleted, force ? [s.sandboxId] : []);
      }
    });
  });

  describe("C: park age measures the current park only", () => {
    it("QA repro: failed GC DELETE after 25 h, resume + repark seen as archiving, boat omits stoppedAt: no DELETE", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived" };
      await m.reap();
      parkedFor(m, s, 25 * HOUR);
      const del = boat.deleteSandbox.bind(boat);
      let fail = true;
      boat.deleteSandbox = async (id) => {
        if (fail) throw new Error("boat 500");
        return del(id);
      };
      await m.gc(() => {}, { force: true });
      assert.equal(records()[0]!.phase, "destroying");
      assert.equal(records()[0]!.destroyOrigin, "automatic");
      fail = false;
      // resumed and stopping again; boat sends no stoppedAt from here on
      boat.info[s.sandboxId] = { state: "archiving" };
      const { logs, log } = collect();
      await m.reap(log);
      const rec = records()[0]!;
      assert.ok(Date.now() - Date.parse(rec.parkedAt!) < 5000, "a new park starts its own parkedAt");
      assert.ok(logs.some((l) => /stopped again/.test(l)), logs.join("\n"));
      boat.info[s.sandboxId] = { state: "archived" };
      await m.reap();
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.deepEqual(t3.unlinks, []);
      assert.equal(records()[0]!.phase, "destroying");
    });

    it("the repark between ticks (nothing observed it), boat omits stoppedAt: no DELETE", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived" };
      await m.reap();
      parkedFor(m, s, 25 * HOUR);
      const del = boat.deleteSandbox.bind(boat);
      let fail = true;
      boat.deleteSandbox = async (id) => {
        if (fail) throw new Error("boat 500");
        return del(id);
      };
      await m.gc(() => {}, { force: true });
      assert.equal(records()[0]!.phase, "destroying");
      fail = false;
      // resumed and parked again with no tick in between: boat reports archived, without stoppedAt
      boat.info[s.sandboxId] = { state: "archived" };
      const { logs, log } = collect();
      await m.gc(log, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.ok(logs.some((l) => /no evidence/.test(l)), logs.join("\n"));
      // control: boat's stoppedAt for the park (here 1 min old) restarts the grace instead
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - MIN) };
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < 5000);
    });

    it("an automatic delete needs boat's stoppedAt: a long-observed park without it is kept", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived" };
      await m.reap();
      m.update(m.find(s.sandboxId)!, { parkedAt: iso(Date.now() - 100 * HOUR) });
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.equal(records()[0]!.phase, "parked");
    });

    it("a new park on a 'destroying' record never reuses the old parkedAt (live, then archived)", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived" };
      await m.reap();
      parkedFor(m, s, 30 * HOUR);
      m.update(m.find(s.sandboxId)!, { phase: "destroying", destroyOrigin: "automatic" });
      boat.info[s.sandboxId] = { state: "running" };
      await m.reap(); // live: parkedAt cleared
      assert.equal(records()[0]!.parkedAt, undefined);
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) }; // a stale stoppedAt
      await m.reap();
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < 5000);
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
    });

    it("the GC's final read seeing a new stop (archiving) restarts the grace instead of deleting", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      await oldParked(m, boat);
      finalRead(boat, (id) => ({ id, state: "archiving", labels: {} }));
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, []);
      assert.ok(Date.now() - Date.parse(records()[0]!.parkedAt!) < 5000);
    });
  });

  describe("A: one strict parser; only an HTTP 404 means gone", () => {
    it("a 200 with state 'gone': no unlink, no clear (reap and GC)", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await oldParked(m, boat);
      boat.info[s.sandboxId] = { state: "gone" };
      await m.reap();
      await m.gc(() => {}, { force: true });
      assert.deepEqual(t3.unlinks, []);
      assert.deepEqual(boat.deleted, []);
      assert.equal(records().length, 1);
      assert.equal(records()[0]!.phase, "parked");
      // a ready one too
      const r = await ready(m);
      boat.info[r.sandboxId] = { state: "gone" };
      await m.reap();
      assert.equal(records().length, 2);
      assert.deepEqual(t3.unlinks, []);
      // control: an actual 404 clears it
      boat.gone.add(r.sandboxId);
      await m.reap();
      assert.deepEqual(t3.unlinks, [r.environmentId]);
    });

    it("array labels with state archived: reap does not park", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived", labels: ["x"] as any };
      await m.reap();
      const rec = records()[0]!;
      assert.equal(rec.phase, "ready");
      assert.equal(rec.parkedAt, undefined);
    });

    it("an unknown state string or missing labels changes nothing: no park, no unpark", async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await oldParked(m, boat);
      const before = records()[0]!;
      for (const body of [
        { id: s.sandboxId, state: "running" }, // no labels
        { id: s.sandboxId, state: "hibernating", labels: {} }, // a state boat does not report
        { id: s.sandboxId, state: "running", labels: null },
      ]) {
        boat.getSandbox = async () => body as any;
        await m.reap();
        await m.gc(() => {}, { force: true });
        const rec = records()[0]!;
        assert.equal(rec.phase, "parked");
        assert.equal(rec.parkedAt, before.parkedAt);
      }
      assert.deepEqual(boat.deleted, []);
    });
  });
});

describe("QA round 4 on 6594dc2", () => {
  describe("1: stoppedAt counts only as a strict ISO 8601 date-time", () => {
    /** A park observed for 30 h whose boat answer then carries `stoppedAt` as given. */
    async function parkedWith(stoppedAt: unknown | ((pinned: number) => unknown)) {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await ready(m);
      boat.info[s.sandboxId] = { state: "archived" };
      await m.reap();
      parkedFor(m, s, 30 * HOUR);
      const pinned = m.find(s.sandboxId)!.parkStoppedAt!;
      boat.info[s.sandboxId] = { state: "archived", stoppedAt: typeof stoppedAt === "function" ? stoppedAt(pinned) : stoppedAt };
      await m.gc(() => {}, { force: true });
      return { boat, t3, s };
    }

    for (const [what, value] of [
      ["0", 0],
      ["an array", [iso(Date.now() - 30 * HOUR)]],
      ["an object", {}],
      ["an empty string", ""],
      ["'yesterday'", "yesterday"],
      ["an epoch-ms number", Date.now() - 30 * HOUR],
      ["a non-ISO date string", new Date(Date.now() - 30 * HOUR).toUTCString()],
      ["a date without a time", iso(Date.now() - 30 * HOUR).slice(0, 10)],
      ["a future date", iso(Date.now() + 2 * HOUR)],
    ] as const) {
      it(`${what}: no evidence, no DELETE`, async () => {
        const { boat, t3 } = await parkedWith(value);
        assert.deepEqual(boat.deleted, []);
        assert.deepEqual(t3.unlinks, []);
        assert.equal(records().length, 1);
      });
    }

    it("a valid recent ISO date-time: no DELETE before the grace", async () => {
      const { boat } = await parkedWith(iso(Date.now() - MIN));
      assert.deepEqual(boat.deleted, []);
    });

    it("control: a valid old ISO date-time deletes", async () => {
      const { boat, s } = await parkedWith((pinned: number) => iso(pinned));
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });

    it("control: a valid old ISO date-time with an offset deletes", async () => {
      const { boat, s } = await parkedWith((pinned: number) => new Date(pinned + 2 * HOUR).toISOString().replace("Z", "+02:00"));
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });
  });

  describe("2: an unforced explicit destroy re-reads boat right before the DELETE", () => {
    it("a protected label added during the unlink: no DELETE, a clear error", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await ready(m);
      const order: string[] = [];
      const get = boat.getSandbox.bind(boat);
      boat.getSandbox = async (id) => {
        order.push("get");
        return get(id);
      };
      t3.unlink = async () => {
        order.push("unlink");
        boat.info[s.sandboxId] = { labels: { [PROTECTED_LABEL]: "1" } };
      };
      await assert.rejects(m.destroy(s.sandboxId), /is protected.*pass force.*NOT deleted/s);
      assert.deepEqual(order, ["get", "unlink", "get"]);
      assert.deepEqual(boat.deleted, []);
      assert.equal(records()[0]!.phase, "destroying");
    });

    it("a malformed answer during the unlink: no DELETE", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await ready(m);
      t3.unlink = async () => {
        boat.info[s.sandboxId] = { labels: [] as any };
      };
      await assert.rejects(m.destroy(s.sandboxId), /could not verify/);
      assert.deepEqual(boat.deleted, []);
    });

    it("forced: protection is not read, the DELETE goes ahead", async () => {
      const boat = new FakeBoat();
      const t3 = new FakeT3();
      const m = manager(boat, {}, t3);
      const s = await ready(m);
      let reads = 0;
      const get = boat.getSandbox.bind(boat);
      boat.getSandbox = async (id) => {
        reads++;
        return get(id);
      };
      t3.unlink = async () => {
        boat.info[s.sandboxId] = { labels: { [PROTECTED_LABEL]: "1" } };
      };
      await m.destroy(s.sandboxId, { force: true });
      assert.equal(reads, 0);
      assert.deepEqual(boat.deleted, [s.sandboxId]);
      assert.deepEqual(records(), []);
    });
  });
});

describe("QA round 5 on d24d7ad: park identity pinned to boat's exact stoppedAt", () => {
  afterEach(() => mock.timers.reset());

  /** A sandbox created 50 h ago, parked and pinned (stoppedAt 30 h ago), with the GC's reads scripted. */
  async function pinnedPark() {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const s = await ready(m, { createdAt: iso(Date.now() - 50 * HOUR) });
    boat.info[s.sandboxId] = { state: "archived" };
    await m.reap();
    parkedFor(m, s, 30 * HOUR);
    const pinned = m.find(s.sandboxId)!.parkStoppedAt!;
    return { boat, t3, m, s, pinned };
  }

  /** Scripts the GC's reads: read N (1-based) answers with `stoppedAt` from `on[N]`, else the pinned one. */
  function script(boat: FakeBoat, pinned: number, on: Record<number, unknown>) {
    let reads = 0;
    boat.getSandbox = async (id) => {
      reads++;
      const stoppedAt = reads in on ? on[reads] : iso(pinned);
      return { id, state: "archived", labels: {}, stoppedAt } as any;
    };
  }

  describe("(a) an invalid, zero or pre-creation stoppedAt on either GC read: no DELETE", () => {
    const cases: [string, (s: ManagedSandbox) => unknown][] = [
      ["2026-02-30T12:00:00Z (rolls over to March)", () => "2026-02-30T12:00:00Z"],
      ["2026-02-29T12:00:00Z (not a leap year)", () => "2026-02-29T12:00:00Z"],
      ["T24:00:00Z", () => "2026-01-10T24:00:00Z"],
      ["an offset out of range", () => "2026-01-10T10:00:00+24:00"],
      ["Go zero time 0001-01-01T00:00:00Z", () => "0001-01-01T00:00:00Z"],
      ["epoch 1970-01-01T00:00:00Z", () => "1970-01-01T00:00:00Z"],
      ["createdAt - 5 min", (s) => iso(Date.parse(s.createdAt) - 5 * MIN)],
    ];
    for (const [what, value] of cases) {
      for (const read of [1, 2]) {
        it(`${what} on read ${read}`, async () => {
          const { boat, t3, m, s, pinned } = await pinnedPark();
          script(boat, pinned, { [read]: value(m.find(s.sandboxId)!) });
          await m.gc(() => {}, { force: true });
          assert.deepEqual(boat.deleted, []);
          assert.deepEqual(t3.unlinks, []);
          assert.equal(records().length, 1);
        });
      }
    }

    it("control: the pinned stoppedAt on both reads deletes", async () => {
      const { boat, m, s, pinned } = await pinnedPark();
      script(boat, pinned, {});
      await m.gc(() => {}, { force: true });
      assert.deepEqual(boat.deleted, [s.sandboxId]);
    });
  });

  describe("(b) old parkedAt with a different stoppedAt (earlier or later) re-pins, no DELETE until a new grace", () => {
    for (const [what, shift] of [
      ["earlier", -2 * HOUR],
      ["later", 2 * HOUR],
    ] as const) {
      for (const read of [1, 2]) {
        it(`${what} stoppedAt on read ${read}`, async () => {
          const { boat, m, s, pinned } = await pinnedPark();
          const other = pinned + shift;
          script(boat, pinned, { [read]: iso(other) });
          await m.gc(() => {}, { force: true });
          assert.deepEqual(boat.deleted, []);
          const rec = records()[0]!;
          assert.equal(rec.parkStoppedAt, other);
          assert.ok(Date.now() - Date.parse(rec.parkedAt!) < 5000);
          // boat keeps saying the new value: still no DELETE until a full grace from the re-pin
          script(boat, other, {});
          await m.gc(() => {}, { force: true });
          assert.deepEqual(boat.deleted, []);
          m.update(m.find(s.sandboxId)!, { parkedAt: iso(Date.now() - 25 * HOUR) });
          await m.gc(() => {}, { force: true });
          assert.deepEqual(boat.deleted, [s.sandboxId]);
        });
      }
    }
  });

  it("(c) first sight of a 48 h-old archived VM only pins; 24 h later, the same stoppedAt deletes", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m, { createdAt: iso(Date.now() - 50 * HOUR) });
    const stoppedAt = iso(Date.now() - 48 * HOUR);
    boat.info[s.sandboxId] = { state: "archived", stoppedAt };
    m.update(m.find(s.sandboxId)!, { phase: "parked" }); // parked before this manager ever looked
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.parkStoppedAt, Date.parse(stoppedAt));
    mock.timers.tick(23 * HOUR);
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    mock.timers.tick(HOUR);
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, [s.sandboxId]);
  });

  it("regression: another process returns the record to ready during the GC's GET, then it reparks: no DELETE", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, {}, t3);
    const other = manager(boat, {}, t3);
    const s = await ready(m);
    const del = boat.deleteSandbox.bind(boat);
    let fail = true;
    boat.deleteSandbox = async (id) => {
      if (fail) throw new Error("boat 500");
      return del(id);
    };
    await assert.rejects(m.destroy(s.sandboxId)); // explicit, destroying
    fail = false;
    const stoppedAt = iso(Date.now() - MIN);
    const get = boat.getSandbox.bind(boat);
    let hooked = true;
    boat.getSandbox = async (id) => {
      if (hooked) {
        hooked = false;
        // inside the GC's first GET: another process sees it live (back to ready), then boat parks it again
        boat.info[id] = { state: "running" };
        await other.reap();
        assert.equal(records()[0]!.phase, "ready");
        boat.info[id] = { state: "archived", stoppedAt };
      }
      return get(id);
    };
    await m.gc(() => {}, { force: true });
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    const rec = records()[0]!;
    assert.notEqual(rec.destroyOrigin, "explicit");
    assert.notEqual(rec.phase, "destroying");
  });

  it("maintainTtl clears 'destroying' and an explicit destroyOrigin when boat reports the VM live", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await ready(m);
    const del = boat.deleteSandbox.bind(boat);
    let fail = true;
    boat.deleteSandbox = async (id) => {
      if (fail) throw new Error("boat 500");
      return del(id);
    };
    await assert.rejects(m.destroy(s.sandboxId, { force: true }));
    assert.equal(records()[0]!.destroyOrigin, "explicit");
    fail = false;
    boat.info[s.sandboxId] = { state: "running" };
    await m.reap();
    const rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.equal(rec.destroyOrigin, undefined);
    assert.equal(rec.forceDestroy, undefined);
    // a later park is a normal park: not deleted at once on the old explicit decision
    boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - MIN) };
    await m.reap();
    await m.gc(() => {}, { force: true });
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, []);
    assert.equal(records()[0]!.phase, "parked");
  });
});

describe("issue #7: stale GC owner re-checks lock token before each delete", () => {
  afterEach(() => mock.timers.reset());

  async function oldParked(m: SandboxManager, boat: FakeBoat, name?: string) {
    const s = await ready(m, name ? { name } : {});
    boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 30 * HOUR) };
    await m.reap();
    parkedFor(m, s, 30 * HOUR);
    return s;
  }

  it("stale owner stalled > 6h before DELETE aborts without deleting or counting; replacement deletes once", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const m2 = manager(boat, {}, t3);
    const s = await oldParked(m1, boat, "stale-final");

    const get = boat.getSandbox.bind(boat);
    let reads = 0;
    let releaseRead2!: () => void;
    const stallRead2 = new Promise<void>((r) => (releaseRead2 = r));
    let enteredRead2!: () => void;
    const atRead2 = new Promise<void>((r) => (enteredRead2 = r));
    boat.getSandbox = async (id) => {
      reads++;
      if (reads === 2) {
        // m1 stalls on its final GET before DELETE past the 6h stale window.
        enteredRead2();
        await stallRead2;
      }
      return get(id);
    };

    // If m1 mistakenly enters deleteSandbox with a stale lock, m2 steals the lock concurrently and also DELETEs.
    const del = boat.deleteSandbox.bind(boat);
    const log2 = collect();
    let m2Run: Promise<number | undefined> | undefined;
    boat.deleteSandbox = async (id) => {
      if (!m2Run) {
        m2Run = m2.gc(log2.log, { force: true });
        await m2Run;
      }
      return del(id);
    };

    const log1 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atRead2;
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    releaseRead2();
    const c1 = await p1;
    const c2 = m2Run ? await m2Run : await m2.gc(log2.log, { force: true });

    assert.equal(c1, 0, `stale owner must not count a delete (logs: ${log1.logs.join("; ")})`);
    assert.equal(c2, 1, `replacement owner must delete and count once (logs: ${log2.logs.join("; ")})`);
    assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length, 1);
    assert.equal(t3.unlinks.length, 1);
    assert.ok(!log1.logs.some((l) => /^deleted /.test(l)), log1.logs.join("\n"));
    assert.ok(log1.logs.some((l) => /GC lock was lost/.test(l)), log1.logs.join("\n"));
    assert.ok(log2.logs.some((l) => /^deleted stale-final:/.test(l)), log2.logs.join("\n"));
  });

  it("stale owner stalled > 6h in first GET aborts without mutating state or breaking replacement's CAS", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const m2 = manager(boat, {}, t3);
    const s = await oldParked(m1, boat, "stale-first");

    const get = boat.getSandbox.bind(boat);
    let calls = 0;
    let releaseM1!: () => void;
    const stallM1 = new Promise<void>((r) => (releaseM1 = r));
    let m1AtGet!: () => void;
    const atM1 = new Promise<void>((r) => (m1AtGet = r));
    let releaseM2!: () => void;
    const stallM2 = new Promise<void>((r) => (releaseM2 = r));
    let m2AtGet!: () => void;
    const atM2 = new Promise<void>((r) => (m2AtGet = r));

    boat.getSandbox = async (id) => {
      const n = ++calls;
      if (n === 1) {
        m1AtGet();
        await stallM1;
      } else if (n === 2) {
        m2AtGet();
        await stallM2;
      }
      return get(id);
    };

    const log1 = collect();
    const log2 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atM1;
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    // Replacement steals the lock and pauses in its first GET.
    const p2 = m2.gc(log2.log, { force: true });
    await atM2;
    // Stale owner resumes first: must notice lost lock and NOT bump the record version or issue another GET/DELETE.
    releaseM1();
    const c1 = await p1;
    releaseM2();
    const c2 = await p2;

    assert.equal(c1, 0);
    assert.equal(c2, 1);
    assert.equal(calls, 3, "m1 must not issue a second GET after losing the lock");
    assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length, 1);
    assert.deepEqual(boat.deleted, [s.sandboxId]);
    assert.ok(!log1.logs.some((l) => /^deleted /.test(l)), log1.logs.join("\n"));
    assert.ok(log2.logs.some((l) => /^deleted stale-first:/.test(l)), log2.logs.join("\n"));
  });

  it("stale owner resuming after replacement deleted the sandbox (404) does not unlink or log a duplicate", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const m2 = manager(boat, {}, t3);
    const s = await oldParked(m1, boat, "stale-gone");

    const get = boat.getSandbox.bind(boat);
    let reads = 0;
    let releaseRead2!: () => void;
    const stallRead2 = new Promise<void>((r) => (releaseRead2 = r));
    let enteredRead2!: () => void;
    const atRead2 = new Promise<void>((r) => (enteredRead2 = r));
    boat.getSandbox = async (id) => {
      reads++;
      if (reads === 2) {
        enteredRead2();
        await stallRead2;
      }
      return get(id);
    };
    const del = boat.deleteSandbox.bind(boat);
    boat.deleteSandbox = async (id) => {
      await del(id);
      boat.gone.add(id); // boat answers 404 after replacement deletes it
    };

    const log1 = collect();
    const log2 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atRead2;
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    // Replacement takes over, deletes s, and releases gc.lock.
    assert.equal(await m2.gc(log2.log, { force: true }), 1);
    releaseRead2();
    assert.equal(await p1, 0);

    assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length, 1);
    assert.deepEqual(t3.unlinks, [s.environmentId], "stale owner must not unlink again after losing the lock");
    assert.ok(!log1.logs.some((l) => /^deleted |gone on boat/.test(l)), log1.logs.join("\n"));
  });

  it("stale owner that loses the lock during DELETE does not double-count or double-log", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const m2 = manager(boat, {}, t3);
    const s = await oldParked(m1, boat, "stale-inflight");

    const del = boat.deleteSandbox.bind(boat);
    let firstDel = true;
    let releaseDel!: () => void;
    const stallDel = new Promise<void>((r) => (releaseDel = r));
    let enteredDel!: () => void;
    const atDel = new Promise<void>((r) => (enteredDel = r));
    boat.deleteSandbox = async (id) => {
      if (firstDel) {
        firstDel = false;
        enteredDel();
        await stallDel;
        return; // 404 = already gone after replacement deleted it
      }
      return del(id);
    };

    const log1 = collect();
    const log2 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atDel;
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    const c2 = await m2.gc(log2.log, { force: true });
    releaseDel();
    const c1 = await p1;

    assert.equal(c2, 1);
    assert.equal(c1, 0, "stale owner must not count a delete once its lock was lost");
    assert.equal(t3.unlinks.length, 1);
    assert.ok(!log1.logs.some((l) => /^deleted /.test(l)), log1.logs.join("\n"));
    assert.ok(log2.logs.some((l) => /^deleted stale-inflight:/.test(l)), log2.logs.join("\n"));
  });

  it("two sandboxes: stale owner counts only the sandbox deleted under its held lock", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const m2 = manager(boat, {}, t3);
    const s1 = await oldParked(m1, boat, "box-one");
    const s2 = await oldParked(m1, boat, "box-two");

    const get = boat.getSandbox.bind(boat);
    let s2Reads = 0;
    let releaseS2!: () => void;
    const stallS2 = new Promise<void>((r) => (releaseS2 = r));
    let enteredS2!: () => void;
    const atS2 = new Promise<void>((r) => (enteredS2 = r));
    boat.getSandbox = async (id) => {
      if (id === s2.sandboxId && ++s2Reads === 2) {
        enteredS2();
        await stallS2;
      }
      return get(id);
    };

    const log1 = collect();
    const log2 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atS2; // s1 was deleted under held lock; now m1 stalls on s2's final GET
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    const c2 = await m2.gc(log2.log, { force: true });
    releaseS2();
    const c1 = await p1;

    assert.equal(c1, 1, "m1 counts only box-one");
    assert.equal(c2, 1, "m2 counts only box-two");
    assert.equal(boat.calls.filter((c) => c.method === "deleteSandbox").length, 2);
    assert.deepEqual(boat.deleted.sort(), [s1.sandboxId, s2.sandboxId].sort());
    assert.ok(log1.logs.some((l) => /^deleted box-one:/.test(l)), log1.logs.join("\n"));
    assert.ok(!log1.logs.some((l) => /^deleted box-two:/.test(l)), log1.logs.join("\n"));
    assert.ok(log2.logs.some((l) => /^deleted box-two:/.test(l)), log2.logs.join("\n"));
  });

  it("stale owner that loses the lock during unlink does not forget, count, or log a deletion", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const s = await oldParked(m1, boat, "stale-unlink");

    let releaseUnlink!: () => void;
    const stallUnlink = new Promise<void>((r) => (releaseUnlink = r));
    let enteredUnlink!: () => void;
    const atUnlink = new Promise<void>((r) => (enteredUnlink = r));
    t3.unlink = async () => {
      enteredUnlink();
      await stallUnlink;
    };

    const log1 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atUnlink;
    // Lock ages past 6h and another owner takes over gc.lock while m1 is stalled in unlink.
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    writeFileSync(join(state.dir, "gc.lock"), JSON.stringify({ pid: process.pid, token: "replacement", at: Date.now() }));
    releaseUnlink();
    const c1 = await p1;

    assert.equal(c1, 0, "stale owner must not count a deletion after losing the lock during unlink");
    assert.equal(records().length, 1, "stale owner must not call forget() after losing the lock during unlink");
    assert.equal(records()[0]!.sandboxId, s.sandboxId);
    assert.ok(!log1.logs.some((l) => /^deleted /.test(l)), log1.logs.join("\n"));
    assert.ok(log1.logs.some((l) => /GC lock was lost while unlinking/.test(l)), log1.logs.join("\n"));
  });

  it("stale owner whose unlink fails after losing the lock does not count or log a deletion", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m1 = manager(boat, {}, t3);
    const s = await oldParked(m1, boat, "stale-unlink-err");

    let releaseUnlink!: () => void;
    const stallUnlink = new Promise<void>((r) => (releaseUnlink = r));
    let enteredUnlink!: () => void;
    const atUnlink = new Promise<void>((r) => (enteredUnlink = r));
    t3.unlink = async () => {
      enteredUnlink();
      await stallUnlink;
      throw new Error("t3 busy");
    };

    const log1 = collect();
    const p1 = m1.gc(log1.log, { force: true });
    await atUnlink;
    mock.timers.tick(GC_LOCK_STALE_MS + MIN);
    writeFileSync(join(state.dir, "gc.lock"), JSON.stringify({ pid: process.pid, token: "replacement", at: Date.now() }));
    releaseUnlink();
    const c1 = await p1;

    assert.equal(c1, 0, "stale owner must not count after losing the lock during a failed unlink");
    assert.equal(records().length, 1);
    assert.equal(records()[0]!.sandboxId, s.sandboxId);
    assert.ok(!log1.logs.some((l) => /^deleted /.test(l)), log1.logs.join("\n"));
    assert.ok(log1.logs.some((l) => /GC lock was lost while unlinking/.test(l)), log1.logs.join("\n"));
  });
});

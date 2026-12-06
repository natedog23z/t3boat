// Idle = stop renewing; boat parks (stops) the sandbox; only the slow single-owner GC (or an explicit
// destroy) deletes. Also: UNKNOWN's shorter ceiling, record migration, and start pacing.
// Boat is the in-process fake; nothing leaves the machine.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type Clock, DEFAULT_START_LIMITS, StartPacer, startLimitsFromEnv, startWait } from "../src/pacing.ts";
import { type ManagedSandbox, PROTECTED_LABEL, SandboxManager } from "../src/sandboxes.ts";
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

/** Ages a parked record past (or within) the GC grace period. */
function parkedFor(m: SandboxManager, s: ManagedSandbox, ms: number) {
  m.update(m.find(s.sandboxId)!, { parkedAt: iso(Date.now() - ms) });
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
    failUnlink = false;
    await m.gc(() => {}, { force: true });
    assert.deepEqual(records(), []);
    // a protected record in "destroying" without force (e.g. written by hand or an older build) is kept
    const q = await ready(m, { phase: "destroying" }, { protected: true });
    await m.gc(() => {}, { force: true });
    assert.equal(m.find(q.sandboxId)!.phase, "destroying");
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
    await m.gc();
    assert.equal(boat.deleted.length, 1);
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

  it("'destroying' stays decided: the GC retries the delete", async () => {
    writeRecord(base("sbx_d", "destroying"));
    const boat = new FakeBoat();
    const m = manager(boat);
    assert.equal(records()[0]!.phase, "destroying");
    assert.equal((records()[0] as any).reapClaim, undefined);
    await m.reap();
    assert.deepEqual(boat.deleted, []); // the tick itself never deletes
    await m.gc();
    assert.deepEqual(boat.deleted, ["sbx_d"]);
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

  it("queues instead of failing, and reports each wait", async () => {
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

  it("long waits (hour/day windows) sleep in chunks and re-check the shared budget", async () => {
    const c = fakeClock();
    const pacer = new StartPacer(new StateStore(state.dir), { perMinute: 100, perHour: 1, perDay: 100 }, c.clock);
    await pacer.acquire("create");
    const msgs: string[] = [];
    const waited = await pacer.acquire("resume", (m) => msgs.push(m));
    assert.equal(waited, HOUR);
    assert.ok(c.sleeps.every((ms) => ms <= MIN));
    assert.equal(msgs.length, 60);
    assert.match(msgs[0]!, /resume waits 3600s for the per-hour start limit/);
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

  it("falls back to per-process pacing when the shared log cannot be written", async () => {
    const c = fakeClock();
    const store = new StateStore(state.dir);
    store.withNamedLock = () => {
      throw new Error("EROFS");
    };
    const pacer = new StartPacer(store, { perMinute: 1, perHour: 100, perDay: 100 }, c.clock);
    assert.equal(await pacer.acquire("create"), 0);
    assert.equal(await pacer.acquire("create"), MIN);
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

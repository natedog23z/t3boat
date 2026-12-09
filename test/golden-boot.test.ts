// Golden boot: bake, snapshot boot, cold fallback, staleness, pruning, timing and resume, all against the
// in-process boat fake (no network). Also the fetch-first checkout on real local git repos.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
  T3_PORT,
  bakeScrubCommand,
  depsInstallCommand,
  healthCommand,
  installScript,
  lockfileCommand,
  parseHeadSha,
  parseLockfile,
  projectSetupCommand,
  startServerCommand,
  stopServerCommand,
  toolCheckCommand,
} from "../src/bootstrap.ts";
import {
  DEFAULT_SNAPSHOT_KEEP,
  DEFAULT_SNAPSHOT_MAX_AGE_DAYS,
  type SnapshotEntry,
  originHash,
  pickSnapshot,
  selectPrunable,
  snapshotName,
  snapshotSettings,
} from "../src/golden.ts";
import { BoatClient } from "../src/boat.ts";
import { formatDoctor, runDoctor } from "../src/doctor.ts";
import { CommitGuardError } from "../src/guards.ts";
import type { Clock } from "../src/pacing.ts";
import {
  BAKE_LABEL,
  BAKE_PARK_SECONDS,
  DEFAULT_BAKE_MAX_MINUTES,
  type ManagedSandbox,
  PROTECTED_LABEL,
  SandboxManager,
  bakeProtectionLapsed,
} from "../src/sandboxes.ts";
import { FakeBoat, FakeT3, LOCK_A, LOCK_B, tempStateDir } from "./helpers/fake-boat.ts";

const REPO = "https://github.com/natedog23z/t3boat.git";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const V = "0.0.0-test";
const DAY = 86_400_000;
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const SECRET = `sk-ant-oat01-${"Hj5Kl6".repeat(10)}`;

let state: ReturnType<typeof tempStateDir>;
beforeEach(() => {
  state = tempStateDir();
});
afterEach(() => state.cleanup());

const noSleep: Clock = { now: () => Date.now(), sleep: async () => {} };

function setup(env: NodeJS.ProcessEnv = {}, t3 = new FakeT3()) {
  const boat = new FakeBoat();
  const m = new SandboxManager(boat, { t3, stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z", ...env }, clock: noSleep });
  return { boat, t3, m };
}

function collect() {
  const logs: string[] = [];
  return { logs, log: (msg: string) => logs.push(msg) };
}

/** Catalogues a snapshot (and makes boat hold it, ready). */
function seed(m: SandboxManager, boat: FakeBoat, e: Partial<SnapshotEntry> & { name: string }): SnapshotEntry {
  const entry: SnapshotEntry = { t3Version: V, repo: null, createdAt: iso(Date.now() - DAY), sourceSandboxId: "sbx_bake", ...e };
  m.catalog.update((d) => {
    d.entries.push(entry);
  });
  boat.saved.set(entry.name, { name: entry.name, status: "ready", snapshotId: `snap_${entry.name}` });
  return entry;
}

const repoEntry = (name: string, extra: Partial<SnapshotEntry> = {}): Partial<SnapshotEntry> & { name: string } => ({
  name,
  repo: "natedog23z/t3boat",
  originHash: originHash(REPO),
  lockfile: "package-lock.json",
  lockfileHash: LOCK_A,
  headSha: OTHER,
  ...extra,
});

function records(): ManagedSandbox[] {
  const d = join(state.dir, "sandboxes");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((n) => n.endsWith(".json"))
    .map((n) => JSON.parse(readFileSync(join(d, n), "utf8")));
}

const starts = () => {
  const f = join(state.dir, "starts.json");
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as number[]).length : 0;
};
const catalogText = () => readFileSync(join(state.dir, "snapshots.json"), "utf8");
const hasCmd = (boat: FakeBoat, id: string, re: RegExp) =>
  boat.calls.some((c) => c.method === "exec" && c.args[0] === id && re.test(String(c.args[1])));

/** Parks `s` on boat (archived) and lets the reaper observe it. */
async function park(m: SandboxManager, boat: FakeBoat, s: ManagedSandbox) {
  boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now() - 1000) };
  await m.reap();
  assert.equal(m.find(s.sandboxId)!.phase, "parked");
}

describe("bake", () => {
  it("base bake: protected sandbox (marker + label), local T3 version, tools verified, scrub, snapshot saved and catalogued", async () => {
    const { boat, m } = setup();
    const { logs, log } = collect();
    const r = await m.bake({}, log);
    const input = boat.created[0]!;
    assert.equal(input.labels?.[PROTECTED_LABEL], "1");
    assert.equal(input.labels?.[BAKE_LABEL], "1");
    assert.equal(input.from, undefined);
    assert.equal(r.sandbox.protected, true);
    assert.equal(r.sandbox.bake, true);
    assert.equal(r.sandbox.phase, "destroying", "publishing the snapshot records the bake sandbox's retirement");
    assert.equal(r.sandbox.forceDestroy, true);
    assert.equal(input.ttlSeconds, DEFAULT_BAKE_MAX_MINUTES * 60, "the bake sandbox stops by itself at the bound");
    assert.ok(boat.commands.some((c) => c.includes("install.sh") && c.includes(`'${V}'`)), "installs the local T3 version");
    assert.ok(boat.commands.some((c) => c.includes("T3BOAT_TOOLS=ok") && c.includes(`'${V}'`)), "verifies t3, claude and codex");
    assert.ok(boat.commands.some((c) => c === bakeScrubCommand), "scrubs per-machine T3 state");
    assert.ok(!boat.calls.some((c) => c.method === "execDetached"), "no t3 serve on a bake");
    assert.equal(boat.saves.length, 1);
    assert.equal(boat.saves[0]!.sandboxId, r.sandbox.sandboxId);
    assert.match(r.snapshot.name, /^t3b-[0-9a-f]{12}-\d{14}-[0-9a-f]{12}$/);
    assert.equal(r.snapshot.t3Version, V);
    assert.equal(r.snapshot.repo, null);
    assert.equal(r.snapshot.lockfileHash, undefined);
    assert.ok(Number.isFinite(Date.parse(r.snapshot.createdAt)));
    assert.deepEqual(m.snapshotList().map((e) => e.name), [r.snapshot.name]);
    // the bake sandbox is deleted only after its snapshot is ready, and that never deletes the snapshot
    assert.equal(r.bakeSandboxDeleted, true);
    assert.deepEqual(boat.deleted, [r.sandbox.sandboxId]);
    const saveAt = boat.calls.findIndex((c) => c.method === "saveSnapshot");
    const deleteAt = boat.calls.findIndex((c) => c.method === "deleteSandbox");
    assert.ok(saveAt >= 0 && saveAt < deleteAt, "deleted after the save");
    assert.ok(boat.saved.has(r.snapshot.name), "the saved snapshot stays");
    assert.deepEqual(boat.deletedSnapshots, []);
    assert.deepEqual(records(), [], "no record left behind");
    assert.equal(r.sandbox.boot?.path, "bake");
    assert.equal(r.sandbox.boot?.snapshot, r.snapshot.name);
    assert.ok(typeof r.sandbox.boot?.timing?.phases.install === "number");
    assert.ok(typeof r.sandbox.boot?.timing?.phases.snapshotSave === "number");
    assert.ok(logs.some((l) => l.includes(`snapshot ${r.snapshot.name} is ready`)));
  });

  it("repo bake: guarded clone at the pinned commit, deps from the lockfile, keyed by repo + lockfile hash", async () => {
    const { boat, m } = setup();
    const r = await m.bake({ repo: REPO, expectedSha: SHA.toUpperCase() });
    const id = r.sandbox.sandboxId;
    assert.ok(hasCmd(boat, id, /checkout --quiet --detach 'abcdef0123456789abcdef0123456789abcdef01'/));
    assert.ok(hasCmd(boat, id, /npm ci/), "installs dependencies");
    assert.equal(r.snapshot.repo, "natedog23z/t3boat");
    assert.equal(r.snapshot.originHash, originHash(REPO));
    assert.equal(r.snapshot.lockfile, "package-lock.json");
    assert.equal(r.snapshot.lockfileHash, LOCK_A);
    assert.equal(r.snapshot.headSha, SHA);
    assert.equal(r.sandbox.headSha, SHA);
    assert.ok(!catalogText().includes(REPO), "the catalogue never holds the raw repo URL");
  });

  it("repo bake through a commit-guard failure deletes the bake sandbox (even with T3BOAT_KEEP_FAILED=1)", async () => {
    const boat = new FakeBoat({ headSha: OTHER });
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z", T3BOAT_KEEP_FAILED: "1" }, clock: noSleep });
    await assert.rejects(m.bake({ repo: REPO, expectedSha: SHA }), CommitGuardError);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(boat.saves.length, 0);
    assert.deepEqual(records(), []);
  });

  it("a failed bake deletes its sandbox first and never touches an existing good snapshot", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z" }, clock: noSleep });
    const good = seed(m, boat, { name: "t3b-good" });
    await assert.rejects(m.bake({}), /install failed/);
    // the boat DELETE is the first call after the failure
    const failAt = boat.calls.findIndex((c) => c.method === "exec" && String(c.args[1]).includes("install.sh"));
    assert.equal(boat.calls[failAt + 1]?.method, "deleteSandbox");
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.deepEqual(m.snapshotList().map((e) => e.name), [good.name]);
    assert.ok(boat.saved.has(good.name));
    assert.deepEqual(boat.deletedSnapshots, []);
  });

  it("a failed snapshot save deletes the bake sandbox; the failed name is cleaned up on the next prune only", async () => {
    const { boat, m } = setup();
    const good = seed(m, boat, { name: "t3b-good" });
    boat.saveStatuses = ["saving", "failed"];
    await assert.rejects(m.bake({}), /could not save snapshot/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.deepEqual(m.snapshotList().map((e) => e.name), [good.name]);
    assert.deepEqual(boat.deletedSnapshots, [], "nothing pruned after a failed bake");
    const failed = boat.saves[0]!.name;
    await m.bake({});
    // (deepEqual above narrowed the array's type to never[])
    const deletedNames = boat.deletedSnapshots as readonly string[];
    assert.ok(deletedNames.includes(failed), "the failed save is deleted after the next successful bake");
    assert.ok(!deletedNames.includes(good.name));
  });

  it("a failed bake whose delete also failed is a forced, explicit delete the GC can finish", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    boat.deleteSandbox = async (id: string) => {
      boat.calls.push({ method: "deleteSandbox", args: [id] });
      throw new Error("boat 503");
    };
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z" }, clock: noSleep });
    await assert.rejects(m.bake({}), /also: deleting sandbox/);
    const [rec] = records();
    assert.equal(rec!.phase, "destroying");
    assert.equal(rec!.destroyOrigin, "explicit");
    assert.equal(rec!.forceDestroy, true);
  });

  it("QA: repeated successful bakes leave no parked, protected bake VMs behind", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await m.bake({}));
    assert.deepEqual(boat.deleted, results.map((r) => r.sandbox.sandboxId), "every bake VM deleted");
    assert.ok(results.every((r) => r.bakeSandboxDeleted));
    assert.deepEqual(records(), [], "no bake records accumulate");
    const last = results.at(-1)!.snapshot.name;
    assert.deepEqual(m.snapshotList().map((e) => e.name), [last]);
    assert.deepEqual([...boat.saved.keys()], [last], "exactly the kept snapshot survives on boat");
    // nothing protected is left for the GC to skip forever
    assert.equal(await m.gc(() => {}, { force: true }), 0);
  });

  it("QA: a bake VM whose delete fails loses its protection, parks soon, is never renewed, and the GC finishes it", async () => {
    const { boat, m } = setup();
    const del = boat.deleteSandbox.bind(boat);
    let fail = true;
    boat.deleteSandbox = async (id: string) => {
      if (fail) {
        fail = false;
        boat.calls.push({ method: "deleteSandbox", args: [id] });
        throw new Error("boat 503");
      }
      return del(id);
    };
    const r = await m.bake({});
    const id = r.sandbox.sandboxId;
    assert.equal(r.bakeSandboxDeleted, false);
    assert.ok(boat.saved.has(r.snapshot.name), "the snapshot is kept and catalogued");
    assert.deepEqual(m.snapshotList().map((e) => e.name), [r.snapshot.name]);
    assert.equal(boat.labelSets.length, 1);
    assert.equal(boat.labelSets[0]!.labels[PROTECTED_LABEL], undefined, "protected label dropped");
    assert.equal(boat.labelSets[0]!.labels[BAKE_LABEL], "1");
    assert.deepEqual(boat.updates.at(-1), { id, input: { ttlSeconds: BAKE_PARK_SECONDS } }, "parks soon");
    const rec = records().find((x) => x.sandboxId === id)!;
    assert.equal(rec.protected, undefined);
    assert.equal(rec.phase, "destroying");
    assert.equal(rec.destroyOrigin, "explicit");
    assert.equal(rec.forceDestroy, true);
    // once boat reports it parked, the GC finishes the decided (forced, explicit) delete; the snapshot stays
    boat.info[id] = { ...boat.info[id], state: "archived", stoppedAt: iso(Date.now() - 1000) };
    await m.gc(() => {}, { force: true }); // the first pass pins the park it sees
    await m.gc(() => {}, { force: true });
    assert.ok((boat.deleted as readonly string[]).includes(id), "the GC deleted the bake VM");
    assert.equal(m.find(id), undefined);
    assert.ok(boat.saved.has(r.snapshot.name));
  });

  it("QA round 2: a DELETE + label PATCH outage, then live, then archived: the GC still deletes the bake VM", async () => {
    const { boat, m } = setup();
    const del = boat.deleteSandbox.bind(boat);
    let outage = true;
    boat.deleteSandbox = async (id: string) => {
      if (outage) {
        boat.calls.push({ method: "deleteSandbox", args: [id] });
        throw new Error("boat 503");
      }
      return del(id);
    };
    boat.setLabelsError = new Error("boat 503");
    const r = await m.bake({});
    const id = r.sandbox.sandboxId;
    assert.equal(r.bakeSandboxDeleted, false);
    assert.equal(m.find(id)!.protected, true, "the outage kept both protection markers");
    // the API recovers; the reaper sees the VM still live: never renewed or scanned, and the cleanup intent stays
    outage = false;
    boat.setLabelsError = undefined;
    const updatesBefore = boat.updates.length;
    const execsBefore = boat.commands.length;
    boat.info[id] = { ...boat.info[id], state: "ready", archiveAfter: iso(Date.now() + 2 * MIN) };
    await m.reap();
    await m.gc(() => {}, { force: true });
    assert.equal(boat.updates.length, updatesBefore, "not renewed");
    assert.equal(boat.commands.length, execsBefore, "no thread scan");
    const live = m.find(id)!;
    assert.equal(live.phase, "destroying");
    assert.equal(live.forceDestroy, true, "a live observation does not clear the bake cleanup");
    // it archives at its TTL; the GC finishes the delete despite the protected marker and label
    boat.info[id] = { ...boat.info[id], state: "archived", stoppedAt: iso(Date.now() - 1000) };
    await m.reap();
    await m.gc(() => {}, { force: true });
    await m.gc(() => {}, { force: true });
    assert.ok((boat.deleted as readonly string[]).includes(id), "the GC deleted the bake VM");
    assert.equal(m.find(id), undefined);
    assert.ok(boat.saved.has(r.snapshot.name), "the snapshot stays");
  });

  it("QA round 2: the same outage after a failed install with T3BOAT_KEEP_FAILED=1 still ends in a GC delete", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    const del = boat.deleteSandbox.bind(boat);
    let outage = true;
    boat.deleteSandbox = async (id: string) => {
      if (outage) {
        boat.calls.push({ method: "deleteSandbox", args: [id] });
        throw new Error("boat 503");
      }
      return del(id);
    };
    boat.setLabelsError = new Error("boat 503");
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z", T3BOAT_KEEP_FAILED: "1" }, clock: noSleep });
    await assert.rejects(m.bake({}), /install failed/);
    outage = false;
    boat.setLabelsError = undefined;
    boat.info.sbx_1 = { ...boat.info.sbx_1, state: "ready" };
    await m.reap();
    assert.equal(m.find("sbx_1")!.phase, "destroying", "the cleanup intent survives the live observation");
    boat.info.sbx_1 = { ...boat.info.sbx_1, state: "archived", stoppedAt: iso(Date.now() - 1000) };
    await m.reap();
    await m.gc(() => {}, { force: true });
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("QA round 2: a crash after the snapshot is catalogued, before the bake VM's DELETE: a fresh manager's GC deletes it", async () => {
    const { boat, m } = setup();
    // the process dies after "snapshot … is ready": the first DELETE never comes back
    boat.deleteSandbox = () => new Promise<void>(() => {});
    const { logs, log } = collect();
    void m.bake({}, log);
    for (let i = 0; i < 200 && !logs.some((l) => l.includes("is ready")); i++) await new Promise((r) => setImmediate(r));
    const id = "sbx_1";
    const name = m.snapshotList()[0]!.name;
    // worst case: even the retirement intent is missing (as written before this fix); only the catalogue knows
    const rec = records().find((x) => x.sandboxId === id)!;
    assert.equal(rec.protected, true);
    const crashed = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V } });
    crashed.update(crashed.find(id)!, { phase: "ready", destroyOrigin: undefined, forceDestroy: undefined });
    // a fresh manager on the same state; boat reports the VM archived, the park ages past the grace
    const boat2 = new FakeBoat();
    boat2.info[id] = { ...boat.info[id], state: "archived", stoppedAt: iso(Date.now() - 1000) };
    // (a short grace keeps the bake well within T3BOAT_BAKE_MAX_MINUTES: only the catalogue ends its protection)
    const fresh = new SandboxManager(boat2, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V, T3BOAT_PARKED_GC_HOURS: "0.001" },
      clock: noSleep,
    });
    await fresh.reap();
    assert.equal(fresh.find(id)!.phase, "parked");
    const stoppedAt = iso(Date.now() - 60_000);
    boat2.info[id] = { ...boat2.info[id], stoppedAt };
    fresh.update(fresh.find(id)!, { parkedAt: stoppedAt, parkStoppedAt: Date.parse(stoppedAt), createdAt: iso(Date.now() - 2 * MIN) });
    assert.equal(fresh.find(id)!.protected, true, "still marked protected");
    await fresh.gc(() => {}, { force: true });
    assert.deepEqual(boat2.deleted, [id], "its catalogued snapshot ended the protection");
    assert.deepEqual(fresh.snapshotList().map((e) => e.name), [name]);
  });

  it("a bake still in progress within T3BOAT_BAKE_MAX_MINUTES is protected from the GC; past the bound it is not", async () => {
    const { boat, m } = setup();
    // a bake sandbox (no snapshot catalogued yet) that boat reports archived, parked well past the grace
    boat.deleteSandbox = () => new Promise<void>(() => {});
    boat.exec = (() => new Promise(() => {})) as any; // the bake hangs in its install
    void m.bake({});
    for (let i = 0; i < 200 && !m.find("sbx_1"); i++) await new Promise((r) => setImmediate(r));
    const id = "sbx_1";
    const rec = m.find(id)!;
    assert.equal(rec.bake, true);
    // parked past a (short) grace, created 10 min ago: within the bound
    const stoppedAt = iso(Date.now() - 60_000);
    boat.info[id] = { ...boat.info[id], state: "archived", stoppedAt };
    const gcBoat = new FakeBoat();
    gcBoat.info[id] = { ...boat.info[id] };
    const gcm = new SandboxManager(gcBoat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V, T3BOAT_PARKED_GC_HOURS: "0.001" },
      clock: noSleep,
    });
    gcm.update(gcm.find(id)!, {
      phase: "parked",
      parkedAt: stoppedAt,
      parkStoppedAt: Date.parse(stoppedAt),
      lastBoatState: "archived",
      createdAt: iso(Date.now() - 10 * MIN),
    });
    const { logs, log } = collect();
    assert.equal(await gcm.gc(log, { force: true }), 0);
    assert.deepEqual(gcBoat.deleted, []);
    assert.ok(logs.some((l) => l.includes("it is protected")), logs.join("\n"));
    // created longer ago than the bound: its protection has run out
    gcm.update(gcm.find(id)!, { createdAt: iso(Date.now() - (DEFAULT_BAKE_MAX_MINUTES + 1) * MIN) });
    assert.equal(await gcm.gc(log, { force: true }), 1);
    assert.deepEqual(gcBoat.deleted, [id]);
  });

  it("bakeProtectionLapsed: bounded by creation time and the catalogue; never affects a non-bake sandbox", () => {
    const now = Date.now();
    const max = 60 * MIN;
    const view = (labels: Record<string, string>, createdAt?: string) =>
      ({ kind: "ok", id: "x", state: "archived", labels, info: { id: "x", state: "archived", labels, ...(createdAt ? { createdAt } : {}) } }) as any;
    const young = iso(now - 5 * MIN);
    const old = iso(now - 61 * MIN);
    assert.equal(bakeProtectionLapsed({ bake: true, createdAt: young }, view({}), now, max, false), false);
    assert.equal(bakeProtectionLapsed({ bake: true, createdAt: young }, view({}), now, max, true), true, "catalogued");
    assert.equal(bakeProtectionLapsed({ bake: true, createdAt: old }, view({}), now, max, false), true, "past the bound");
    assert.equal(bakeProtectionLapsed({ createdAt: young }, view({ [BAKE_LABEL]: "1" }, old), now, max, false), true, "boat's earlier createdAt");
    assert.equal(bakeProtectionLapsed({ bake: true, createdAt: "garbage" }, view({}), now, max, false), true, "unknown age: never forever");
    assert.equal(bakeProtectionLapsed({ createdAt: old }, view({ [PROTECTED_LABEL]: "1" }), now, max, true), false, "not a bake");
  });

  it("a manually protected (non-bake) sandbox parked for weeks is still never deleted by the GC", async () => {
    const { boat, m } = setup();
    const s = await m.create({ name: "p", protected: true });
    seed(m, boat, { name: "t3b-x", sourceSandboxId: s.sandboxId });
    await park(m, boat, s);
    const stoppedAt = iso(Date.now() - 30 * DAY);
    boat.info[s.sandboxId] = { ...boat.info[s.sandboxId], stoppedAt };
    m.update(m.find(s.sandboxId)!, { parkedAt: stoppedAt, parkStoppedAt: Date.parse(stoppedAt), createdAt: iso(Date.now() - 31 * DAY) });
    assert.equal(await m.gc(() => {}, { force: true }), 0);
    assert.deepEqual(boat.deleted, []);
  });

  it("QA round 2: a failed save under a colliding name never queues the existing good snapshot", async () => {
    const boat = new FakeBoat();
    const names = ["t3b-dup", "t3b-dup", "t3b-dup2", "t3b-third"];
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V, T3BOAT_SNAPSHOT_KEEP: "10" },
      clock: noSleep,
      snapshotNamer: () => names.shift() ?? `t3b-${Math.random().toString(16).slice(2, 10)}`,
    });
    const first = await m.bake({});
    assert.equal(first.snapshot.name, "t3b-dup");
    const save = boat.saveSnapshot.bind(boat);
    boat.saveSnapshot = async (id: string, name: string) => {
      boat.calls.push({ method: "saveSnapshot", args: [id, name] });
      throw Object.assign(new Error("boat 503"), { status: 503 });
    };
    await assert.rejects(m.bake({}), /503/);
    assert.ok(!boat.calls.some((c) => c.method === "saveSnapshot" && c.args[1] === "t3b-dup" && c.args[0] !== first.sandbox.sandboxId), "the catalogued name is never reused");
    const cat = JSON.parse(catalogText());
    assert.ok(!cat.pendingDeletes.includes("t3b-dup"), "the good snapshot is not queued");
    boat.saveSnapshot = save;
    await m.bake({});
    assert.ok(!(boat.deletedSnapshots as readonly string[]).includes("t3b-dup"), "never deleted on boat");
    assert.ok(boat.saved.has("t3b-dup"));
    assert.ok(m.snapshotList().some((e) => e.name === "t3b-dup"));
  });

  it("pruning never deletes below the retention limit, even a name already pending", async () => {
    const { boat, m } = setup();
    const good = seed(m, boat, { name: "t3b-good" });
    m.catalog.update((d) => {
      d.pendingDeletes.push(good.name);
    });
    await m.bake({});
    assert.ok(!(boat.deletedSnapshots as readonly string[]).includes(good.name));
    assert.ok(boat.saved.has(good.name));
    assert.deepEqual(JSON.parse(catalogText()).pendingDeletes, [], "the wrong intent is dropped");
  });

  it("QA: a bake without codex (or claude, or the expected t3) fails and saves nothing", async () => {
    const { boat, m } = setup();
    boat.toolsExitCode = 1;
    await assert.rejects(m.bake({}), /a required tool is missing after the install[\s\S]*codex/);
    assert.equal(boat.saves.length, 0);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.deepEqual(m.snapshotList(), []);
    assert.deepEqual(records(), []);
  });

  it("QA: a failed bake kept with T3BOAT_KEEP_FAILED=1 loses its protection, so park + GC reclaim it", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V, T3BOAT_KEEP_FAILED: "1" },
      clock: noSleep,
    });
    await assert.rejects(m.bake({}), /install failed/);
    assert.deepEqual(boat.deleted, [], "kept for debugging");
    assert.equal(boat.labelSets.length, 1);
    assert.equal(boat.labelSets[0]!.labels[PROTECTED_LABEL], undefined, "protected label dropped on boat");
    const [rec] = records();
    assert.equal(rec!.phase, "failed");
    assert.equal(rec!.protected, undefined, "protected marker dropped in the record");
    // it parks at its TTL; after the grace the normal (automatic) GC deletes it
    boat.info.sbx_1 = { state: "archived", stoppedAt: iso(Date.now() - 1000), labels: boat.labelSets[0]!.labels };
    await m.reap();
    const parked = m.find("sbx_1")!;
    assert.equal(parked.phase, "parked");
    const stoppedAt = iso(Date.now() - 30 * DAY);
    boat.info.sbx_1 = { ...boat.info.sbx_1, stoppedAt };
    m.update(parked, { parkedAt: stoppedAt, parkStoppedAt: Date.parse(stoppedAt), createdAt: iso(Date.now() - 31 * DAY) });
    await m.gc(() => {}, { force: true });
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("QA: a failed bake whose protection cannot be dropped is deleted even with T3BOAT_KEEP_FAILED=1", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    boat.setLabelsError = new Error("boat 503");
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V, T3BOAT_KEEP_FAILED: "1" },
      clock: noSleep,
    });
    await assert.rejects(m.bake({}), /install failed/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.deepEqual(records(), []);
  });

  it("bake and resume count against start pacing", async () => {
    const { boat, m } = setup();
    await m.bake({});
    assert.equal(starts(), 1);
    const s = await m.create({ name: "a" });
    assert.equal(starts(), 2);
    await park(m, boat, s);
    await m.resume(s.sandboxId);
    assert.equal(starts(), 3);
  });
});

describe("create from a snapshot", () => {
  it("picks the newest base snapshot with the local T3 version and skips the install", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 3 * DAY) });
    seed(m, boat, { name: "t3b-new", createdAt: iso(Date.now() - DAY) });
    seed(m, boat, { name: "t3b-other-version", createdAt: iso(Date.now() - 1000), t3Version: "9.9.9" });
    const { logs, log } = collect();
    const s = await m.create({ name: "a" }, log);
    assert.equal(boat.created[0]!.from, "t3b-new");
    assert.equal(s.boot?.path, "snapshot");
    assert.equal(s.boot?.snapshot, "t3b-new");
    assert.equal(s.boot?.snapshotId, "snap_t3b-new");
    assert.ok(!boat.commands.some((c) => c.includes("install.sh")), "no install on a snapshot boot");
    assert.ok(boat.calls.some((c) => c.method === "execDetached"), "t3 serve started");
    assert.equal(s.phase, "ready");
    assert.equal(s.environmentId, "env_1");
    assert.ok(logs.some((l) => l.includes("booting from snapshot t3b-new")));
    // the lease is released once the create is done
    assert.deepEqual(JSON.parse(catalogText()).leases, []);
  });

  it("prefers a snapshot baked for the repo at the same origin; checks out the exact commit through the commit guard", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-base", createdAt: iso(Date.now() - 1000) });
    seed(m, boat, repoEntry("t3b-repo"));
    seed(m, boat, repoEntry("t3b-other-origin", { originHash: originHash("git@github.com:natedog23z/t3boat.git"), createdAt: iso(Date.now() - 500) }));
    const s = await m.create({ name: "a", repo: REPO, ref: "main", expectedSha: SHA });
    assert.equal(boat.created[0]!.from, "t3b-repo");
    const clone = boat.commands.find((c) => c.includes(" clone --quiet "))!;
    assert.match(clone, /fetch --quiet --prune --tags origin/, "a restored checkout is fetched first");
    assert.match(clone, /checkout --quiet --detach 'abcdef0123456789abcdef0123456789abcdef01'/);
    assert.equal(s.headSha, SHA);
    assert.equal(s.expectedSha, SHA);
  });

  it("a HEAD other than expectedSha after a snapshot checkout fails the commit guard and deletes the VM", async () => {
    const boat = new FakeBoat({ headSha: OTHER });
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z", T3BOAT_KEEP_FAILED: "1" }, clock: noSleep });
    seed(m, boat, repoEntry("t3b-repo"));
    await assert.rejects(m.create({ name: "a", repo: REPO, expectedSha: SHA }), CommitGuardError);
    assert.equal(boat.created[0]!.from, "t3b-repo");
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.deepEqual(records(), []);
    assert.deepEqual(JSON.parse(catalogText()).leases, [], "lease released after a failed create");
  });

  it("lockfile unchanged since the bake: no dependency refresh", async () => {
    const { boat, m } = setup();
    seed(m, boat, repoEntry("t3b-repo"));
    const s = await m.create({ name: "a", repo: REPO, expectedSha: SHA });
    assert.ok(!boat.commands.some((c) => c.includes("npm ci")));
    assert.equal(s.boot?.depsRefreshed, false);
    assert.equal(s.boot?.lockfileHash, LOCK_A);
  });

  it("lockfile changed since the bake: dependencies are refreshed", async () => {
    const { boat, m } = setup();
    seed(m, boat, repoEntry("t3b-repo"));
    boat.lock = { lockfile: "package-lock.json", hash: LOCK_B };
    const s = await m.create({ name: "a", repo: REPO, expectedSha: SHA });
    assert.ok(boat.commands.some((c) => c.includes("npm ci")));
    assert.equal(s.boot?.depsRefreshed, true);
    assert.equal(s.boot?.lockfileHash, LOCK_B);
  });

  it("QA: a failed dependency refresh fails the create (the installer may have erased the baked deps), redacted", async () => {
    const { boat, m } = setup();
    seed(m, boat, repoEntry("t3b-repo"));
    boat.lock = { lockfile: "package-lock.json", hash: LOCK_B };
    boat.depsExitCode = 1;
    boat.depsStdout = `npm ERR! token ${SECRET}\n`;
    await assert.rejects(
      m.create({ name: "a", repo: REPO, expectedSha: SHA }),
      (e: Error) => !e.message.includes(SECRET) && /refreshing dependencies from package-lock\.json failed[\s\S]*not used/.test(e.message),
    );
    assert.deepEqual(boat.deleted, ["sbx_1"], "the sandbox with possibly erased deps is deleted");
    assert.deepEqual(records(), []);
    assert.ok(boat.saved.has("t3b-repo"), "the snapshot itself is untouched");
  });

  it("a base snapshot for a repo create clones fresh and installs no dependencies (as cold)", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-base" });
    const s = await m.create({ name: "a", repo: REPO, expectedSha: SHA });
    assert.equal(boat.created[0]!.from, "t3b-base");
    assert.ok(!boat.commands.some((c) => c.includes("npm ci")));
    assert.equal(s.headSha, SHA);
  });

  it("records boot timing per phase in the record and the result", async () => {
    const { boat, m } = setup();
    seed(m, boat, repoEntry("t3b-repo"));
    boat.lock = { lockfile: "package-lock.json", hash: LOCK_B };
    const s = await m.create({ name: "a", repo: REPO, expectedSha: SHA });
    const t = s.boot!.timing!;
    for (const p of ["pacing", "snapshotRestore", "t3Serve", "checkout", "deps", "link"]) {
      assert.equal(typeof t.phases[p], "number", `phase ${p}`);
      assert.ok(t.phases[p]! >= 0);
    }
    assert.equal(t.phases.install, undefined);
    assert.ok(typeof t.totalMs === "number" && t.totalMs >= 0);
    assert.ok(Number.isFinite(Date.parse(t.startedAt)));
    assert.deepEqual(records()[0]!.boot?.timing, t);
  });

  it("cold timing has coldCreate and install", async () => {
    const { m } = setup();
    const s = await m.create({ name: "a" });
    assert.equal(s.boot?.path, "cold");
    for (const p of ["pacing", "coldCreate", "install", "t3Serve", "link"]) assert.equal(typeof s.boot!.timing!.phases[p], "number", p);
  });
});

describe("cold fallback", () => {
  it("no snapshot: cold, and says why", async () => {
    const { boat, m } = setup();
    const { logs, log } = collect();
    const s = await m.create({ name: "a" }, log);
    assert.equal(boat.created[0]!.from, undefined);
    assert.ok(boat.commands.some((c) => c.includes("install.sh")));
    assert.equal(s.boot?.path, "cold");
    assert.equal(s.boot?.reason, "no base snapshot");
    assert.ok(logs.includes("cold boot: no base snapshot"));
  });

  it("T3 version mismatch: cold, naming both versions", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-v9", t3Version: "9.9.9" });
    const s = await m.create({ name: "a" });
    assert.equal(boat.created[0]!.from, undefined);
    assert.match(s.boot!.reason!, /T3 version mismatch.*9\.9\.9.*0\.0\.0-test/);
    assert.ok(boat.commands.some((c) => c.includes("install.sh")));
  });

  it("snapshot: false always boots cold", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-new" });
    const s = await m.create({ name: "a", snapshot: false });
    assert.equal(boat.created[0]!.from, undefined);
    assert.match(s.boot!.reason!, /snapshots are off/);
  });

  it("a catalogued snapshot boat no longer has: cold, and it leaves the catalogue", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-new" });
    boat.saved.delete("t3b-new");
    const s = await m.create({ name: "a" });
    assert.equal(boat.created[0]!.from, undefined);
    assert.match(s.boot!.reason!, /no longer exists on boat/);
    assert.deepEqual(m.snapshotList(), []);
  });

  it("a snapshot that vanishes between the check and the create: cold, without a VM lost", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-new" });
    const create = boat.createSandbox.bind(boat);
    boat.createSandbox = async (input) => {
      if (input.from) boat.saved.delete(input.from);
      return create(input);
    };
    const s = await m.create({ name: "a" });
    assert.equal(boat.created.length, 2);
    assert.equal(boat.created[1]!.from, undefined);
    assert.equal(s.boot?.path, "cold");
    assert.match(s.boot!.reason!, /vanished before the create/);
    assert.deepEqual(boat.deleted, []);
  });

  it("an unreadable catalogue: cold", async () => {
    const { boat, m } = setup();
    writeFileSync(join(state.dir, "snapshots.json"), "{not json");
    const s = await m.create({ name: "a" });
    assert.equal(boat.created[0]!.from, undefined);
    assert.match(s.boot!.reason!, /catalogue is unreadable/);
  });
});

describe("staleness", () => {
  it("default (warn): a snapshot over the max age boots cold with a warning", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - (DEFAULT_SNAPSHOT_MAX_AGE_DAYS + 1) * DAY) });
    const { logs, log } = collect();
    const s = await m.create({ name: "a" }, log);
    assert.equal(boat.created[0]!.from, undefined);
    assert.equal(s.boot?.path, "cold");
    assert.match(s.boot!.reason!, /stale snapshot/);
    assert.ok(s.boot!.warnings!.some((w) => w.startsWith("WARNING: snapshot t3b-old is 8.0 days old")));
    assert.ok(logs.some((l) => l.startsWith("WARNING: snapshot t3b-old")));
    assert.equal(boat.saves.length, 0, "no rebake in warn mode");
  });

  it("T3BOAT_SNAPSHOT_MAX_AGE_DAYS raises the limit", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_MAX_AGE_DAYS: "30" });
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 10 * DAY) });
    await m.create({ name: "a" });
    assert.equal(boat.created[0]!.from, "t3b-old");
  });

  it("T3BOAT_SNAPSHOT_STALE=rebake: rebakes first, then boots from the fresh snapshot", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_STALE: "rebake" });
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 10 * DAY) });
    const s = await m.create({ name: "a" });
    assert.equal(boat.saves.length, 1);
    const fresh = boat.saves[0]!.name;
    assert.equal(boat.created[0]!.labels?.[BAKE_LABEL], "1", "first start is the bake");
    assert.equal(boat.created[1]!.from, fresh);
    assert.equal(s.boot?.path, "snapshot");
    assert.equal(s.boot?.rebaked, true);
  });

  it("rebake failure falls back cold with a warning", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_STALE: "rebake" });
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 10 * DAY) });
    boat.saveStatuses = ["failed"];
    const s = await m.create({ name: "a" });
    assert.equal(s.boot?.path, "cold");
    assert.ok(s.boot!.warnings!.some((w) => w.includes("rebaking the stale snapshot failed")));
    assert.ok(boat.commands.some((c) => c.includes("install.sh")));
  });

  it("settings: defaults, valid values, invalid values fall back with a warning naming only the variable", () => {
    assert.deepEqual(snapshotSettings({}), { maxAgeDays: 7, staleMode: "warn", keep: 2 });
    assert.deepEqual(
      snapshotSettings({ T3BOAT_SNAPSHOT_MAX_AGE_DAYS: "1.5", T3BOAT_SNAPSHOT_STALE: "REBAKE", T3BOAT_SNAPSHOT_KEEP: "5" }),
      { maxAgeDays: 1.5, staleMode: "rebake", keep: 5 },
    );
    const warns: string[] = [];
    const bad = snapshotSettings({ T3BOAT_SNAPSHOT_MAX_AGE_DAYS: "-1", T3BOAT_SNAPSHOT_STALE: SECRET, T3BOAT_SNAPSHOT_KEEP: "0" }, (w) => warns.push(w));
    assert.deepEqual(bad, { maxAgeDays: 7, staleMode: "warn", keep: DEFAULT_SNAPSHOT_KEEP });
    assert.equal(warns.length, 3);
    assert.ok(!warns.join("\n").includes(SECRET));
  });
});

describe("doctor", () => {
  it("reports the snapshot settings as values", async () => {
    const r = await runDoctor({
      boat: { ping: async () => {}, getAiProxy: async () => ({ enabled: true }) } as any,
      t3: new FakeT3(),
      env: { T3BOAT_SNAPSHOT_MAX_AGE_DAYS: "3", T3BOAT_SNAPSHOT_STALE: "rebake", T3BOAT_SNAPSHOT_KEEP: "4" },
    });
    assert.deepEqual(r.settings.snapshots, { maxAgeDays: 3, staleMode: "rebake", keep: 4 });
    assert.match(formatDoctor(r), /snapshots stale after 3 days \(rebake\), 4 kept per key/);
  });
});

describe("pruning", () => {
  it("keeps T3BOAT_SNAPSHOT_KEEP (default 2) per key after a successful bake", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-1", createdAt: iso(Date.now() - 4 * DAY) });
    seed(m, boat, { name: "t3b-2", createdAt: iso(Date.now() - 3 * DAY) });
    seed(m, boat, { name: "t3b-3", createdAt: iso(Date.now() - 2 * DAY) });
    seed(m, boat, repoEntry("t3b-repo-old", { createdAt: iso(Date.now() - 9 * DAY) }));
    const r = await m.bake({});
    assert.deepEqual(r.pruned.sort(), ["t3b-1", "t3b-2"]);
    assert.deepEqual(boat.deletedSnapshots.sort(), ["t3b-1", "t3b-2"]);
    assert.deepEqual(m.snapshotList().map((e) => e.name).sort(), [r.snapshot.name, "t3b-3", "t3b-repo-old"].sort(), "other keys untouched");
  });

  it("T3BOAT_SNAPSHOT_KEEP=1 keeps only the new one", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    seed(m, boat, { name: "t3b-1" });
    const r = await m.bake({});
    assert.deepEqual(r.pruned, ["t3b-1"]);
  });

  it("never prunes a snapshot a running create has leased", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-1", createdAt: iso(Date.now() - 4 * DAY) });
    seed(m, boat, { name: "t3b-2", createdAt: iso(Date.now() - 3 * DAY) });
    seed(m, boat, { name: "t3b-3", createdAt: iso(Date.now() - 2 * DAY) });
    assert.ok(m.catalog.lease("t3b-1"));
    const r = await m.bake({});
    assert.deepEqual(r.pruned, ["t3b-2"]);
    assert.ok(m.snapshotList().some((e) => e.name === "t3b-1"));
  });

  it("never prunes a snapshot a record mid-setup booted from", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-1", createdAt: iso(Date.now() - 4 * DAY) });
    seed(m, boat, { name: "t3b-2", createdAt: iso(Date.now() - 3 * DAY) });
    seed(m, boat, { name: "t3b-3", createdAt: iso(Date.now() - 2 * DAY) });
    const s = await m.create({ name: "a", snapshot: false });
    m.update(s, { phase: "starting", boot: { path: "snapshot", snapshot: "t3b-1" } });
    const r = await m.bake({});
    assert.deepEqual(r.pruned, ["t3b-2"]);
  });

  it("prunes nothing when it can't tell what is in use (an unreadable record or lease)", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-1", createdAt: iso(Date.now() - 4 * DAY) });
    seed(m, boat, { name: "t3b-2", createdAt: iso(Date.now() - 3 * DAY) });
    mkdirSync(join(state.dir, "sandboxes"), { recursive: true });
    writeFileSync(join(state.dir, "sandboxes", "sbx_x.json"), "{broken");
    const r = await m.bake({});
    assert.deepEqual(r.pruned, []);
    assert.deepEqual(boat.deletedSnapshots, []);
    rmSync(join(state.dir, "sandboxes", "sbx_x.json"));
    // a malformed lease counts as in use
    m.catalog.update((d) => {
      d.leases.push({ name: "t3b-1" } as any);
    });
    const r2 = await m.bake({});
    assert.ok(!r2.pruned.includes("t3b-1"));
  });

  it("a dead process's lease does not block pruning", async () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-1", createdAt: iso(Date.now() - 4 * DAY) });
    seed(m, boat, { name: "t3b-2", createdAt: iso(Date.now() - 3 * DAY) });
    m.catalog.update((d) => {
      d.leases.push({ name: "t3b-1", leaseId: "x", pid: 2 ** 22 + 12345, at: iso(Date.now()) });
    });
    const r = await m.bake({});
    assert.deepEqual(r.pruned.sort(), ["t3b-1"]);
  });

  it("selectPrunable / pickSnapshot units", () => {
    const e = (name: string, daysAgo: number, extra: Partial<SnapshotEntry> = {}): SnapshotEntry => ({
      name,
      t3Version: V,
      repo: null,
      createdAt: iso(Date.now() - daysAgo * DAY),
      sourceSandboxId: "x",
      ...extra,
    });
    const all = [e("a", 3), e("b", 2), e("c", 1), e("r", 5, { repo: "o/r", originHash: "h" })];
    assert.deepEqual(selectPrunable(all, "none", 2, new Set()), ["a"]);
    assert.deepEqual(selectPrunable(all, "none", 1, new Set(["a"])), ["b"]);
    assert.deepEqual(selectPrunable(all, "o/r#h", 1, new Set()), []);
    assert.equal((pickSnapshot(all, { t3Version: V }, Date.now(), 7) as any).entry.name, "c");
    assert.equal((pickSnapshot(all, { t3Version: V, repo: "o/r", originHash: "h" }, Date.now(), 7) as any).entry.name, "r");
    assert.equal((pickSnapshot(all, { t3Version: V, repo: "o/r", originHash: "other" }, Date.now(), 7) as any).entry.name, "c");
    assert.equal(pickSnapshot(all, { t3Version: V, repo: "o/r", originHash: "h" }, Date.now(), 4).kind, "stale");
    assert.equal(pickSnapshot([], { t3Version: V }, Date.now(), 7).kind, "cold");
    assert.match(snapshotName("none", Date.UTC(2026, 11, 6, 1, 2, 3)), /^t3b-[0-9a-f]{12}-20261206010203-[0-9a-f]{12}$/);
  });
});

describe("interrupted pruning", () => {
  it("QA: a failed snapshot DELETE stays pending (catalogued, never picked or leased) and a later prune finishes it", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    const old = seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 2 * DAY) });
    const del = boat.deleteSavedSnapshot.bind(boat);
    boat.deleteSavedSnapshot = async (name: string) => {
      boat.calls.push({ method: "deleteSavedSnapshot", args: [name] });
      throw new Error("boat 503");
    };
    const r = await m.bake({});
    assert.deepEqual(r.pruned, []);
    let cat = JSON.parse(catalogText());
    assert.deepEqual(cat.pendingDeletes, [old.name], "the delete intent is durable");
    assert.ok(cat.entries.some((e: SnapshotEntry) => e.name === old.name), "still catalogued until boat confirms");
    assert.equal(m.catalog.lease(old.name), undefined, "never leased again");
    // even as the only candidate it is never picked
    m.catalog.update((d) => {
      d.entries = d.entries.filter((e) => e.name === old.name);
    });
    const s = await m.create({ name: "a" });
    assert.notEqual(boat.created.at(-1)!.from, old.name);
    assert.equal(s.boot?.path, "cold");
    // a later prune (a new process) retries and only then drops the entry
    boat.deleteSavedSnapshot = del;
    const m2 = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_SNAPSHOT_KEEP: "1" }, clock: noSleep });
    await m2.bake({});
    assert.ok((boat.deletedSnapshots as readonly string[]).includes(old.name));
    cat = JSON.parse(catalogText());
    assert.deepEqual(cat.pendingDeletes, []);
    assert.ok(!cat.entries.some((e: SnapshotEntry) => e.name === old.name));
  });

  it("QA: a prune interrupted between the intent and the DELETE is finished by the next prune (404 counts as done)", async () => {
    const { boat, m } = setup();
    // the process died right after durably marking t3b-gone (beyond retention): still catalogued, already gone on boat
    seed(m, boat, { name: "t3b-gone", createdAt: iso(Date.now() - 3 * DAY) });
    seed(m, boat, { name: "t3b-newer" });
    boat.saved.delete("t3b-gone");
    m.catalog.update((d) => {
      d.pendingDeletes.push("t3b-gone");
    });
    await m.bake({});
    assert.ok((boat.deletedSnapshots as readonly string[]).includes("t3b-gone"));
    const cat = JSON.parse(catalogText());
    assert.deepEqual(cat.pendingDeletes, []);
    assert.ok(!cat.entries.some((e: SnapshotEntry) => e.name === "t3b-gone"));
  });
});

describe("QA round 3: save intents and single-owner pruning", () => {
  it("bakes killed after boat's save, before the catalogue write, are bounded to KEEP once past the window, never inside it", async () => {
    const boat = new FakeBoat();
    const env = { T3BOAT_T3_VERSION: V, T3BOAT_SNAPSHOT_KEEP: "1" };
    const save = boat.saveSnapshot.bind(boat);
    // the process dies right after boat persisted the snapshot: the save response is never handled
    boat.saveSnapshot = async (id: string, name: string) => {
      await save(id, name);
      return new Promise<never>(() => {});
    };
    const orphans: string[] = [];
    for (let i = 0; i < 4; i++) {
      const killed = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env, clock: noSleep });
      void killed.bake({});
      for (let j = 0; j < 500 && boat.saves.length < i + 1; j++) await new Promise((r) => setImmediate(r));
      orphans.push(boat.saves[i]!.name);
    }
    const cat0 = JSON.parse(catalogText());
    assert.deepEqual(cat0.saving.map((x: any) => x.name).sort(), [...orphans].sort(), "each save intent is durable before the POST");
    assert.deepEqual(cat0.entries, []);
    // a restarted manager bakes successfully: the orphans are inside the window, so nothing touches them
    boat.saveSnapshot = save;
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env, clock: noSleep });
    const good = await m.bake({});
    await m.gc(() => {}, { force: true });
    for (const o of orphans) assert.ok(boat.saved.has(o), "inside the window: not deleted");
    assert.deepEqual(boat.deletedSnapshots, []);
    // past the window (T3BOAT_BAKE_MAX_MINUTES + the margin), the next GC pass reconciles them
    m.catalog.update((d) => {
      for (const x of d.saving) x.at = iso(Date.now() - (DEFAULT_BAKE_MAX_MINUTES + 46) * MIN);
    });
    await m.gc(() => {}, { force: true });
    assert.deepEqual([...boat.saved.keys()], [good.snapshot.name], "boat holds exactly KEEP snapshots");
    const cat = JSON.parse(catalogText());
    assert.deepEqual(cat.saving, []);
    assert.deepEqual(cat.pendingDeletes, []);
    assert.deepEqual(cat.entries.map((e: SnapshotEntry) => e.name), [good.snapshot.name]);
  });

  it("a reconciled save that boat never stored (404) is just dropped; a younger intent is never leased or picked", async () => {
    const { boat, m } = setup();
    m.catalog.update((d) => {
      d.saving.push({ name: "t3b-never", sandboxId: "sbx_x", at: iso(Date.now() - 3 * 60 * MIN) });
      d.saving.push({ name: "t3b-young", sandboxId: "sbx_y", at: iso(Date.now()) });
    });
    assert.equal(m.catalog.lease("t3b-young"), undefined, "an in-flight save is never leased");
    await m.gc(() => {}, { force: true });
    const cat = JSON.parse(catalogText());
    assert.deepEqual(cat.saving.map((x: any) => x.name), ["t3b-young"]);
    assert.deepEqual(cat.pendingDeletes, []);
    assert.ok((boat.deletedSnapshots as readonly string[]).includes("t3b-never"));
    assert.ok(!(boat.deletedSnapshots as readonly string[]).includes("t3b-young"));
  });

  it("overlapping prunes: a second prune cannot run while the first holds the GC lock, and a leased snapshot is never deleted", async () => {
    const boat = new FakeBoat();
    const m1 = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_SNAPSHOT_KEEP: "1" }, clock: noSleep });
    const m2 = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_SNAPSHOT_KEEP: "2" }, clock: noSleep });
    seed(m1, boat, { name: "t3b-old", createdAt: iso(Date.now() - 2 * DAY) });
    seed(m1, boat, { name: "t3b-new", createdAt: iso(Date.now() - DAY) });
    m1.catalog.update((d) => {
      d.pendingDeletes.push("t3b-unrelated");
    });
    // pause the first prune on its first DELETE
    const del = boat.deleteSavedSnapshot.bind(boat);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let paused = false;
    boat.deleteSavedSnapshot = async (name: string) => {
      if (!paused) {
        paused = true;
        await gate;
      }
      return del(name);
    };
    const first = m1.pruneSnapshots("none");
    for (let i = 0; i < 200 && !paused; i++) await new Promise((r) => setImmediate(r));
    assert.ok(paused);
    // the second prune (KEEP=2, which would drop t3b-old's pending flag) is skipped: one owner at a time
    const { logs, log } = collect();
    assert.deepEqual(await m2.pruneSnapshots("none", log), []);
    assert.ok(logs.some((l) => l.includes("another manager holds the GC lock")), logs.join("\n"));
    assert.ok(JSON.parse(catalogText()).pendingDeletes.includes("t3b-old"), "still pending");
    // so a create can't lease it (it boots from t3b-new)
    assert.equal(m2.catalog.lease("t3b-old"), undefined);
    const s = await m2.create({ name: "a" });
    assert.equal(boat.created.at(-1)!.from, "t3b-new");
    assert.equal(s.boot?.snapshot, "t3b-new");
    // a lease written meanwhile (e.g. by an older client) is re-checked right before each DELETE
    m1.catalog.update((d) => {
      d.leases.push({ name: "t3b-old", leaseId: "x", pid: process.pid, at: iso(Date.now()) });
    });
    release();
    await first;
    assert.ok(!(boat.deletedSnapshots as readonly string[]).includes("t3b-old"), "a leased snapshot is never deleted");
    assert.ok(boat.saved.has("t3b-old"));
    assert.ok(boat.saved.has("t3b-new"));
    assert.ok((boat.deletedSnapshots as readonly string[]).includes("t3b-unrelated"));
    // once the lease is gone, a later prune (GC pass) finishes the decided delete
    m1.catalog.update((d) => {
      d.leases = [];
    });
    await m1.gc(() => {}, { force: true });
    assert.ok((boat.deletedSnapshots as readonly string[]).includes("t3b-old"));
  });

  it("a bake's prune skips while the GC holds its lock", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 2 * DAY) });
    const lock = (m as any).store.tryLock("gc");
    assert.ok(lock);
    try {
      const r = await m.bake({});
      assert.deepEqual(r.pruned, []);
      assert.ok(boat.saved.has("t3b-old"));
    } finally {
      lock.release();
    }
  });
});

describe("QA round 4: every GC pass reconciles all slots", () => {
  it("4 concurrent bakes with KEEP=1 while the GC holds its lock: the next GC pass converges to exactly 1 snapshot", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    const lock = (m as any).store.tryLock("gc");
    assert.ok(lock);
    let results;
    try {
      results = await Promise.all([m.bake({}), m.bake({}), m.bake({}), m.bake({})]);
    } finally {
      lock.release();
    }
    assert.ok(results.every((r) => r.pruned.length === 0), "every bake's prune was skipped");
    assert.equal(boat.saved.size, 4);
    await m.gc(() => {}, { force: true });
    assert.equal(boat.saved.size, 1, "exactly KEEP snapshots on boat");
    const cat = JSON.parse(catalogText());
    assert.equal(cat.entries.length, 1);
    assert.deepEqual(cat.pendingDeletes, []);
    assert.ok(boat.saved.has(cat.entries[0].name));
    // and it stays there: further passes change nothing
    await m.gc(() => {}, { force: true });
    assert.equal(boat.saved.size, 1);
  });

  it("a leased over-limit snapshot skipped at bake is deleted by the next GC pass once released, with no new bake", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    seed(m, boat, { name: "t3b-old", createdAt: iso(Date.now() - 2 * DAY) });
    const leaseId = m.catalog.lease("t3b-old")!;
    assert.ok(leaseId);
    await m.bake({});
    assert.ok(boat.saved.has("t3b-old"), "leased: skipped at the bake");
    m.catalog.release(leaseId);
    await m.gc(() => {}, { force: true });
    assert.ok(!boat.saved.has("t3b-old"), "the GC pass deleted it");
    assert.equal(boat.saved.size, 1);
    assert.equal(m.snapshotList().length, 1);
  });

  it("a sandbox record that becomes unreadable mid-prune stops further deletes", async () => {
    const { boat, m } = setup({ T3BOAT_SNAPSHOT_KEEP: "1" });
    const s = await m.create({ name: "a", snapshot: false });
    seed(m, boat, { name: "t3b-a", createdAt: iso(Date.now() - 3 * DAY) });
    seed(m, boat, { name: "t3b-b", createdAt: iso(Date.now() - 2 * DAY) });
    seed(m, boat, { name: "t3b-c", createdAt: iso(Date.now() - DAY) });
    const del = boat.deleteSavedSnapshot.bind(boat);
    boat.deleteSavedSnapshot = async (name: string) => {
      await del(name);
      // after the first DELETE, a record turns unreadable
      writeFileSync(join(state.dir, "sandboxes", `${s.sandboxId}.json`), "{not json");
    };
    await m.gc(() => {}, { force: true });
    assert.equal(boat.deletedSnapshots.length, 1, "only the first delete went out");
    assert.equal(boat.saved.size, 2);
  });

  it("the snapshot name is picked and reserved in one catalogue write, so concurrent bakes never share it", async () => {
    const boat = new FakeBoat();
    let n = 0;
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V, T3BOAT_SNAPSHOT_KEEP: "10" },
      clock: noSleep,
      // every bake first proposes the same name
      snapshotNamer: () => (n++ % 2 === 0 ? "t3b-same" : `t3b-other-${n}`),
    });
    const save = boat.saveSnapshot.bind(boat);
    boat.saveSnapshot = async (id: string, name: string) => {
      const cat = JSON.parse(catalogText());
      assert.ok(cat.saving.some((x: any) => x.name === name && x.sandboxId === id), "reserved before the POST");
      return save(id, name);
    };
    const [a, b] = await Promise.all([m.bake({}), m.bake({})]);
    assert.notEqual(a.snapshot.name, b.snapshot.name);
    assert.equal(new Set(boat.saves.map((x) => x.name)).size, 2);
    assert.deepEqual(JSON.parse(catalogText()).saving, []);
  });

  it("selectPrunable breaks createdAt ties by insertion order: the newest-appended entry is never pruned", () => {
    const at = iso(Date.UTC(2026, 11, 6));
    const e = (name: string): SnapshotEntry => ({ name, t3Version: V, repo: null, createdAt: at, sourceSandboxId: "x" });
    assert.deepEqual(selectPrunable([e("first"), e("second")], "none", 1, new Set()), ["first"]);
    assert.deepEqual(selectPrunable([e("a"), e("b"), e("c")], "none", 2, new Set()), ["a"]);
  });

  it("a failed state write after the snapshot is published does not fail the bake", async () => {
    const boat = new FakeBoat();
    const m = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: V },
      clock: noSleep,
      writeState: (file: string, json: string) => {
        if (/"forceDestroy":\s*true/.test(json)) throw new Error("disk full");
        writeFileSync(file, json);
      },
    });
    const r = await m.bake({});
    assert.ok(m.snapshotList().some((e) => e.name === r.snapshot.name), "published");
    assert.equal(r.bakeSandboxDeleted, true);
    assert.deepEqual(boat.deleted, [r.sandbox.sandboxId]);
  });
});

describe("resume", () => {
  it("resumes a parked sandbox, re-inits T3 (serve, pairing, relink) and the park/GC logic sees it live", async () => {
    const { boat, t3, m } = setup();
    const s = await m.create({ name: "a", ttlMinutes: 45 });
    await park(m, boat, s);
    const execBefore = boat.calls.filter((c) => c.method === "execDetached").length;
    const { logs, log } = collect();
    const r = await m.resume(s.sandboxId, log);
    assert.deepEqual(boat.resumes, [{ id: s.sandboxId, input: { ttlSeconds: 45 * 60 } }]);
    assert.equal(boat.calls.filter((c) => c.method === "execDetached").length, execBefore + 1, "t3 serve restarted");
    assert.equal(boat.commands.filter((c) => c.includes("auth pairing create")).length, 2, "fresh pairing");
    assert.deepEqual(t3.unlinks, ["env_1"], "old link dropped");
    assert.equal(r.environmentId, "env_2");
    assert.equal(r.phase, "ready");
    assert.equal(r.parkedAt, undefined);
    assert.equal(r.lastBoatState, "live");
    assert.ok(r.resumedAt);
    assert.equal(r.boot?.path, "resume");
    assert.equal(typeof r.boot?.timing?.phases.resume, "number");
    assert.ok(logs.includes(`resuming ${s.name}`));
    // the next tick and GC see a live, ready sandbox
    await m.reap();
    assert.equal(m.find(s.sandboxId)!.phase, "ready");
    assert.equal(await m.gc(() => {}, { force: true }), 0);
    assert.deepEqual(boat.deleted, []);
  });

  it("a running sandbox (resumed outside t3boat) only gets the T3 re-init, no boat resume", async () => {
    const { boat, m } = setup();
    const s = await m.create({ name: "a" });
    const r = await m.resume(s.name);
    assert.deepEqual(boat.resumes, []);
    assert.equal(r.environmentId, "env_2");
    assert.equal(r.phase, "ready");
  });

  // boat gives a resumed sandbox new AI placeholders; a warm machine keeps the old t3 serve (old placeholders,
  // supervisor lock held). Each resume must stop it, then start serve.sh, then wait for health.
  const serveSequence = (boat: FakeBoat, from: number) =>
    boat.calls
      .slice(from)
      .map((c) =>
        c.method === "execDetached" && c.args[1] === startServerCommand
          ? "start"
          : c.method === "exec" && c.args[1] === stopServerCommand
            ? "stop"
            : c.method === "exec" && c.args[1] === healthCommand
              ? "health"
              : undefined,
      )
      .filter((x) => x !== undefined)
      .filter((x, i, a) => x !== "health" || a[i - 1] !== "health");

  for (const parked of [true, false]) {
    it(`stops the old t3 serve before starting it again (${parked ? "parked" : "already running"})`, async () => {
      const { boat, m } = setup();
      const s = await m.create({ name: "a" });
      assert.ok(!boat.commands.includes(stopServerCommand), "a create starts on a fresh machine: no stop");
      if (parked) await park(m, boat, s);
      const from = boat.calls.length;
      await m.resume(s.sandboxId);
      assert.deepEqual(serveSequence(boat, from), ["stop", "start", "health"]);
      const stop = boat.calls.slice(from).find((c) => c.args[1] === stopServerCommand)!;
      assert.equal(stop.method, "exec", "the stop is a synchronous command: the start waits for it");
    });
  }

  // Only proof that the lock and port are free (explicit exit 0 and the marker) lets the new server start.
  const unproven: [string, { exitCode: number; stdout: string; stderr: string; exitCodeInvalid?: boolean }, RegExp][] = [
    ["a stop that cannot free the lock (exit 1)", { exitCode: 1, stdout: "", stderr: "did not stop\n" }, /exit 1/],
    ["an answer without an integer exit code", { exitCode: 0, stdout: "T3BOAT_SERVE_STOPPED\n", stderr: "", exitCodeInvalid: true }, /no integer exit code/],
    ["exit 0 without the marker (incomplete output)", { exitCode: 0, stdout: "", stderr: "" }, /exit 0/],
  ];
  for (const [label, result, why] of unproven) {
    it(`${label} fails the resume without starting a second server`, async () => {
      const { boat, m } = setup();
      const s = await m.create({ name: "a" });
      await park(m, boat, s);
      boat.serveStopResult = result;
      const from = boat.calls.length;
      const err = await m.resume(s.sandboxId).then(
        () => assert.fail("resume should fail"),
        (e: Error) => e,
      );
      assert.match(err.message, /could not stop the old t3 serve/);
      assert.match(err.message, why);
      assert.deepEqual(serveSequence(boat, from), ["stop"]);
      assert.match(m.find(s.sandboxId)!.error ?? "", /resume failed: could not stop the old t3 serve/);
    });
  }

  it("the stop command parses (bash -n) and gates on the lock and the port", () => {
    assert.match(stopServerCommand, /flock -n "\$L" true/);
    assert.match(stopServerCommand, new RegExp(`/dev/tcp/127\\.0\\.0\\.1/${T3_PORT}`));
    const r = spawnSync("bash", ["-n", "-c", stopServerCommand]);
    assert.equal(r.status, 0, String(r.stderr));
  });


  it("refuses a sandbox whose delete is decided (CAS: the GC's decision wins)", async () => {
    const { boat, m } = setup();
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    m.update(m.find(s.sandboxId)!, { phase: "destroying", destroyOrigin: "automatic" });
    await assert.rejects(m.resume(s.sandboxId), /being destroyed/);
    assert.deepEqual(boat.resumes, []);
  });

  it("a record changed while resume read boat is not resumed (compare-and-swap)", async () => {
    const { boat, m } = setup();
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    const get = boat.getSandbox.bind(boat);
    boat.getSandbox = async (id: string) => {
      const out = await get(id);
      // another manager (e.g. the GC) writes the record meanwhile
      const other = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V } });
      other.update(other.find(id)!, { gcDeleteAt: iso(Date.now()) });
      return out;
    };
    await assert.rejects(m.resume(s.sandboxId), /changed meanwhile/);
    assert.deepEqual(boat.resumes, []);
  });

  it("the TTL step leaves a resume in progress alone (boat may still say archived)", async () => {
    const { boat, m } = setup();
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    m.update(m.find(s.sandboxId)!, { phase: "starting", resumedAt: iso(Date.now()) });
    await m.reap();
    assert.equal(m.find(s.sandboxId)!.phase, "starting");
  });

  it("the lifetime ceiling counts from the resume", async () => {
    const { boat, m } = setup({ T3BOAT_TTL_HARD_CEILING_MINUTES: "120" });
    const s = await m.create({ name: "a", keepAlive: true });
    m.update(s, { createdAt: iso(Date.now() - 600 * MIN) });
    await park(m, boat, s);
    await m.resume(s.sandboxId);
    boat.info[s.sandboxId] = { state: "ready", archiveAfter: iso(Date.now() + 2 * MIN) };
    const before = boat.updates.length;
    await m.reap();
    assert.equal(boat.updates.length, before + 1, "renewed: the ceiling counts from resumedAt, not the old createdAt");
  });

  it("a failed re-init never deletes the sandbox; the error is recorded redacted", async () => {
    const t3 = new FakeT3();
    const { boat, m } = setup({}, t3);
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    t3.link = async () => {
      throw new Error(`pairing refused: ${SECRET}`);
    };
    await assert.rejects(m.resume(s.sandboxId), (e: Error) => !e.message.includes(SECRET));
    assert.deepEqual(boat.deleted, []);
    const rec = records()[0]!;
    assert.equal(rec.phase, "ready");
    assert.match(rec.error!, /resume failed/);
    assert.equal(rec.parkedAt, undefined, "started: the old park evidence is cleared");
    assert.equal(rec.parkStoppedAt, undefined);
    assert.ok(!JSON.stringify(rec).includes(SECRET));
  });

  it("QA round 4: a destroy during the resume's T3 re-init is never overwritten back to ready", async () => {
    const t3 = new FakeT3();
    const { boat, m } = setup({}, t3);
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    const link = t3.link.bind(t3);
    t3.link = async (...args: Parameters<FakeT3["link"]>) => {
      // a concurrent destroy (another manager) decides the delete while the resume links
      const other = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V } });
      other.update(other.find(s.sandboxId)!, { phase: "destroying", destroyOrigin: "explicit" });
      return link(...args);
    };
    await assert.rejects(m.resume(s.sandboxId), /changed meanwhile/);
    const rec = records()[0]!;
    assert.equal(rec.phase, "destroying", "the destroy stands");
    assert.equal(rec.destroyOrigin, "explicit");
    assert.equal(rec.error, undefined, "the lost resume wrote nothing");
  });

  it("refuses to resume a bake sandbox (one whose delete failed after the bake)", async () => {
    const { boat, m } = setup();
    boat.deleteSandbox = async (id: string) => {
      boat.calls.push({ method: "deleteSandbox", args: [id] });
      throw new Error("boat 503");
    };
    const r = await m.bake({});
    assert.ok(m.find(r.sandbox.sandboxId)?.bake);
    await assert.rejects(m.resume(r.sandbox.sandboxId), /bake sandbox/);
    await assert.rejects(m.resume("sbx_nope"), /no managed sandbox/);
  });

  it("QA: a paced resume re-claims after the pacing wait and aborts if the GC took the record meanwhile", async () => {
    let offset = 0;
    let first = true;
    const clock: Clock = {
      now: () => Date.now() + offset,
      sleep: async (ms: number) => {
        offset += ms;
        if (first) {
          first = false;
          // while the resume waits for a start slot, the GC decides the delete
          const other = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V } });
          const rec = other.find("sbx_1")!;
          other.update(rec, { phase: "destroying", destroyOrigin: "automatic" });
        }
      },
    };
    const boat = new FakeBoat();
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_STARTS_PER_MINUTE: "1" }, clock });
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    const { logs, log } = collect();
    await assert.rejects(m.resume(s.sandboxId, log), /waited for a start slot[\s\S]*not resumed/);
    assert.ok(logs.some((l) => l.includes("start pacing: resume waits")), "the resume did wait");
    assert.deepEqual(boat.resumes, [], "no boat resume after losing the claim");
    const rec = records()[0]!;
    assert.equal(rec.phase, "destroying", "the GC's decision stands");
    assert.equal(rec.error, undefined, "the lost resume writes nothing");
  });

  it("a paced resume whose record was untouched during the wait still resumes", async () => {
    let offset = 0;
    const clock: Clock = { now: () => Date.now() + offset, sleep: async (ms: number) => void (offset += ms) };
    const boat = new FakeBoat();
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_STARTS_PER_MINUTE: "1" }, clock });
    const s = await m.create({ name: "a" });
    await park(m, boat, s);
    const r = await m.resume(s.sandboxId);
    assert.equal(boat.resumes.length, 1);
    assert.equal(r.phase, "ready");
    assert.ok(offset > 0, "it waited");
  });
});

describe("redaction of new outputs", () => {
  it("bake errors, progress, records and the catalogue are redacted", async () => {
    const boat = new FakeBoat();
    const exec = boat.exec.bind(boat);
    boat.exec = async (id: string, command: string, t?: number) =>
      command.includes("npm ci") ? { exitCode: 1, stdout: `ANTHROPIC_API_KEY=${SECRET}\n`, stderr: "" } : exec(id, command, t);
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_ALLOWED_OWNERS: "natedog23z" }, clock: noSleep });
    const { logs, log } = collect();
    await assert.rejects(m.bake({ repo: REPO, expectedSha: SHA }, log), (e: Error) => !e.message.includes(SECRET) && /installing dependencies failed/.test(e.message));
    assert.ok(!logs.join("\n").includes(SECRET));
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("catalogue entries are written redacted", () => {
    const { boat, m } = setup();
    seed(m, boat, { name: "t3b-x", headSha: `token ${SECRET}` });
    assert.ok(!catalogText().includes(SECRET));
  });
});

describe("command builders", () => {
  it("parseLockfile", () => {
    assert.deepEqual(parseLockfile(`x\nT3BOAT_LOCK=package-lock.json:${LOCK_A}\n`), { lockfile: "package-lock.json", hash: LOCK_A });
    assert.equal(parseLockfile("T3BOAT_LOCK=none\n"), null);
    assert.equal(parseLockfile(`T3BOAT_LOCK=evil.sh:${LOCK_A}\n`), undefined);
    assert.equal(parseLockfile("garbage"), undefined);
    assert.throws(() => depsInstallCommand("/d", "evil.sh"));
    assert.match(depsInstallCommand("/home/user/x", "pnpm-lock.yaml"), /pnpm install --frozen-lockfile/);
  });

  const hasGit = spawnSync("git", ["--version"]).status === 0;
  describe("on real git and sha256sum", { skip: !hasGit && "git not installed" }, () => {
    let root: string;
    let origin: string;
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    const run = (cmd: string) => spawnSync("bash", ["-c", cmd.replace(/ && \{ t3 project add .*$/, "")], { env: { ...gitEnv, HOME: root }, encoding: "utf8" });
    before(() => {
      root = mkdtempSync(join(tmpdir(), "t3boat-golden-"));
      origin = join(root, "origin");
      mkdirSync(origin);
      git(origin, "init", "-q", "-b", "main");
      writeFileSync(join(origin, "package-lock.json"), "{}\n");
      git(origin, "add", ".");
      git(origin, "commit", "-q", "-m", "a");
    });
    after(() => rmSync(root, { recursive: true, force: true }));

    it("refresh fetches a restored checkout, so a branch resolves to today's tip, not the baked one", () => {
      const dir = join(root, "ws");
      const baked = run(projectSetupCommand(origin, "main", dir));
      assert.equal(baked.status, 0, baked.stderr);
      const bakedHead = parseHeadSha(baked.stdout);
      writeFileSync(join(origin, "package-lock.json"), '{"v":2}\n');
      git(origin, "commit", "-q", "-am", "b");
      const tip = git(origin, "rev-parse", "HEAD");
      const stale = run(projectSetupCommand(origin, "main", dir));
      assert.equal(parseHeadSha(stale.stdout), bakedHead, "without refresh the restored checkout is stale");
      const fresh = run(projectSetupCommand(origin, "main", dir, tip, { refresh: true }));
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.equal(parseHeadSha(fresh.stdout), tip);
    });

    it("QA: a refresh with no ref and no sha checks out the remote default branch tip, not the baked commit", () => {
      const dir = join(root, "ws-default");
      const baked = run(projectSetupCommand(origin, undefined, dir));
      assert.equal(baked.status, 0, baked.stderr);
      const bakedHead = parseHeadSha(baked.stdout);
      writeFileSync(join(origin, "advance.txt"), `${Date.now()}\n`);
      git(origin, "add", ".");
      git(origin, "commit", "-q", "-m", "advance");
      const tip = git(origin, "rev-parse", "HEAD");
      assert.notEqual(tip, bakedHead);
      const fresh = run(projectSetupCommand(origin, undefined, dir, undefined, { refresh: true }));
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.equal(parseHeadSha(fresh.stdout), tip, "reports the resolved default-branch tip");
      assert.equal(git(dir, "rev-parse", "HEAD"), tip);
      assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main", "on the default branch, not detached");
    });

    it("toolCheckCommand fails without codex and passes with t3 (expected version), claude and codex", () => {
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      const stub = (name: string, out: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\necho '${out}'\n`, { mode: 0o755 });
      };
      stub("t3", `t3 v${V}`);
      stub("claude", "1.0.0 (Claude Code)");
      const path = `${bin}:/usr/bin:/bin`;
      const check = (v: string) => spawnSync("/bin/bash", ["-c", toolCheckCommand(v)], { env: { PATH: path, HOME: root }, encoding: "utf8" });
      const missing = check(V);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stdout + missing.stderr, /codex/);
      assert.ok(!missing.stdout.includes("T3BOAT_TOOLS=ok"));
      stub("codex", "codex-cli 0.1.0");
      const ok = check(V);
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /T3BOAT_TOOLS=ok/);
      const wrong = check("9.9.9");
      assert.notEqual(wrong.status, 0, "the wrong t3 version fails");
    });

    it("lockfileCommand hashes the lockfile (or reports none)", () => {
      const hasSha = spawnSync("bash", ["-c", "command -v sha256sum"]).status === 0;
      if (!hasSha) return;
      const r = spawnSync("bash", ["-c", lockfileCommand(origin)], { encoding: "utf8" });
      const lock = parseLockfile(r.stdout);
      assert.equal(lock?.lockfile, "package-lock.json");
      assert.match(lock!.hash, /^[0-9a-f]{64}$/);
      const empty = join(root, "empty");
      mkdirSync(empty);
      assert.equal(parseLockfile(spawnSync("bash", ["-c", lockfileCommand(empty)], { encoding: "utf8" }).stdout), null);
    });
  });
});

// boat's command answer: only an integer exit code counts. Anything else is flagged, so the stop gate fails closed.
describe("BoatClient.exec exit code", () => {
  const cases: [string, unknown, boolean][] = [
    ["0", 0, false],
    ["1", 1, false],
    ['"0" (digits)', "0", false],
    ["missing", undefined, true],
    ["null", null, true],
    ['"" (blank)', "", true],
    ["false", false, true],
    ["0.5", 0.5, true],
  ];
  for (const [label, code, invalid] of cases) {
    it(`${label} -> ${invalid ? "invalid" : "valid"}`, async () => {
      const server: Server = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, ...(code === undefined ? {} : { exitCode: code }), stdout: "T3BOAT_SERVE_STOPPED\n", stderr: "" }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const client = new BoatClient("test-key", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const r = await client.exec("bx_abc", "true", 5);
        assert.equal(r.exitCodeInvalid === true, invalid);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  }
});

// The stop command on a real kernel: the real serve.sh (from installScript) started with startServerCommand, and a
// stand-in `t3` that never listens. Needs Linux (/proc, setsid, flock) and a free port 3773; skipped elsewhere.
describe("stopServerCommand on Linux", { skip: !existsSync("/proc/self/fdinfo") && "needs Linux /proc" }, () => {
  const alive = (pid: number) => {
    try {
      return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  const until = (cond: () => boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out waiting");
      spawnSync("sleep", ["0.1"]);
    }
  };
  /** Live (non-zombie) pids in process group `pgid`. */
  const members = (pgid: number) =>
    readdirSync("/proc")
      .filter((d) => /^\d+$/.test(d))
      .filter((d) => {
        try {
          const f = readFileSync(`/proc/${d}/stat`, "utf8").replace(/^.*\) /, "").split(" ");
          return Number(f[2]) === pgid && f[0] !== "Z";
        } catch {
          return false;
        }
      })
      .map(Number);
  let home: string;
  let dir: string;
  let lock: string;
  const groups: number[] = [];
  const env = (extra: Record<string, string> = {}) => ({ HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", T3BOAT_SERVE_STOP_SECONDS: "3", ...extra });
  /** Runs `command` in its own process group (like boat's detached command); returns that group id. */
  const launch = (command: string, extra: Record<string, string> = {}) => {
    const c = spawn("bash", ["-c", command], { env: env(extra), detached: true, stdio: "ignore" });
    c.unref();
    groups.push(c.pid!);
    return c.pid!;
  };
  const stop = () => spawnSync("bash", ["-c", stopServerCommand], { env: env(), encoding: "utf8", timeout: 20_000 });
  // Probes take the lock for an instant: never probe while a serve.sh may be starting (its `flock -n` would lose).
  const lockHeld = () => spawnSync("flock", ["-n", lock, "true"]).status !== 0;
  /** Process groups of the live processes holding the flock on serve.lock (read from /proc: never takes the lock). */
  const holderGroups = () => {
    const out = new Set<number>();
    for (const d of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
      let fds: string[];
      try {
        fds = readdirSync(`/proc/${d}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          if (readlinkSync(`/proc/${d}/fd/${fd}`) !== lock) continue;
          if (!/^lock:.*FLOCK/m.test(readFileSync(`/proc/${d}/fdinfo/${fd}`, "utf8"))) continue;
          out.add(Number(readFileSync(`/proc/${d}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[2]));
        } catch {
          // gone meanwhile
        }
      }
    }
    return [...out];
  };
  /** The single group holding the lock, once there is one. */
  const serverGroup = () => {
    until(() => holderGroups().length > 0);
    const g = holderGroups();
    assert.equal(g.length, 1, `one holder group, got ${g.join(",")}`);
    return g[0]!;
  };
  const cmdline = (pid: number) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      return "";
    }
  };
  const t3 = (body: string) => writeFileSync(join(home, ".local", "bin", "t3"), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "t3boat-stop-"));
    dir = join(home, ".t3boat");
    lock = join(dir, "serve.lock");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    const serve = installScript.split("<<'SERVE'\n")[1]!.split("\nSERVE\n")[0]!;
    writeFileSync(join(dir, "serve.sh"), serve + "\n", { mode: 0o755 });
    t3("sleep 600"); // a long-running `t3 serve` that inherits the lock fd
  });
  afterEach(() => {
    for (const g of groups.splice(0)) {
      for (const p of [g, ...members(g)]) {
        try {
          process.kill(-p, "SIGKILL");
        } catch {
          // gone
        }
      }
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("startServerCommand runs serve.sh and t3 serve in their own process group", () => {
    const parent = launch(startServerCommand);
    const pgid = serverGroup();
    assert.notEqual(pgid, parent, "setsid: not the launching command's group");
    until(() => members(pgid).some((p) => cmdline(p).includes("sleep 600")));
    const m = members(pgid);
    assert.ok(m.some((p) => cmdline(p).includes("serve.sh")), "the supervisor is in the group");
    assert.ok(m.some((p) => cmdline(p).includes("sleep 600")), "its t3 serve is in the same group");
    assert.ok(!existsSync(join(dir, "serve.pgid")), "no pidfile is written");
  });

  it("stops the whole group (supervisor and t3 serve) and leaves a process that only has the file open", () => {
    launch(startServerCommand);
    const pgid = serverGroup();
    const tail = launch(`exec tail -f ${lock}`);
    until(() => alive(tail));
    const r = stop();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^T3BOAT_SERVE_STOPPED$/m);
    assert.deepEqual(members(pgid), [], "nothing left in the server's group");
    assert.ok(alive(tail), "tail -f on the lock file was not signalled");
    assert.ok(!lockHeld(), "lock free");
  });

  it("also stops a t3 serve the supervisor restarted meanwhile (same group)", () => {
    t3("sleep 0.2"); // t3 serve keeps exiting: serve.sh restarts it every ~2 s
    launch(startServerCommand);
    const pgid = serverGroup();
    spawnSync("sleep", ["2.5"]); // at least one restart happened
    const r = stop();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(members(pgid), []);
  });

  it("KILLs the group when TERM is ignored", () => {
    t3("trap '' TERM; while :; do sleep 0.1; done");
    launch(`trap '' TERM; ${startServerCommand}`);
    const pgid = serverGroup();
    const r = stop();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(members(pgid), []);
  });

  it("stops the group of an older (pre-setsid) flock holder and leaves a process that only has the file open", () => {
    const old = launch(`exec 9>${lock}; flock 9; exec sleep 600`); // an old serve.sh, in boat's command group
    until(() => holderGroups().includes(old));
    const tail = launch(`exec tail -f ${lock}`);
    until(() => alive(tail));
    const r = stop();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(members(old), []);
    assert.ok(alive(tail), "a process that only has the file open is not a holder");
  });

  it("a leftover serve.pgid naming another group (this boot) is ignored: only the live holder's group is stopped", () => {
    const unrelated = launch("exec sleep 600");
    until(() => alive(unrelated));
    writeFileSync(join(dir, "serve.pgid"), `${unrelated} ${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}\n`);
    launch(startServerCommand);
    const pgid = serverGroup();
    const r = stop();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(members(pgid), []);
    assert.ok(alive(unrelated), "the pidfile's group was not signalled");
  });

  it("succeeds as soon as the lock is released during the wait, and fails if it never is", () => {
    // Holders in our own process group are never signalled (it is the stop command's own group).
    const self = spawnSync("bash", ["-c", `flock ${lock} sleep 1.2 >/dev/null & sleep 0.3; ${stopServerCommand}`], { env: env(), encoding: "utf8", timeout: 20_000 });
    assert.equal(self.status, 0, self.stderr);
    const stuck = spawnSync("bash", ["-c", `flock ${lock} sleep 30 >/dev/null 2>&1 & sleep 0.3; ${stopServerCommand}`], { env: env(), encoding: "utf8", timeout: 20_000 });
    assert.equal(stuck.status, 1);
    assert.doesNotMatch(stuck.stdout, /T3BOAT_SERVE_STOPPED/);
    assert.match(stuck.stderr, /did not stop within 3s/);
    spawnSync("bash", ["-c", `pkill -f 'flock ${lock} sleep 30'`]);
  });

  it("does nothing on a machine with no server (cold resume: lock free, port closed)", () => {
    const unrelated = launch("exec sleep 600");
    until(() => alive(unrelated));
    const r = stop();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^T3BOAT_SERVE_STOPPED$/m);
    assert.ok(alive(unrelated), "lock free and port closed: nothing is signalled");
  });
});

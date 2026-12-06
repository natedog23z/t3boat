// Golden boot: bake, snapshot boot, cold fallback, staleness, pruning, timing and resume, all against the
// in-process boat fake (no network). Also the fetch-first checkout on real local git repos.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import {
  bakeScrubCommand,
  depsInstallCommand,
  lockfileCommand,
  parseHeadSha,
  parseLockfile,
  projectSetupCommand,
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
import { formatDoctor, runDoctor } from "../src/doctor.ts";
import { CommitGuardError } from "../src/guards.ts";
import type { Clock } from "../src/pacing.ts";
import { BAKE_LABEL, BAKE_PARK_SECONDS, type ManagedSandbox, PROTECTED_LABEL, SandboxManager } from "../src/sandboxes.ts";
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
  const m = new SandboxManager(boat, { t3, stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, ...env }, clock: noSleep });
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
  it("base bake: protected sandbox (marker + label), local T3 version, scrub, snapshot saved and catalogued", async () => {
    const { boat, m } = setup();
    const { logs, log } = collect();
    const r = await m.bake({}, log);
    const input = boat.created[0]!;
    assert.equal(input.labels?.[PROTECTED_LABEL], "1");
    assert.equal(input.labels?.[BAKE_LABEL], "1");
    assert.equal(input.from, undefined);
    assert.equal(r.sandbox.protected, true);
    assert.equal(r.sandbox.bake, true);
    assert.equal(r.sandbox.phase, "ready");
    assert.ok(boat.commands.some((c) => c.includes("install.sh") && c.includes(`'${V}'`)), "installs the local T3 version");
    assert.ok(boat.commands.some((c) => c === bakeScrubCommand), "scrubs per-machine T3 state");
    assert.ok(!boat.calls.some((c) => c.method === "execDetached"), "no t3 serve on a bake");
    assert.equal(boat.saves.length, 1);
    assert.equal(boat.saves[0]!.sandboxId, r.sandbox.sandboxId);
    assert.match(r.snapshot.name, /^t3b-[0-9a-f]{12}-\d{14}-[0-9a-f]{4}$/);
    assert.equal(r.snapshot.t3Version, V);
    assert.equal(r.snapshot.repo, null);
    assert.equal(r.snapshot.lockfileHash, undefined);
    assert.ok(Number.isFinite(Date.parse(r.snapshot.createdAt)));
    assert.deepEqual(m.snapshotList().map((e) => e.name), [r.snapshot.name]);
    // the bake sandbox parks soon after its snapshot is saved (a plain PATCH, not extendOnly)
    assert.deepEqual(boat.updates.at(-1), { id: r.sandbox.sandboxId, input: { ttlSeconds: BAKE_PARK_SECONDS } });
    const rec = records().find((x) => x.sandboxId === r.sandbox.sandboxId)!;
    assert.equal(rec.protected, true);
    assert.equal(rec.boot?.path, "bake");
    assert.equal(rec.boot?.snapshot, r.snapshot.name);
    assert.ok(typeof rec.boot?.timing?.phases.install === "number");
    assert.ok(typeof rec.boot?.timing?.phases.snapshotSave === "number");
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
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_KEEP_FAILED: "1" }, clock: noSleep });
    await assert.rejects(m.bake({ repo: REPO, expectedSha: SHA }), CommitGuardError);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(boat.saves.length, 0);
    assert.deepEqual(records(), []);
  });

  it("a failed bake deletes its sandbox first and never touches an existing good snapshot", async () => {
    const boat = new FakeBoat({ installExitCode: 1 });
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V }, clock: noSleep });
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
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V }, clock: noSleep });
    await assert.rejects(m.bake({}), /also: deleting sandbox/);
    const [rec] = records();
    assert.equal(rec!.phase, "destroying");
    assert.equal(rec!.destroyOrigin, "explicit");
    assert.equal(rec!.forceDestroy, true);
  });

  it("the GC never deletes a bake sandbox, and the reaper never renews or scans it", async () => {
    const { boat, m } = setup();
    const r = await m.bake({});
    const id = r.sandbox.sandboxId;
    const updatesBefore = boat.updates.length;
    const execsBefore = boat.commands.length;
    boat.info[id] = { archiveAfter: iso(Date.now() + 2 * MIN) };
    await m.reap();
    assert.equal(boat.updates.length, updatesBefore, "not renewed");
    assert.equal(boat.commands.length, execsBefore, "no thread scan");
    // parked for days: still protected
    boat.info[id] = { state: "archived", stoppedAt: iso(Date.now() - 1000) };
    await m.reap();
    const rec = m.find(id)!;
    m.update(rec, { parkedAt: iso(Date.now() - 30 * DAY), parkStoppedAt: Date.now() - 1000, createdAt: iso(Date.now() - 31 * DAY) });
    assert.equal(await m.gc(() => {}, { force: true }), 0);
    assert.deepEqual(boat.deleted, []);
    assert.equal(m.find(id)!.phase, "parked");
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
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V, T3BOAT_KEEP_FAILED: "1" }, clock: noSleep });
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

  it("a failed dependency refresh is a redacted warning, not a failed create", async () => {
    const { boat, m } = setup();
    seed(m, boat, repoEntry("t3b-repo"));
    boat.lock = { lockfile: "package-lock.json", hash: LOCK_B };
    boat.depsExitCode = 1;
    boat.depsStdout = `npm ERR! token ${SECRET}\n`;
    const s = await m.create({ name: "a", repo: REPO, expectedSha: SHA });
    assert.equal(s.phase, "ready");
    assert.equal(s.boot?.depsRefreshed, false);
    assert.ok(s.boot?.warnings?.some((w) => w.includes("refreshing dependencies failed")));
    assert.ok(!JSON.stringify(records()).includes(SECRET));
    assert.ok(!JSON.stringify(s).includes(SECRET));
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
    assert.match(snapshotName("none", Date.UTC(2026, 11, 6, 1, 2, 3)), /^t3b-[0-9a-f]{12}-20261206010203-[0-9a-f]{4}$/);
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
    assert.ok(!JSON.stringify(rec).includes(SECRET));
  });

  it("refuses to resume a bake sandbox", async () => {
    const { m } = setup();
    const r = await m.bake({});
    await assert.rejects(m.resume(r.sandbox.sandboxId), /bake sandbox/);
  });
});

describe("redaction of new outputs", () => {
  it("bake errors, progress, records and the catalogue are redacted", async () => {
    const boat = new FakeBoat();
    const exec = boat.exec.bind(boat);
    boat.exec = async (id: string, command: string, t?: number) =>
      command.includes("npm ci") ? { exitCode: 1, stdout: `ANTHROPIC_API_KEY=${SECRET}\n`, stderr: "" } : exec(id, command, t);
    const m = new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: V }, clock: noSleep });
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

// Golden boot: baked boat saved snapshots that new sandboxes start from, so a create skips installing T3 Code,
// the provider CLIs and (for a repo bake) the repo's dependencies.
//
// boat's saved snapshots carry only a name (https://docs.boat.dev/api/reference/snapshots/save-saved-snapshot.md),
// so t3boat keeps what a snapshot holds (T3 version, repo, lockfile hash, date) in a local catalogue,
// <stateDir>/snapshots.json, written under the state dir's "snapshots" lock and redacted like every record.
// A snapshot's boat name is `t3b-<slot>-<yyyymmddhhmmss>-<rand>`, where <slot> hashes the repo (or "none"),
// so every snapshot of one repo shares a name prefix.
//
// Selection, staleness and pruning are pure functions here; SandboxManager does the boat calls.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { redactDeep } from "./redact.ts";
import type { StateStore } from "./state.ts";
import { writeStateFile } from "./state.ts";

/** One baked snapshot. Never holds a raw repo URL: `repo` is owner/name and `originHash` a hash of the URL. */
export interface SnapshotEntry {
  /** boat saved-snapshot name (the handle `from` takes). */
  name: string;
  /** boat's frozen artifact id, once the save is ready. */
  snapshotId?: string;
  /** T3 Code version installed in the snapshot. */
  t3Version: string;
  /** `owner/name` of the baked repo, or null for a base snapshot (T3 and the provider CLIs only). */
  repo: string | null;
  /** sha256 of the exact clone URL (the checkout's `origin`), so a create reuses it only with the same URL. */
  originHash?: string;
  /** Lockfile the deps were installed from (e.g. package-lock.json), if any. */
  lockfile?: string;
  /** sha256 of that lockfile at bake time. */
  lockfileHash?: string;
  /** Commit the repo was baked at. */
  headSha?: string;
  /** When the snapshot was saved (ISO). */
  createdAt: string;
  /** The (protected) bake sandbox it was saved from. */
  sourceSandboxId: string;
}

/** A create that picked a snapshot and has not finished: the snapshot is in use and never pruned. */
export interface SnapshotLease {
  name: string;
  /** Random id (not named "token": the redactor masks credential-like keys). */
  leaseId: string;
  pid: number;
  at: string;
}

/** A bake's save in flight: written before boat's `POST /saved-snapshots`, cleared once the outcome is recorded. */
export interface SnapshotSaving {
  name: string;
  /** The bake sandbox the snapshot is saved from. */
  sandboxId: string;
  /** When the save intent was written (ISO). */
  at: string;
}

export interface SnapshotCatalogData {
  entries: SnapshotEntry[];
  leases: SnapshotLease[];
  /**
   * Names whose delete is decided (prune) or that must be cleaned up (a failed save), recorded before the boat
   * DELETE is sent and dropped (with their entry) only once it succeeded; retried on every prune.
   */
  pendingDeletes: string[];
  /**
   * Saves in flight. Never leased or picked (only `entries` are). A crash between boat's save and the catalogue
   * write leaves one here; once older than the reconcile window the prune moves it to `pendingDeletes`.
   */
  saving: SnapshotSaving[];
}

export type StaleMode = "warn" | "rebake";

export interface SnapshotSettings {
  /** A snapshot older than this is stale (T3BOAT_SNAPSHOT_MAX_AGE_DAYS). */
  maxAgeDays: number;
  /** What a create does with a stale snapshot (T3BOAT_SNAPSHOT_STALE). */
  staleMode: StaleMode;
  /** Snapshots kept per key after a successful bake (T3BOAT_SNAPSHOT_KEEP). */
  keep: number;
}

/** 7 days: T3 Code and dependency updates land weekly or faster; an older snapshot mostly re-installs anyway. */
export const DEFAULT_SNAPSHOT_MAX_AGE_DAYS = 7;
export const DEFAULT_SNAPSHOT_KEEP = 2;
export const DEFAULT_STALE_MODE: StaleMode = "warn";

/**
 * T3BOAT_SNAPSHOT_MAX_AGE_DAYS (positive number, default 7), T3BOAT_SNAPSHOT_STALE (warn | rebake, default warn)
 * and T3BOAT_SNAPSHOT_KEEP (positive integer, default 2). An invalid value falls back to the default and is
 * reported through `warn` (names only, never values).
 */
export function snapshotSettings(env: NodeJS.ProcessEnv, warn: (m: string) => void = () => {}): SnapshotSettings {
  const days = env.T3BOAT_SNAPSHOT_MAX_AGE_DAYS;
  let maxAgeDays = DEFAULT_SNAPSHOT_MAX_AGE_DAYS;
  if (days !== undefined && days.trim() !== "") {
    const n = Number(days);
    if (Number.isFinite(n) && n > 0) maxAgeDays = n;
    else warn(`T3BOAT_SNAPSHOT_MAX_AGE_DAYS is not a positive number; using ${DEFAULT_SNAPSHOT_MAX_AGE_DAYS}`);
  }
  const mode = env.T3BOAT_SNAPSHOT_STALE?.trim().toLowerCase();
  let staleMode: StaleMode = DEFAULT_STALE_MODE;
  if (mode === "warn" || mode === "rebake") staleMode = mode;
  else if (mode) warn(`T3BOAT_SNAPSHOT_STALE must be warn or rebake; using ${DEFAULT_STALE_MODE}`);
  const keepRaw = env.T3BOAT_SNAPSHOT_KEEP;
  let keep = DEFAULT_SNAPSHOT_KEEP;
  if (keepRaw !== undefined && keepRaw.trim() !== "") {
    const n = Number(keepRaw);
    if (Number.isInteger(n) && n > 0) keep = n;
    else warn(`T3BOAT_SNAPSHOT_KEEP is not a positive integer; using ${DEFAULT_SNAPSHOT_KEEP}`);
  }
  return { maxAgeDays, staleMode, keep };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Hash of a clone URL, so the catalogue can match the exact origin without storing the URL. */
export const originHash = (url: string) => sha256(`origin:${url.trim()}`);

/** The pruning key ("slot") of a snapshot: its repo and origin, or "none" for a base snapshot. */
export function slotOf(e: Pick<SnapshotEntry, "repo" | "originHash">): string {
  return e.repo === null ? "none" : `${e.repo}#${e.originHash ?? ""}`;
}

/**
 * boat name for a new snapshot of `slot`: `t3b-<12 hex>-<yyyymmddhhmmss>-<12 hex random>` (matches boat's name
 * rule). The bake also never takes a name the catalogue already holds (see SandboxManager.bake).
 */
export function snapshotName(slot: string, now: number, rand: () => string = () => randomUUID().replace(/-/g, "").slice(0, 12)): string {
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `t3b-${sha256(`slot:${slot}`).slice(0, 12)}-${stamp}-${rand()}`;
}

/** boat's saved-snapshot name rule. */
export const SNAPSHOT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type SnapshotChoice =
  | { kind: "use"; entry: SnapshotEntry }
  | { kind: "stale"; entry: SnapshotEntry; ageDays: number }
  | { kind: "cold"; reason: string };

/**
 * The snapshot a create starts from: the newest entry with the local T3 version, first among those baked for
 * this repo at this exact origin, else among base snapshots. "stale" when that newest one is older than
 * `maxAgeDays`. "cold" (with why) when nothing matches: no snapshot at all, or only other T3 versions.
 */
export function pickSnapshot(
  entries: SnapshotEntry[],
  want: { t3Version: string; repo?: string; originHash?: string },
  now: number,
  maxAgeDays: number,
): SnapshotChoice {
  const newestFirst = (a: SnapshotEntry, b: SnapshotEntry) => Date.parse(b.createdAt) - Date.parse(a.createdAt);
  const valid = entries.filter((e) => Number.isFinite(Date.parse(e.createdAt)));
  const forRepo = want.repo ? valid.filter((e) => e.repo === want.repo && e.originHash === want.originHash) : [];
  const base = valid.filter((e) => e.repo === null);
  for (const group of [forRepo, base]) {
    const same = group.filter((e) => e.t3Version === want.t3Version).sort(newestFirst);
    if (!same.length) continue;
    const entry = same[0]!;
    const ageDays = (now - Date.parse(entry.createdAt)) / 86_400_000;
    return ageDays > maxAgeDays ? { kind: "stale", entry, ageDays } : { kind: "use", entry };
  }
  const other = [...forRepo, ...base].sort(newestFirst)[0];
  if (other) {
    return {
      kind: "cold",
      reason: `T3 version mismatch: the newest snapshot (${other.name}) has t3 ${other.t3Version}, local t3 is ${want.t3Version}`,
    };
  }
  return { kind: "cold", reason: want.repo ? `no snapshot for ${want.repo} or a base snapshot` : "no base snapshot" };
}

/**
 * Snapshots to prune in `slot`: all but the `keep` newest, never one in `inUse`. In-use snapshots past the
 * keep line simply stay (they are pruned by a later bake once free).
 */
export function selectPrunable(entries: SnapshotEntry[], slot: string, keep: number, inUse: Set<string>): string[] {
  // Newest first; on equal createdAt the later-appended entry counts as newer, so the newest one is never pruned.
  const group = entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => slotOf(e) === slot)
    .sort((a, b) => (Date.parse(b.e.createdAt) || 0) - (Date.parse(a.e.createdAt) || 0) || b.i - a.i)
    .map(({ e }) => e);
  return group.slice(keep).map((e) => e.name).filter((n) => !inUse.has(n));
}

/** The distinct slots of `entries`, in first-seen order. */
export function slotsOf(entries: SnapshotEntry[]): string[] {
  return [...new Set(entries.map(slotOf))];
}

/** The names within the retention limit: the `keep` newest of every slot. Pruning never deletes one of them. */
export function retainedNames(entries: SnapshotEntry[], keep: number): Set<string> {
  const out = new Set<string>();
  for (const slot of new Set(entries.map(slotOf))) {
    const pruned = new Set(selectPrunable(entries, slot, keep, new Set()));
    for (const e of entries) if (slotOf(e) === slot && !pruned.has(e.name)) out.add(e.name);
  }
  return out;
}

/** A lease that may still belong to a running create: its process is alive, or it can't be read. */
export function leaseActive(l: SnapshotLease, pidAlive: (pid: number) => boolean): boolean {
  if (typeof l?.name !== "string" || !Number.isInteger(l.pid) || l.pid <= 0) return true; // can't tell: in use
  return pidAlive(l.pid);
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** <stateDir>/snapshots.json under the "snapshots" lock (shared by every t3boat process on the state dir). */
export class SnapshotCatalog {
  readonly file: string;
  private readonly store: StateStore<any>;
  constructor(store: StateStore<any>) {
    this.store = store;
    this.file = join(store.dir, "snapshots.json");
  }

  /** The catalogue. A missing file is empty; an unreadable or malformed one throws (callers fall back). */
  read(): SnapshotCatalogData {
    if (!existsSync(this.file)) return { entries: [], leases: [], pendingDeletes: [], saving: [] };
    const raw = JSON.parse(readFileSync(this.file, "utf8"));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) throw new Error("snapshot catalogue is malformed");
    const entries = (raw.entries as unknown[]).filter(
      (e): e is SnapshotEntry =>
        !!e && typeof e === "object" && typeof (e as any).name === "string" && typeof (e as any).t3Version === "string" &&
        typeof (e as any).createdAt === "string" && ((e as any).repo === null || typeof (e as any).repo === "string"),
    );
    return {
      entries,
      leases: Array.isArray(raw.leases) ? raw.leases : [],
      pendingDeletes: Array.isArray(raw.pendingDeletes) ? raw.pendingDeletes.filter((n: unknown) => typeof n === "string") : [],
      saving: Array.isArray(raw.saving)
        ? raw.saving.filter((x: any) => !!x && typeof x === "object" && typeof x.name === "string" && typeof x.sandboxId === "string")
        : [],
    };
  }

  /** Read-modify-write under the lock; `fn` mutates the data in place and returns a result. Redacted on write. */
  update<R>(fn: (data: SnapshotCatalogData) => R): R {
    return this.store.withNamedLock("snapshots", () => {
      const data = this.read();
      const out = fn(data);
      writeStateFile(this.file, JSON.stringify(redactDeep(data), null, 2));
      return out;
    });
  }

  /** Takes a lease on `name` if it is still catalogued. Returns the lease id, or undefined if it was pruned. */
  lease(name: string): string | undefined {
    return this.update((d) => {
      if (!d.entries.some((e) => e.name === name) || d.pendingDeletes.includes(name)) return undefined;
      const leaseId = randomUUID();
      d.leases.push({ name, leaseId, pid: process.pid, at: new Date().toISOString() });
      return leaseId;
    });
  }

  release(leaseId: string): void {
    this.update((d) => {
      d.leases = d.leases.filter((l) => l.leaseId !== leaseId);
    });
  }
}

/**
 * True when every sandbox record on disk parses: pruning needs to know which snapshots running creates use,
 * and an unreadable record means it can't tell.
 */
export function allRecordsReadable(recordsDir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(recordsDir);
  } catch {
    return true; // no records yet
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(recordsDir, n), "utf8"));
      if (!r || typeof r.sandboxId !== "string") return false;
    } catch {
      return false;
    }
  }
  return true;
}

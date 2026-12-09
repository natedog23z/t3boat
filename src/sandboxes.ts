// Lifecycle of boat sandboxes that act as linked T3 Code environments:
// create → install → serve → host → pair → link → ready, then:
//   ready ──(busy / waiting on the user / unknown: TTL renewed)──> ready
//   ready ──(idle: TTL not renewed, boat's auto-stop parks it)──> parked (stopped, disk kept, no compute)
//   parked ──(GC, after T3BOAT_PARKED_GC_HOURS)──> boat DELETE, then unlink (explicit destroy: unlink, then DELETE)
// Nothing deletes a sandbox because it looks idle: idleness only stops the renewals. Deletes happen in
// the single-owner GC pass (parked long enough, or a delete already decided) and on explicit destroy.
// State is persisted (one file per sandbox, see state.ts) so a restarted MCP server still manages what it
// started, and several servers sharing one state dir see each other's sandboxes.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type BoatClient, type BoatLimit, type BoatSandbox, type BoatStopOperation, type SavedSnapshot, boatLimitOf } from "./boat.ts";
import {
  ATTENTION_ERROR,
  MAX_ATTENTION_CHECKS,
  PROJECTS_SCANNED,
  SCRIPT_DIR,
  THREAD_LIST_ERROR,
  T3_PORT,
  bakeScrubCommand,
  depsInstallCommand,
  envFile,
  healthCommand,
  installScript,
  isAwaitingInput,
  isBusyThread,
  lockfileCommand,
  mayEndWithQuestion,
  pairingCommand,
  parseGitFailure,
  parseGuardFailure,
  parseHeadSha,
  parseLockfile,
  TOOLS_MARKER,
  toolCheckCommand,
  projectSetupCommand,
  shellQuote,
  SERVE_STOPPED_MARKER,
  startServerCommand,
  stopServerCommand,
  threadAttentionCommand,
  threadListCommand,
} from "./bootstrap.ts";
import {
  CommitGuardError,
  REPO_NOT_ON_BOAT_ENV,
  repoNotOnBoatEnvMessage,
  DEFAULT_SIZE,
  boatType,
  type Size,
  displayRepo,
  ENV_NAME_RE,
  isCredentialEnvEntry,
  parseGitHubRepo,
  redactRepo,
  repoLabel,
  validateCreateInput,
} from "./guards.ts";
import { errorMessage, redact, redactDeep } from "./redact.ts";
import {
  type SnapshotEntry,
  type SnapshotSettings,
  SnapshotCatalog,
  type SnapshotCatalogData,
  allRecordsReadable,
  leaseActive,
  originHash,
  pickSnapshot,
  processAlive,
  retainedNames,
  selectPrunable,
  slotOf,
  slotsOf,
  snapshotName,
  snapshotSettings,
} from "./golden.ts";
import { type Clock, LIMIT_WAIT_MAX_MS, type StartKind, StartLimitError, StartPacer, realClock, startLimitsFromEnv } from "./pacing.ts";
import { type LockHandle, StaleWriteError, StateStore, writeStateFile } from "./state.ts";
import { type LinkAccess, LocalT3 } from "./t3local.ts";
export type { SnapshotEntry } from "./golden.ts";

export { writeStateFile } from "./state.ts";

/**
 * Lifecycle. "parked": boat stopped the sandbox (state archiving/archived, normally its TTL ran out while
 * idle); its disk is kept and the GC deletes it after the grace period. "destroying": the delete was
 * decided (explicit destroy, GC, or a failed create whose delete failed); the GC retries the idempotent
 * DELETE and unlink. Records from older versions in phase "claimed" are read back as "ready".
 */
export type Phase = "creating" | "installing" | "starting" | "linking" | "ready" | "parked" | "destroying" | "failed";

export interface ManagedSandbox {
  sandboxId: string;
  name: string;
  phase: Phase;
  createdAt: string;
  url?: string;
  environmentId?: string;
  /** `owner/name` of the cloned repo (never the raw URL). */
  repo?: string;
  workspacePath?: string;
  /** Requested branch/tag/commit. */
  ref?: string;
  /** Commit the caller pinned; the clone must be at exactly this commit. */
  expectedSha?: string;
  /** Commit actually checked out on the sandbox (`git rev-parse HEAD`). */
  headSha?: string;
  /** T3 project id of the clone on the sandbox; pass as delegate_task target.projectId. */
  projectId?: string;
  access: LinkAccess;
  /** Deprecated, kept for compatibility: accepted and stored, no effect (idle sandboxes park at their TTL). */
  idleMinutes: number;
  ttlMinutes: number;
  /** Renew the TTL even while idle (up to the ceiling). */
  keepAlive: boolean;
  lastBusyAt?: string;
  sawThread: boolean;
  error?: string;
  threads?: ThreadInfo[];
  /** When boat stops the sandbox (its auto-stop deadline), as last known. */
  expiresAt?: string;
  /** Hard ceiling on the lifetime, from createdAt; TTL extensions never go past it. */
  maxTtlMinutes?: number;
  /** Last time a tick pushed the TTL out. */
  ttlExtendedAt?: string;
  /** Set once the TTL could not be extended further (logged once). */
  ttlCeilingReached?: boolean;
  /** Last time a complete thread scan ran (the UNKNOWN ceiling counts from here). */
  scanKnownAt?: string;
  /**
   * When the current park was first observed (boat reporting the sandbox stopped after any other
   * observation); cleared when boat reports it live. See `parkObservation`.
   */
  parkedAt?: string;
  /** boat's `stoppedAt` (ms) pinned as the identity of the current park (see `parkObservation`). */
  parkStoppedAt?: number;
  /** Class of boat's last well-formed answer, so a new park is told apart from the same park seen again. */
  lastBoatState?: BoatStateClass;
  /** Never deleted by the GC; an explicit destroy needs `force` (e.g. a sandbox holding baked snapshots). */
  protected?: boolean;
  /** An explicit, forced destroy of a protected sandbox is in progress (the GC may retry it). */
  forceDestroy?: boolean;
  /**
   * Who decided the delete of a "destroying" record: the user ("explicit", may skip the park grace) or an
   * automatic path ("automatic": GC, failed-create cleanup, records from older versions), which the GC only
   * finishes once boat reports it archived and parked for the full grace of the current park.
   */
  destroyOrigin?: "explicit" | "automatic";
  /** When a GC pass committed to deleting this record (its compare-and-swap). */
  gcDeleteAt?: string;
  /** A bake sandbox (protected; never renewed, never scanned, never resumed): it only feeds a snapshot. */
  bake?: boolean;
  /** Last t3boat resume; the lifetime ceiling and setup timeouts count from here (see `lifetimeStart`). */
  resumedAt?: string;
  /** How this sandbox last booted (snapshot, cold, resume or bake), why, and how long each phase took. */
  boot?: BootInfo;
  /** Set by the state store; bumped on every write (compare-and-swap). */
  version?: number;
}

/** What one look at a sandbox's threads found. */
export interface ActivityScan {
  /** A thread is running or waits on the user. */
  busy: boolean;
  /** False when any part of the scan failed or was incomplete: then nothing proves the sandbox idle. */
  known: boolean;
}

/** Bounds (minutes) for create inputs, checked before any VM exists. */
export const MINUTE_BOUNDS = {
  ttlMinutes: [5, 24 * 60],
  maxTtlMinutes: [5, 24 * 60],
  idleMinutes: [1, 240],
} as const;

/** Throws unless every given minute value is a finite number within its bounds. */
export function validateMinutes(opts: Partial<Record<keyof typeof MINUTE_BOUNDS, unknown>>): void {
  for (const [k, [min, max]] of Object.entries(MINUTE_BOUNDS) as [keyof typeof MINUTE_BOUNDS, readonly [number, number]][]) {
    const v = opts[k];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
      throw new Error(`invalid ${k} ${JSON.stringify(redact(String(v)))}: must be a number of minutes from ${min} to ${max}`);
    }
  }
}

/** Boot timing, from the start of a create/resume/bake (before any pacing wait) to linked (or saved). */
export interface BootTiming {
  startedAt: string;
  totalMs?: number;
  /**
   * Milliseconds per phase: pacing, snapshotRestore | coldCreate | resume (boat start until ready), install,
   * t3Serve, checkout, deps, link (host + pairing + link), snapshotSave (bake).
   */
  phases: Record<string, number>;
}

export interface BootInfo {
  path: "snapshot" | "cold" | "resume" | "bake";
  /** Saved snapshot booted from (snapshot) or saved (bake). */
  snapshot?: string;
  snapshotId?: string;
  /** Why a create booted cold. */
  reason?: string;
  warnings?: string[];
  /** Snapshot boot: whether dependencies were reinstalled (the lockfile changed since the bake). */
  depsRefreshed?: boolean;
  lockfileHash?: string;
  /** A stale snapshot was rebaked first (T3BOAT_SNAPSHOT_STALE=rebake). */
  rebaked?: boolean;
  timing?: BootTiming;
}

/** `POST /sandboxes` with `from` answered 404: the snapshot is gone and no VM was created. */
class SnapshotMissingError extends Error {}

/** A compare-and-swap condition on the disk record for `update` (see `persist`). */
type WriteGuard = (cur: ManagedSandbox) => boolean;

/** A guarded write was refused: the record changed and is no longer ours (e.g. a concurrent destroy). */
export class LostClaimError extends Error {}

/** Accumulates per-phase durations for BootTiming. */
class BootTimer {
  private readonly startedMs = Date.now();
  private readonly phases: Record<string, number> = {};
  async phase<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      this.phases[name] = (this.phases[name] ?? 0) + (Date.now() - t);
    }
  }
  timing(): BootTiming {
    return { startedAt: new Date(this.startedMs).toISOString(), totalMs: Date.now() - this.startedMs, phases: { ...this.phases } };
  }
}

export interface ThreadInfo {
  threadId: string;
  title?: string;
  status: string;
  /** The thread waits on the user (pending question, user input or approval): not idle. */
  awaitingInput?: boolean;
}

export interface CreateOptions {
  repo?: string;
  ref?: string;
  /** Full 40-hex commit the clone must end up at; create fails (and deletes the VM) otherwise. */
  expectedSha?: string;
  name?: string;
  ttlMinutes?: number;
  /** Lifetime ceiling for TTL extensions while busy; capped by T3BOAT_TTL_HARD_CEILING_MINUTES. */
  maxTtlMinutes?: number;
  idleMinutes?: number;
  access?: LinkAccess;
  size?: Size;
  boatEnvironment?: string;
  env?: Record<string, string>;
  keepAlive?: boolean;
  /** Mark the sandbox protected (record field and boat label `t3boatProtected=1`): the GC never deletes it. */
  protected?: boolean;
  /** Boot from a matching baked snapshot when there is one (default true); false always boots cold. */
  snapshot?: boolean;
}

export interface BakeOptions {
  /** Repo whose dependencies to bake (allowlisted GitHub URL); omitted: a base snapshot (T3 + provider CLIs). */
  repo?: string;
  ref?: string;
  /** Commit to bake at (checked by the commit guard). */
  expectedSha?: string;
  size?: Size;
  boatEnvironment?: string;
}

type Progress = (message: string) => void;

/** The boat endpoints the manager uses; tests pass an in-process fake. */
export type BoatApi = Pick<
  BoatClient,
  | "createSandbox"
  | "getSandbox"
  | "updateSandbox"
  | "waitUntilReady"
  | "exec"
  | "execDetached"
  | "writeFile"
  | "host"
  | "listSandboxes"
  | "deleteSandbox"
  | "resumeSandbox"
  | "stopSandbox"
  | "saveSnapshot"
  | "getSavedSnapshot"
  | "deleteSavedSnapshot"
  | "setLabels"
>;

/** The local T3 operations the manager uses. */
export type LocalT3Api = Pick<LocalT3, "cli" | "home" | "linkedEnvironmentsEnabled" | "version" | "link" | "unlink" | "list">;

export interface ManagerOptions {
  t3?: LocalT3Api;
  /** State dir (records in <stateDir>/sandboxes/). Default $T3BOAT_STATE_DIR, else ~/.t3boat. */
  stateDir?: string;
  /** Provision and pair but don't link locally. Default $T3BOAT_SKIP_LINK === "1". */
  skipLink?: boolean;
  /** Env used for guards and settings. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Where setup warnings go (already redacted). Default stderr. */
  warn?: (message: string) => void;
  /** Persists one (already redacted) record file. Default: atomic write (`writeStateFile`). */
  writeState?: (file: string, json: string) => void;
  /** Reaper interval; sets the default TTL extension margin. Default $T3BOAT_REAP_INTERVAL_SECONDS, else 60. */
  reapIntervalSeconds?: number;
  /** Clock for start pacing (tests pass a fake). */
  clock?: Clock;
  /** New snapshot names for a slot (tests pass a fake to force collisions). Default `snapshotName`. */
  snapshotNamer?: (slot: string) => string;
}

const LABEL = "t3boat";
/** boat label marking a protected sandbox (see ManagedSandbox.protected). */
export const PROTECTED_LABEL = "t3boatProtected";
/** boat label of a bake sandbox. */
export const BAKE_LABEL = "t3boatBake";
/**
 * Default T3BOAT_BAKE_MAX_MINUTES: how long a bake can still be in progress. A bake sandbox is protected only
 * within this bound and until its snapshot is catalogued (see `bakeProtectionLapsed`); it is also the bake
 * sandbox's TTL, so boat stops it by itself when the bound runs out.
 */
export const DEFAULT_BAKE_MAX_MINUTES = 60;
/** After its snapshot is saved, a bake sandbox parks this soon. */
export const BAKE_PARK_SECONDS = 300;
/** Longest wait for boat to finish saving a snapshot. */
export const SNAPSHOT_SAVE_TIMEOUT_MS = 30 * 60_000;
/**
 * A save intent (`saving` in the catalogue) older than T3BOAT_BAKE_MAX_MINUTES plus this margin belongs to a bake
 * that can no longer be running (its sandbox stopped at the bound, and a save is awaited at most
 * SNAPSHOT_SAVE_TIMEOUT_MS), so the prune reconciles it. Younger ones are never touched.
 */
export const SAVING_RECONCILE_MARGIN_MS = SNAPSHOT_SAVE_TIMEOUT_MS + 15 * 60_000;
/** Phases of a sandbox being set up (by a create, bake or resume). */
const SETUP_PHASES = new Set<Phase>(["creating", "installing", "starting", "linking"]);
/** Default initial TTL: an idle sandbox parks about this long after creation (T3BOAT_TTL_MINUTES). */
export const DEFAULT_TTL_MINUTES = 30;
export const DEFAULT_TTL_CEILING_MINUTES = 480;
export const DEFAULT_TTL_STEP_MINUTES = 30;
/** Lifetime of UNKNOWN-driven renewals since the last complete scan (T3BOAT_TTL_UNKNOWN_CEILING_MINUTES). */
export const DEFAULT_UNKNOWN_CEILING_MINUTES = 90;
/** A sandbox parked this long is deleted by the GC (T3BOAT_PARKED_GC_HOURS). */
export const DEFAULT_PARKED_GC_HOURS = 24;
/** How often the GC pass runs, across all managers sharing a state dir (T3BOAT_GC_INTERVAL_MINUTES). */
export const DEFAULT_GC_INTERVAL_MINUTES = 15;
/** boat states that mean stopped (archiving: the stop is in progress). */
const PARKED_STATES = new Set(["archived", "archiving"]);
/** boat states of a live, usable sandbox (a parked record seeing one was resumed outside t3boat). */
const LIVE_STATES = new Set(["ready", "idle", "running"]);
/**
 * How long a live GC holder keeps its lock without refreshing it before another process may take it over:
 * far longer than one sandbox's GC step (one GET, one unlink, one DELETE), and the holder refreshes the
 * lock after every sandbox.
 */
export const GC_LOCK_STALE_MS = 6 * 60 * 60_000;

/** Every state boat's API reports for a sandbox. Anything else is a malformed answer. */
const BOAT_STATES = new Set([
  "provisioning",
  "provisioned",
  "starting",
  "cloning",
  "ready",
  "idle",
  "running",
  "archiving",
  "archived",
  "error",
]);

/** What the state dir remembers of boat's last well-formed answer (see ManagedSandbox.lastBoatState). */
export type BoatStateClass = "live" | "archiving" | "archived" | "other";

/** A well-formed boat answer for one sandbox (see `parseBoatSandbox`). */
export interface ParsedSandbox {
  ok: true;
  id: string;
  state: string;
  labels: Record<string, unknown>;
  /** boat's `stoppedAt` (when it last stopped), only when strictly valid (see `parseStoppedAt`). */
  stoppedAt?: number;
  info: BoatSandbox;
}

/**
 * The one strict reading of a boat sandbox, used by every lifecycle decision. `ok` only for a plain object
 * whose `id` is `expectedId`, whose `state` is one boat reports, and whose `labels` is a plain object (boat
 * always sends one, empty when none were set). Anything else (empty body, another id, an unknown state such
 * as "gone", labels missing, null or an array) is `{ ok: false }`: no state change, no delete, protected.
 */
export function parseBoatSandbox(raw: unknown, expectedId: string): ParsedSandbox | { ok: false } {
  if (!isPlainObject(raw)) return { ok: false };
  const { id, state, labels } = raw;
  if (id !== expectedId || typeof state !== "string" || !BOAT_STATES.has(state) || !isPlainObject(labels)) {
    return { ok: false };
  }
  const stoppedAt = parseStoppedAt(raw.stoppedAt);
  return { ok: true, id, state, labels, ...(stoppedAt !== undefined ? { stoppedAt } : {}), info: raw as BoatSandbox };
}

/** Strict ISO 8601 date-time with a UTC designator or offset, e.g. 2026-12-06T10:00:00Z, ...00.123+01:00. */
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
/** Clock skew tolerated between boat and this host for `stoppedAt`. */
const STOPPED_AT_SKEW_MS = 60_000;

/**
 * boat's `stoppedAt` as evidence of when the current park began: only a string that is a strict ISO 8601
 * date-time naming a real calendar instant (no rollover such as Feb 30, no 24:00, no out-of-range offset),
 * after the epoch and not in the future beyond STOPPED_AT_SKEW_MS. Returned unclamped, so the same string
 * always gives the same number. Anything else is no evidence.
 */
function parseStoppedAt(v: unknown, now = Date.now()): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = ISO_DATE_TIME.exec(v);
  if (!m) return undefined;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  const tzH = m[9] ? Number(m[9]) : 0;
  const tzM = m[10] ? Number(m[10]) : 0;
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59 || tzH > 23 || tzM > 59) {
    return undefined;
  }
  const localUtc = Date.UTC(y, mo - 1, d, h, mi, sec, ms);
  const check = new Date(localUtc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return undefined;
  const t = localUtc - (m[8] === "-" ? -1 : 1) * (tzH * 60 + tzM) * 60_000;
  if (!Number.isFinite(t) || t <= 0 || t > now + STOPPED_AT_SKEW_MS) return undefined;
  return t;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * boat's view of a sandbox: "ok" (a well-formed answer), "gone" (an actual HTTP 404, nothing else), or
 * "invalid" (any other error or a malformed answer: no lifecycle change, no delete, protected).
 */
type BoatView = ({ kind: "ok" } & Omit<ParsedSandbox, "ok">) | { kind: "gone" } | { kind: "invalid" };
/** A BoatView from the TTL step; `extended`: it already ran the TTL extension check this tick. */
type TtlView = BoatView & { extended?: boolean };

function boatStateClass(state: string): BoatStateClass {
  return LIVE_STATES.has(state) ? "live" : state === "archiving" || state === "archived" ? state : "other";
}

/** boat's `stoppedAt` as evidence for `rec`: only one from no earlier than the record's creation (less skew). */
function parkEvidence(rec: Pick<ManagedSandbox, "createdAt">, view: { stoppedAt?: number }): number | undefined {
  const created = Date.parse(rec.createdAt);
  if (view.stoppedAt === undefined || !Number.isFinite(created)) return undefined;
  return view.stoppedAt >= created - STOPPED_AT_SKEW_MS ? view.stoppedAt : undefined;
}

/**
 * Park bookkeeping for one well-formed observation, shared by the reaper and the GC: the record patch that
 * keeps `parkedAt` and `parkStoppedAt` on the current park. A park is identified by boat's exact `stoppedAt`,
 * pinned in `parkStoppedAt`. A new park (parkedAt = now) begins when boat reports the sandbox stopped and:
 * no parkedAt yet; the last observation was not of a park (live, another state, or nothing recorded); a new
 * stop started (`archiving` after `archived`); or, archived, boat's `stoppedAt` differs from the pinned one
 * (earlier or later: a resume + repark nobody observed, or a different answer). `archived` pins boat's
 * `stoppedAt` (if it is evidence, see `parkEvidence`); live and `archiving` clear the pin; live clears
 * parkedAt. Any phase, "destroying" included. Only fields that change are in the patch.
 */
function parkObservation(rec: ManagedSandbox, view: { state: string; stoppedAt?: number }, now: number): Partial<ManagedSandbox> {
  const cls = boatStateClass(view.state);
  const prior = rec.lastBoatState;
  const patch: Partial<ManagedSandbox> = {};
  if (cls !== prior) patch.lastBoatState = cls;
  const wasParked = prior === "archiving" || prior === "archived";
  const parkedAtKnown = Number.isFinite(Date.parse(rec.parkedAt ?? ""));
  if (cls === "archiving") {
    if (!parkedAtKnown || !wasParked || prior === "archived") patch.parkedAt = new Date(now).toISOString();
    if (rec.parkStoppedAt !== undefined) patch.parkStoppedAt = undefined;
  } else if (cls === "archived") {
    const ev = parkEvidence(rec, view);
    if (!parkedAtKnown || !wasParked || (ev !== undefined && ev !== rec.parkStoppedAt)) {
      patch.parkedAt = new Date(now).toISOString();
      if (ev !== rec.parkStoppedAt) patch.parkStoppedAt = ev;
    }
  } else if (cls === "live") {
    if (rec.parkedAt !== undefined) patch.parkedAt = undefined;
    if (rec.parkStoppedAt !== undefined) patch.parkStoppedAt = undefined;
  }
  return patch;
}

/**
 * How long the current park has lasted, or undefined without evidence that the age belongs to it: boat's
 * `stoppedAt` must be evidence and exactly the pinned `parkStoppedAt` (the same park), and parkedAt known.
 * The age is the shorter of the time since parkedAt (our first observation of this park) and since stoppedAt.
 */
export function currentParkAge(
  rec: Pick<ManagedSandbox, "parkedAt" | "parkStoppedAt" | "createdAt">,
  view: { stoppedAt?: number },
  now: number,
): number | undefined {
  const parkedAt = Date.parse(rec.parkedAt ?? "");
  const ev = parkEvidence(rec, view);
  if (!Number.isFinite(parkedAt) || ev === undefined || rec.parkStoppedAt === undefined || ev !== rec.parkStoppedAt) {
    return undefined;
  }
  return Math.min(now - parkedAt, now - ev);
}

/**
 * Whether a bake sandbox's protection has run out, decided from durable facts only (never from the bake process
 * finishing its cleanup): it is a bake (record field or boat's `t3boatBake` label) and either its snapshot is
 * catalogued (`catalogued`: an entry names it as the source) or it was created `maxMs` or longer ago. The
 * creation time is the earlier of the record's `createdAt` and boat's `createdAt`; with neither readable the
 * protection has run out (bounded, never forever). A sandbox that is not a bake is never affected.
 */
export function bakeProtectionLapsed(
  rec: Pick<ManagedSandbox, "bake" | "createdAt">,
  view: BoatView,
  now: number,
  maxMs: number,
  catalogued: boolean,
): boolean {
  const labels = view.kind === "ok" ? view.labels : {};
  const isBake = rec.bake === true || Object.prototype.hasOwnProperty.call(labels, BAKE_LABEL);
  if (!isBake) return false;
  if (catalogued) return true;
  const times = [Date.parse(rec.createdAt ?? ""), view.kind === "ok" ? Date.parse(String(view.info?.createdAt ?? "")) : NaN].filter(
    Number.isFinite,
  );
  if (times.length === 0) return true;
  return now - Math.min(...times) >= maxMs;
}

/** Whether `s` is protected by its record marker or boat's label in a well-formed answer. */
function isProtected(rec: Pick<ManagedSandbox, "protected">, view: { labels: Record<string, unknown> }): boolean {
  return rec.protected === true || Object.prototype.hasOwnProperty.call(view.labels, PROTECTED_LABEL);
}

/** How a delete was decided (see `mayDelete`). */
export interface DeleteMode {
  /** "automatic": GC / failed-create cleanup / older versions, held to the grace. "explicit": the user's destroy. */
  origin: "explicit" | "automatic";
  /** Explicit only: delete even a protected sandbox. */
  force?: boolean;
  /** The park grace in ms (automatic only). */
  graceMs: number;
  /** Explicit destroy in the foreground: any boat state (the user asked to delete a running sandbox). */
  anyState?: boolean;
  /** A bake sandbox whose protection ran out (`bakeProtectionLapsed`): its marker and label no longer protect it. */
  bakeLapsed?: boolean;
}

/**
 * The one delete predicate. The GC calls it on its decision and again on the final read right before the
 * DELETE (both must pass); explicit destroy calls it with the grace skipped (origin "explicit"), where
 * `force` overrides protection. Needs a well-formed answer; boat reporting `archived` (unless `anyState`);
 * not protected (record marker or label) unless forced; and for an automatic delete, the current park at
 * least the grace old. Returns why not, or undefined when the delete may go ahead.
 */
export function mayDelete(
  rec: Pick<ManagedSandbox, "protected" | "parkedAt" | "parkStoppedAt" | "createdAt">,
  view: BoatView,
  now: number,
  mode: DeleteMode,
): string | undefined {
  if (view.kind !== "ok") return view.kind === "gone" ? "boat no longer has it" : "boat's answer was missing or malformed";
  if (!mode.anyState && view.state !== "archived") return `boat reports it ${view.state}, not archived`;
  if (!(mode.origin === "explicit" && mode.force) && !mode.bakeLapsed && isProtected(rec, view)) return "it is protected";
  if (mode.origin === "automatic") {
    const age = currentParkAge(rec, view, now);
    if (age === undefined) return "no evidence that this is the same park as pinned (boat's stoppedAt missing, invalid or changed)";
    if (age < mode.graceMs) return `parked ${(age / 3_600_000).toFixed(1)} h, under the grace`;
  }
  return undefined;
}

/** A record still mid-setup after this long has lost its creator. */
const STUCK_SETUP_MS = 30 * 60_000;
/** How long `park` waits for boat to report the sandbox stopped (`archived`) after the stop call. */
export const PARK_WAIT_MS = 10 * 60_000;
/** How often `park` reads boat while the stop runs. */
export const PARK_POLL_MS = 2_000;
/** boat's stop states that mean the stop was refused or ended without stopping the sandbox. */
const STOP_REFUSED = new Set(["failing", "failed", "superseded"]);

/** One line naming a full boat limit: its kind, code, window, limit and cause (what boat sent). */
function describeLimit(l: BoatLimit): string {
  const parts = [l.code, l.window ? `per-${l.window} window` : "", l.limit !== undefined ? `limit ${l.limit}` : "", l.cause ? `cause ${l.cause}` : ""];
  return `${l.kind} limit full (${parts.filter(Boolean).join(", ")})`;
}

/** boat's stop operation on a sandbox (`stop`), when it carries one. */
function stopOf(info: unknown): BoatStopOperation | undefined {
  const op = (info as { stop?: unknown } | undefined)?.stop;
  return op && typeof op === "object" && !Array.isArray(op) ? (op as BoatStopOperation) : undefined;
}

/** A positive finite number from an env string, else undefined. */
const envNumber = (v: string | undefined) => {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A progress callback that redacts and never throws (progress is advisory). */
const safeProgress = (report: Progress): Progress => (m) => {
  try {
    report(redact(m));
  } catch {
    // ignore
  }
};
const warn = (msg: string) => {
  try {
    process.stderr.write(`[t3boat] ${redact(msg)}\n`);
  } catch {
    // nothing left to report to
  }
};

export const FORWARD_ENV_WARNING =
  "T3BOAT_FORWARD_ENV is set but ignored: t3boat no longer forwards local env vars or credentials to sandboxes. " +
  "Agents on a sandbox get AI credentials from boat's AI credentials proxy (dashboard: Agents & Proxying; `boat ai proxy on`) " +
  "or the boat environment. Unset T3BOAT_FORWARD_ENV; run `t3boat doctor` to check the setup.";

/**
 * `env` without credential-like names, secret-shaped values or invalid names (see `isCredentialEnvEntry`).
 * A backstop: `validateCreateInput` already rejects such input before any boat call.
 */
function withoutCredentials(env: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env ?? {}).filter(([k, v]) => typeof v === "string" && ENV_NAME_RE.test(k) && !isCredentialEnvEntry(k, v)),
  );
}

/**
 * A record with every string redacted and `repo` in display form (owner/name for GitHub), migrated from
 * older versions: the idle-claim machinery is gone, so "claimed" goes back to "ready" (nothing was sent to
 * boat for a claim) and stale claim fields are dropped; "destroying" stays, as an automatic decision.
 */
function sanitizeRecord(s: ManagedSandbox): ManagedSandbox {
  const clean = redactDeep(s) as ManagedSandbox & { reapClaim?: unknown };
  if (clean.repo !== undefined) clean.repo = displayRepo(clean.repo);
  if ((clean.phase as string) === "claimed") clean.phase = "ready";
  delete clean.reapClaim;
  // A delete decided by an older version (its automatic reaper) is automatic: it gets the grace check.
  if (clean.phase === "destroying" && clean.destroyOrigin !== "explicit") clean.destroyOrigin = "automatic";
  return clean;
}

/**
 * Repo URL → directory name, e.g. git@github.com:a/b.git → b. For a GitHub URL it is the parsed repo name
 * (`.git` suffix and trailing slash dropped in any letter case), the directory Boat pre-clones into. The name's
 * own case is kept: the checkout path is case-sensitive, so pass the repo name in its real case.
 */
const repoDirName = (repo: string) =>
  parseGitHubRepo(repo)?.name ?? (repo.replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).pop() || "workspace");

/** One parsed `t3 thread list` result (see `threadListCommand`). */
interface Listing {
  known: boolean;
  /** The same threadId came back with different rows (one project listed twice disagreed): busy. */
  conflict: boolean;
  rows: Record<string, unknown>[];
  threads: ThreadInfo[];
  /** Completed, unsettled threads that may have ended with a plain-text question. */
  candidates: Record<string, unknown>[];
}

/**
 * Reads a thread listing. Not `known` when any row is an error or malformed, the project count is missing
 * (truncated output), or no project was found on a sandbox that must have one. Throws on a non-array.
 */
function readListing(s: ManagedSandbox, parsed: unknown): Listing {
  if (!Array.isArray(parsed)) throw new Error("thread list did not return a JSON array");
  let known = true;
  let conflict = false;
  let projects: number | undefined;
  const rows: Record<string, unknown>[] = [];
  const seen = new Map<string, Record<string, unknown>>();
  for (const t of parsed as any[]) {
    if (t && typeof t === "object" && typeof t[PROJECTS_SCANNED] === "number" && t.threadId === undefined) {
      projects = t[PROJECTS_SCANNED];
      continue;
    }
    if (!t || typeof t !== "object" || t[THREAD_LIST_ERROR] === true || typeof t.threadId !== "string" || t.status == null) {
      known = false;
      continue;
    }
    // Never let order pick between two rows for one thread: any second row for a threadId (the merge
    // only keeps rows that differ) is a conflict, and the busiest row is the one kept.
    const prev = seen.get(t.threadId);
    if (prev) {
      conflict = true;
      if (activityRank(t) > activityRank(prev)) rows[rows.indexOf(prev)] = t;
      seen.set(t.threadId, activityRank(t) > activityRank(prev) ? t : prev);
      continue;
    }
    seen.set(t.threadId, t);
    rows.push(t);
  }
  // Missing count: truncated output. Zero projects where there must be one: discovery did not work.
  if (projects === undefined) known = false;
  else if (projects === 0 && (s.workspacePath || s.projectId || s.sawThread || (s.threads?.length ?? 0) > 0)) known = false;
  const threads: ThreadInfo[] = rows.map((t) => ({
    threadId: String(t.threadId),
    ...(typeof t.title === "string" ? { title: t.title } : {}),
    status: String(t.status),
    ...(isAwaitingInput(t) ? { awaitingInput: true } : {}),
  }));
  const candidates = rows.filter((t) => !isBusyThread(t) && !isAwaitingInput(t) && mayEndWithQuestion(t));
  return { known, conflict, rows, threads, candidates };
}

/** 2 = busy, 1 = waits on the user, 0 = neither. */
function activityRank(t: Record<string, unknown>): number {
  return isBusyThread(t) ? 2 : isAwaitingInput(t) ? 1 : 0;
}

/**
 * Applies the question check (`threadAttentionCommand` rows, one JSON object per line; `undefined` = the
 * check failed or was skipped) to a listing. A turn that ended with a plain-text question is listed as
 * "completed", so every candidate must be checked successfully and still be the same idle thread, or the
 * scan is not proof of idleness.
 */
function checkAttention(listing: Listing, lines: string[] | undefined): ActivityScan & { threads: ThreadInfo[] } {
  let known = listing.known;
  let changed = false;
  const { candidates, threads } = listing;
  if (candidates.length && lines === undefined) known = false;
  else if (candidates.length) {
    const checked = new Set<string>();
    for (const line of lines!) {
      if (!line.trim()) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        known = false;
        continue;
      }
      if (typeof row?.threadId !== "string" || row[ATTENTION_ERROR] === true) continue;
      const listed = candidates.find((t) => t.threadId === row.threadId);
      const t = threads.find((x) => x.threadId === row.threadId);
      if (!listed || !t) continue;
      checked.add(row.threadId);
      // The thread moved on since the list snapshot (resumed, new run, updated): not proof of idleness.
      const same =
        row.status === listed.status &&
        (listed.latestRunId === undefined || row.latestRunId === undefined || row.latestRunId === listed.latestRunId) &&
        (listed.updatedAt === undefined || row.updatedAt === undefined || row.updatedAt === listed.updatedAt) &&
        (row.activeRunId === undefined || row.activeRunId === null);
      if (!same) {
        changed = true;
        if (typeof row.status === "string") t.status = row.status;
      }
      if (isBusyThread(row) || isAwaitingInput(row)) t.awaitingInput ||= isAwaitingInput(row);
      if (row.endedWithQuestion === true || Number(row.pendingRequestCount) > 0) t.awaitingInput = true;
    }
    if (candidates.some((c) => !checked.has(String(c.threadId)))) known = false;
  }
  const busy = listing.conflict || changed || threads.some((t) => isBusyThread(t) || t.awaitingInput === true);
  return { busy, known, threads };
}


/** Makes `target` hold exactly `src`'s fields (same object identity, stale fields removed). */
function replaceContents<T extends object>(target: T, src: T): T {
  for (const k of Object.keys(target)) if (!(k in src)) delete (target as Record<string, unknown>)[k];
  return Object.assign(target, src);
}

export class SandboxManager {
  readonly boat: BoatApi;
  readonly t3: LocalT3Api;
  private readonly store: StateStore<ManagedSandbox>;
  /** Test switch: provision the VM and create a pairing code, but don't link it locally. */
  private readonly skipLink: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private sandboxes = new Map<string, ManagedSandbox>();
  /**
   * Sandboxes this process created whose first state write failed: kept in memory so this process still
   * cleans them up. Only a record that was never on disk can be retried; a failed write never re-creates
   * a record that was deleted (tombstoned) or that exists elsewhere.
   */
  private readonly pendingCreate = new Set<string>();
  /** Sandboxes whose scan work is running; a tick skips them. */
  private readonly inFlight = new Set<string>();
  /** Sandboxes whose TTL step is running. */
  private readonly ttlInFlight = new Set<string>();
  /** What this process's last scan of each sandbox found, and when. */
  private readonly lastScan = new Map<string, { busy: boolean; known: boolean; at: number }>();
  /** Paces sandbox starts to boat's per-minute/hour/day limits (shared through the state dir). */
  readonly pacer: StartPacer;
  /** Baked snapshots (<stateDir>/snapshots.json). */
  readonly catalog: SnapshotCatalog;
  /** T3BOAT_SNAPSHOT_MAX_AGE_DAYS / _STALE / _KEEP. */
  readonly snapshots: SnapshotSettings;
  /** T3BOAT_BAKE_MAX_MINUTES: the bound on a bake sandbox's protection (and its TTL). */
  readonly bakeMaxMinutes: number;
  private readonly snapshotNamer: (slot: string) => string;
  private readonly clock: Clock;
  /** Extend the TTL when less than this is left. */
  readonly ttlMarginMinutes: number;
  /** How far one extension pushes the deadline (from now). */
  readonly ttlStepMinutes: number;
  /** No sandbox lives longer than this from creation through extensions. */
  readonly ttlCeilingMinutes: number;
  /** Default initial TTL. */
  readonly ttlDefaultMinutes: number;
  /** UNKNOWN-driven renewals stop this long after the last complete scan. */
  readonly unknownCeilingMinutes: number;
  /** Parked this long: the GC deletes it. */
  readonly parkedGcHours: number;
  /** Minimum time between two GC passes (all managers on the state dir together). */
  readonly gcIntervalMinutes: number;

  constructor(boat: BoatApi, opts: ManagerOptions = {}) {
    this.boat = boat;
    this.env = opts.env ?? process.env;
    this.t3 = opts.t3 ?? new LocalT3();
    const stateDir = opts.stateDir ?? this.env.T3BOAT_STATE_DIR ?? join(homedir(), ".t3boat");
    this.store = new StateStore<ManagedSandbox>(stateDir, opts.writeState ?? writeStateFile);
    this.skipLink = opts.skipLink ?? this.env.T3BOAT_SKIP_LINK === "1";
    this.clock = opts.clock ?? realClock;
    this.pacer = new StartPacer(this.store, startLimitsFromEnv(this.env), this.clock);
    this.catalog = new SnapshotCatalog(this.store);
    this.snapshots = snapshotSettings(this.env, opts.warn ?? warn);
    this.snapshotNamer = opts.snapshotNamer ?? ((slot) => snapshotName(slot, Date.now()));
    this.bakeMaxMinutes = envNumber(this.env.T3BOAT_BAKE_MAX_MINUTES) ?? DEFAULT_BAKE_MAX_MINUTES;
    const intervalSeconds = opts.reapIntervalSeconds ?? envNumber(this.env.T3BOAT_REAP_INTERVAL_SECONDS) ?? 60;
    this.ttlMarginMinutes = envNumber(this.env.T3BOAT_TTL_EXTEND_MARGIN_MINUTES) ?? Math.max(10, (2 * intervalSeconds) / 60);
    // A step no larger than the margin would extend on every tick.
    this.ttlStepMinutes = Math.max(envNumber(this.env.T3BOAT_TTL_EXTEND_STEP_MINUTES) ?? DEFAULT_TTL_STEP_MINUTES, this.ttlMarginMinutes + 1);
    this.ttlCeilingMinutes = envNumber(this.env.T3BOAT_TTL_HARD_CEILING_MINUTES) ?? DEFAULT_TTL_CEILING_MINUTES;
    this.ttlDefaultMinutes = envNumber(this.env.T3BOAT_TTL_MINUTES) ?? DEFAULT_TTL_MINUTES;
    this.unknownCeilingMinutes = envNumber(this.env.T3BOAT_TTL_UNKNOWN_CEILING_MINUTES) ?? DEFAULT_UNKNOWN_CEILING_MINUTES;
    this.parkedGcHours = envNumber(this.env.T3BOAT_PARKED_GC_HOURS) ?? DEFAULT_PARKED_GC_HOURS;
    this.gcIntervalMinutes = envNumber(this.env.T3BOAT_GC_INTERVAL_MINUTES) ?? DEFAULT_GC_INTERVAL_MINUTES;
    if (this.env.T3BOAT_FORWARD_ENV !== undefined) {
      // Name only: the variable's value (and the vars it lists) are never read or printed.
      (opts.warn ?? warn)(FORWARD_ENV_WARNING);
    }
    try {
      // Records written before the credential guard may hold raw (credential-bearing) URLs.
      this.store.migrateLegacy(sanitizeRecord);
    } catch (e) {
      warn(`could not migrate legacy state.json: ${errorMessage(e)}`);
    }
    this.reload();
  }

  /**
   * Re-reads every record from disk (other managers may have created, changed or deleted some).
   * In-memory objects are updated in place, so references held by running operations stay valid.
   */
  private reload() {
    const next = new Map<string, ManagedSandbox>();
    for (const raw of this.store.readAll()) {
      let clean = sanitizeRecord(raw);
      if (JSON.stringify(clean) !== JSON.stringify(raw)) {
        try {
          const r = this.store.mutate(clean.sandboxId, (cur) => (cur ? sanitizeRecord(cur) : undefined));
          if (r.record) clean = r.record;
        } catch (e) {
          warn(`could not rewrite state for ${clean.sandboxId}: ${errorMessage(e)}`);
        }
      }
      const mine = this.sandboxes.get(clean.sandboxId);
      // The disk record replaces our copy (fields removed on disk go too).
      next.set(clean.sandboxId, mine ? replaceContents(mine, clean) : clean);
    }
    for (const id of this.pendingCreate) {
      const mine = this.sandboxes.get(id);
      if (!mine || next.has(id)) continue;
      if (this.store.isDeleted(id)) this.pendingCreate.delete(id);
      else next.set(id, mine);
    }
    this.sandboxes = next;
  }

  /**
   * Merges `patch` (redacted) into the current record on disk (compare-and-swap under its lock, which
   * bumps the version). Only `patch` is written over the disk record: this process's in-memory copy may be
   * stale and never leaks into the write. A record that is gone
   * or tombstoned is never written back (it is dropped here too), except the first write of a sandbox this
   * process created. Throws on write errors and StaleWriteError; `s` holds the patch in memory either way.
   */
  private persist(s: ManagedSandbox, patch: Partial<ManagedSandbox>, create = false, guard?: WriteGuard) {
    const clean = redactDeep(patch);
    const id = s.sandboxId;
    Object.assign(s, clean);
    let r;
    let refused = false;
    try {
      r = this.store.mutate(id, (cur) => {
        if (cur && guard && !guard(cur)) {
          refused = true;
          return undefined;
        }
        if (cur) return sanitizeRecord({ ...cur, ...clean } as ManagedSandbox);
        if (!create && !this.pendingCreate.has(id)) return undefined;
        // First write of a record this process is creating: our copy is the record.
        const { version: _v, ...mine } = s;
        return sanitizeRecord({ ...mine, ...clean } as ManagedSandbox);
      });
    } catch (e) {
      if (create && !(e instanceof StaleWriteError)) {
        this.pendingCreate.add(id);
        this.sandboxes.set(id, s);
      }
      throw e;
    }
    if (refused) {
      // The guard's claim is gone: someone else owns the record now. Our copy follows the disk again.
      if (r.record) replaceContents(s, r.record);
      throw new LostClaimError(`${s.name} changed meanwhile (another manager acted on it); not written`);
    }
    if (r.written) {
      this.pendingCreate.delete(id);
      replaceContents(s, r.record!);
      this.sandboxes.set(id, s);
    } else if (r.deleted || !r.record) {
      // deleted by another manager: forget it here as well
      this.pendingCreate.delete(id);
      this.sandboxes.delete(id);
    }
  }

  /**
   * Applies `patch` (redacted) and saves. Throws on state write errors. With `guard`, the write is a
   * compare-and-swap on the disk record: if `guard` refuses it, nothing is written and LostClaimError is thrown.
   */
  update(s: ManagedSandbox, patch: Partial<ManagedSandbox>, guard?: WriteGuard) {
    this.persist(s, patch, false, guard);
  }

  /** `update` that never throws (cleanup paths). */
  private tryUpdate(s: ManagedSandbox, patch: Partial<ManagedSandbox>) {
    try {
      this.persist(s, patch);
    } catch (e) {
      warn(`could not write state: ${errorMessage(e)}`);
    }
  }

  /** Deletes a record for good (tombstone, so nothing re-creates it). Never throws (cleanup paths). */
  private forget(s: ManagedSandbox) {
    this.sandboxes.delete(s.sandboxId);
    this.pendingCreate.delete(s.sandboxId);
    try {
      this.store.remove(s.sandboxId);
    } catch (e) {
      warn(`could not remove state for ${s.sandboxId}: ${errorMessage(e)}`);
    }
  }

  /** Every sandbox in the shared state dir (re-read from disk). */
  list(): ManagedSandbox[] {
    this.reload();
    return [...this.sandboxes.values()];
  }

  find(idOrEnv: string): ManagedSandbox | undefined {
    const all = this.list();
    return this.sandboxes.get(idOrEnv) ?? all.find((s) => s.environmentId === idOrEnv || s.name === idOrEnv);
  }

  /** Lifetime ceiling for `s` in minutes from createdAt: its maxTtlMinutes, capped by the env ceiling. */
  ceilingMinutes(s: Pick<ManagedSandbox, "maxTtlMinutes">): number {
    const own = Number.isFinite(s.maxTtlMinutes) && s.maxTtlMinutes! > 0 ? s.maxTtlMinutes! : this.ttlCeilingMinutes;
    return Math.min(own, this.ttlCeilingMinutes);
  }

  async preflight(): Promise<void> {
    if (!this.skipLink && !this.t3.linkedEnvironmentsEnabled()) {
      throw new Error(
        `Linked environments are off in ${this.t3.home}/userdata/settings.json. ` +
          `Turn on the Linked environments beta in T3 Code settings ("linkedEnvironmentsEnabled": true) and retry.`,
      );
    }
  }

  async create(opts: CreateOptions, report: Progress = () => {}): Promise<ManagedSandbox> {
    // Progress is advisory: a throwing callback must never skip cleanup or replace a real error.
    const progress = safeProgress(report);
    // Owner allowlist, ref/sha syntax, size cap and minute values: all checked before any VM exists.
    validateCreateInput(opts, this.env);
    validateMinutes(opts);
    if (opts.expectedSha) opts = { ...opts, expectedSha: opts.expectedSha.toLowerCase() };
    await this.preflight();
    const timer = new BootTimer();
    // Match the local client's version so both ends speak the same protocol.
    const t3Version = this.env.T3BOAT_T3_VERSION ?? (await this.t3.version());
    const choice = await this.chooseSnapshot(opts, t3Version, progress);
    try {
      const warnings = choice.warnings.length ? { warnings: choice.warnings } : {};
      const entry = choice.entry;
      const boot: BootInfo = entry
        ? {
            path: "snapshot",
            snapshot: entry.name,
            ...(entry.snapshotId ? { snapshotId: entry.snapshotId } : {}),
            ...(choice.rebaked ? { rebaked: true } : {}),
            ...warnings,
          }
        : { path: "cold", reason: choice.reason ?? "no snapshot", ...warnings };
      progress(
        entry
          ? `booting from snapshot ${entry.name} (t3 ${entry.t3Version}, ${entry.repo ?? "base"}, baked ${entry.createdAt})`
          : `cold boot: ${boot.reason}`,
      );
      const opts2 = opts;
      const run = (b: BootInfo, from: SnapshotEntry | undefined) =>
        this.launch("create", opts2, { from: from?.name, record: { boot: b } }, progress, timer, async (s, env) => {
          if (from) await this.provisionFromSnapshot(s, opts2, env, from, b, progress, timer);
          else await this.provisionCold(s, opts2, env, t3Version, progress, timer);
          this.update(s, { boot: { ...b, timing: timer.timing() } });
        });
      try {
        return await run(boot, entry);
      } catch (e) {
        // boat lost the snapshot between our check and the create: no VM exists yet, so boot cold instead.
        if (!(entry && e instanceof SnapshotMissingError)) throw e;
        const reason = `snapshot ${entry.name} vanished before the create (${errorMessage(e)})`;
        progress(`cold boot: ${reason}`);
        return await run({ path: "cold", reason, ...warnings }, undefined);
      }
    } finally {
      if (choice.lease) {
        try {
          this.catalog.release(choice.lease);
        } catch (e) {
          warn(`could not release the lease on snapshot ${choice.entry?.name}: ${errorMessage(e)}`);
        }
      }
    }
  }

  /**
   * Which snapshot (if any) a create boots from, and why not when it boots cold. The chosen snapshot is
   * leased (so no prune removes it while this create runs) and verified ready on boat. A stale one is
   * either skipped with a warning (T3BOAT_SNAPSHOT_STALE=warn) or rebaked first (rebake).
   */
  private async chooseSnapshot(
    opts: CreateOptions,
    t3Version: string,
    progress: Progress,
  ): Promise<{ entry?: SnapshotEntry; lease?: string; reason?: string; warnings: string[]; rebaked?: boolean }> {
    const warnings: string[] = [];
    const cold = (reason: string) => ({ reason, warnings });
    const warning = (w: string) => {
      const msg = `WARNING: ${w}`;
      progress(msg);
      warnings.push(redact(msg));
    };
    if (opts.snapshot === false) return cold("snapshots are off for this create (snapshot: false)");
    let entries: SnapshotEntry[];
    try {
      const data = this.catalog.read();
      // A name pending deletion is never booted from.
      entries = data.entries.filter((e) => !data.pendingDeletes.includes(e.name));
    } catch (e) {
      return cold(`the snapshot catalogue is unreadable (${errorMessage(e)})`);
    }
    const want = {
      t3Version,
      ...(opts.repo ? { repo: repoLabel(opts.repo), originHash: originHash(opts.repo) } : {}),
    };
    const choice = pickSnapshot(entries, want, Date.now(), this.snapshots.maxAgeDays);
    if (choice.kind === "cold") return cold(choice.reason);
    let entry = choice.entry;
    let rebaked = false;
    if (choice.kind === "stale") {
      const msg =
        `snapshot ${entry.name} is ${choice.ageDays.toFixed(1)} days old ` +
        `(over T3BOAT_SNAPSHOT_MAX_AGE_DAYS=${this.snapshots.maxAgeDays})`;
      if (this.snapshots.staleMode === "warn") {
        warning(`${msg}; booting cold instead (run \`t3boat bake\`, or set T3BOAT_SNAPSHOT_STALE=rebake)`);
        return cold(`stale snapshot: ${msg}`);
      }
      progress(`${msg}; rebaking it first (T3BOAT_SNAPSHOT_STALE=rebake)`);
      try {
        const baked = await this.bake(
          {
            ...(entry.repo !== null && opts.repo ? { repo: opts.repo, ref: opts.ref, expectedSha: opts.expectedSha } : {}),
            size: opts.size,
            boatEnvironment: opts.boatEnvironment,
          },
          (m) => progress(`rebake: ${m}`),
        );
        entry = baked.snapshot;
        rebaked = true;
      } catch (e) {
        warning(`rebaking the stale snapshot failed (${errorMessage(e)}); booting cold instead`);
        return cold(`stale snapshot (${msg}) and the rebake failed`);
      }
    }
    let lease: string | undefined;
    try {
      lease = this.catalog.lease(entry.name);
    } catch (e) {
      return cold(`could not lease snapshot ${entry.name} (${errorMessage(e)})`);
    }
    if (!lease) return cold(`snapshot ${entry.name} was pruned meanwhile`);
    const release = () => {
      try {
        this.catalog.release(lease!);
      } catch {
        // a leftover lease of a live pid only delays a prune
      }
    };
    let saved: SavedSnapshot;
    try {
      saved = await this.boat.getSavedSnapshot(entry.name);
    } catch (e: any) {
      release();
      if (e?.status === 404) {
        try {
          this.catalog.update((d) => {
            d.entries = d.entries.filter((x) => x.name !== entry.name);
          });
        } catch {
          // dropped next time
        }
        return cold(`snapshot ${entry.name} no longer exists on boat`);
      }
      return cold(`could not verify snapshot ${entry.name} on boat (${errorMessage(e)})`);
    }
    if (saved?.status !== "ready") {
      release();
      return cold(`snapshot ${entry.name} is ${redact(String(saved?.status))} on boat, not ready`);
    }
    const snapshotId = typeof saved.snapshotId === "string" ? saved.snapshotId : entry.snapshotId;
    return { entry: { ...entry, ...(snapshotId ? { snapshotId } : {}) }, lease, warnings, ...(rebaked ? { rebaked } : {}) };
  }

  /**
   * One VM's start and setup, shared by create and bake: start pacing, boat create (from a snapshot when
   * `from` is set), the record, `provision`, and on any failure the slice-1 cleanup: the boat DELETE first
   * (always for a commit-guard failure), then the redacted error, notifications and state.
   */
  private async launch(
    kind: StartKind,
    opts: CreateOptions,
    extra: { from?: string; record?: Partial<ManagedSandbox> },
    progress: Progress,
    timer: BootTimer,
    provision: (s: ManagedSandbox, env: Record<string, string>) => Promise<void>,
  ): Promise<ManagedSandbox> {
    const ceiling = this.ceilingMinutes({ maxTtlMinutes: opts.maxTtlMinutes });
    // The initial TTL never exceeds the ceiling either.
    const ttlMinutes = Math.min(opts.ttlMinutes ?? this.ttlDefaultMinutes, ceiling);
    const name = opts.name ?? `t3boat-${randomUUID().slice(0, 8)}`;
    if (opts.ttlMinutes !== undefined && ttlMinutes < opts.ttlMinutes) {
      progress(`ttlMinutes ${opts.ttlMinutes} exceeds the ${ceiling} min ceiling; using ${ttlMinutes}`);
    }

    progress(`creating boat sandbox ${name}`);
    // Local credentials never reach the VM: T3BOAT_FORWARD_ENV is ignored (see the constructor) and
    // credential-like keys in opts.env were rejected by validateCreateInput. Strip again as a backstop.
    const env = withoutCredentials(opts.env);
    // Everything that can fail is computed before the VM exists. The lifetime is measured from just
    // before the create call that succeeded (after any wait), so boat's creation time is never earlier than
    // createdAt. Start pacing waits at most LIMIT_WAIT_MAX_MS (reported as progress), else fails with the time.
    await timer.phase("pacing", () => this.pacer.acquire(kind, progress));
    let createdMs = Date.now();
    const restore = extra.from ? "snapshotRestore" : "coldCreate";
    const unprotectedLabels: Record<string, string> = {
      [LABEL]: "1",
      t3boatName: name,
      ...(kind === "bake" ? { [BAKE_LABEL]: "1" } : {}),
    };
    // A full boat limit: one wait (at most LIMIT_WAIT_MAX_MS) and one retry, else fail with boat's nextStartAt.
    // Each try has its own idempotency key: a refused start created nothing.
    const created = await timer.phase(restore, () =>
      this.startWithLimits(kind, name, progress, () => {
        createdMs = Date.now();
        return this.boat
          .createSandbox({
            name,
            ttlSeconds: Math.floor(ttlMinutes * 60),
            labels: { ...unprotectedLabels, ...(opts.protected ? { [PROTECTED_LABEL]: "1" } : {}) },
            idempotencyKey: randomUUID(),
            ...(Object.keys(env).length ? { env } : {}),
            // Always explicit, so the size cap never depends on boat's default machine type.
            type: boatType((opts.size ?? DEFAULT_SIZE) as Size),
            ...(opts.boatEnvironment ? { environment: opts.boatEnvironment } : {}),
            ...(extra.from ? { from: extra.from } : {}),
          })
          .catch((e: any) => {
            // Nothing was created: a missing snapshot lets the caller fall back to a cold boot.
            if (extra.from && e?.status === 404) throw new SnapshotMissingError(errorMessage(e));
            throw e;
          });
      }),
    );
    const base: Omit<ManagedSandbox, "sandboxId"> = {
      name,
      phase: "creating",
      createdAt: new Date(createdMs).toISOString(),
      expiresAt: new Date(createdMs + ttlMinutes * 60_000).toISOString(),
      ...(opts.repo ? { repo: repoLabel(opts.repo) } : {}),
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.expectedSha ? { expectedSha: opts.expectedSha } : {}),
      access: opts.access ?? "full-access",
      idleMinutes: opts.idleMinutes ?? 10,
      ttlMinutes,
      maxTtlMinutes: ceiling,
      keepAlive: opts.keepAlive ?? false,
      sawThread: false,
      ...(opts.protected ? { protected: true } : {}),
      ...extra.record,
    };
    const s: ManagedSandbox = { ...base, sandboxId: created.id };
    // From here on a VM exists: every failure (including state writes) goes through cleanup below.
    try {
      this.sandboxes.set(s.sandboxId, s);
      this.persist(s, {}, true);
      await timer.phase(restore, () => this.boat.waitUntilReady(s.sandboxId));
      await provision(s, env);
      return s;
    } catch (caught) {
      // A commit-guard failure always deletes the VM: it must never be used at the wrong commit.
      let keep = this.env.T3BOAT_KEEP_FAILED === "1" && !(caught instanceof CommitGuardError);
      // A failed bake must never stay protected: kept for debugging, it first loses the protected label so
      // normal park + GC reclaim it. If the label can't be dropped, it is deleted after all.
      let unprotected = false;
      if (keep && s.bake) {
        try {
          await this.boat.setLabels(s.sandboxId, unprotectedLabels);
          unprotected = true;
        } catch {
          keep = false;
        }
      }
      // 1. The boat delete comes first: no state write and no callback runs before it.
      let deleteFailed = false;
      let deleteError: unknown;
      if (!keep) {
        try {
          await this.boat.deleteSandbox(s.sandboxId);
        } catch (d) {
          deleteFailed = true;
          deleteError = d;
        }
      }
      // 2. Then the (redacted) error, notifications and state. None of this may throw or replace `err`.
      const err = caught instanceof Error ? caught : new Error(String(caught));
      try {
        // Output from the VM or boat can echo URLs or tokens.
        err.message = redactRepo(err.message, opts.repo);
      } catch {
        // keep the message as is
      }
      const say = progress; // already non-throwing
      if (keep) {
        say(`setup failed, keeping sandbox ${s.sandboxId} for debugging (it parks at its TTL; the GC deletes it later)`);
        this.tryUpdate(s, { phase: "failed", error: err.message, ...(unprotected ? { protected: undefined } : {}) });
      } else if (deleteFailed) {
        // A failed bake's delete failed: drop its protection too (best effort), so even if boat later reports
        // it live (which voids the decided delete) normal park + GC still reclaim it.
        if (s.bake) {
          try {
            await this.boat.setLabels(s.sandboxId, unprotectedLabels);
            unprotected = true;
          } catch {
            // the forced, explicit delete below still lets the GC finish it once archived
          }
        }
        err.message += `\n(also: deleting sandbox ${s.sandboxId} failed: ${errorMessage(deleteError)}; the GC retries)`;
        say(`setup failed, deleting sandbox ${s.sandboxId} failed too`);
        // The delete was decided: "destroying" makes the GC retry it. A failed bake carries the protected
        // label, so its decided delete is forced (it holds no snapshot: none was catalogued from it).
        this.tryUpdate(s, {
          phase: "destroying",
          error: err.message,
          ...(s.bake ? { destroyOrigin: "explicit", forceDestroy: true } : { destroyOrigin: "automatic" }),
          ...(unprotected ? { protected: undefined } : {}),
        });
      } else {
        say(`setup failed, sandbox deleted: ${err.message}`);
        let unlinked = true;
        if (s.environmentId) {
          try {
            await this.t3.unlink(s.environmentId);
          } catch (u) {
            unlinked = false;
            say(`unlinking ${s.environmentId} failed (the GC retries): ${errorMessage(u)}`);
          }
        }
        if (unlinked) {
          this.forget(s);
        } else {
          this.tryUpdate(s, { phase: "destroying", destroyOrigin: "automatic", error: err.message });
        }
      }
      throw err;
    }
  }

  /**
   * One sandbox start (create, bake or resume) under boat's limits. When boat answers with a full start-rate or
   * concurrency limit (429) whose retry time (`nextStartAt`) is at most LIMIT_WAIT_MAX_MS away, waits for it once
   * and tries once more; otherwise, or when that retry is refused too, fails at once with StartLimitError naming
   * boat's `nextStartAt` and the limit kind. Never more than two calls. Any other error passes through.
   */
  private async startWithLimits<T>(kind: StartKind, name: string, progress: Progress, attempt: (n: number) => Promise<T>): Promise<T> {
    for (let n = 0; ; n++) {
      try {
        return await attempt(n);
      } catch (e) {
        const limit = boatLimitOf(e);
        if (!limit) throw e;
        const waitMs = Math.max(0, Date.parse(limit.nextStartAt) - this.clock.now());
        if (n === 0 && waitMs <= LIMIT_WAIT_MAX_MS) {
          progress(
            `boat refused the ${kind} of ${name}: ${describeLimit(limit)}; waiting ${Math.ceil(waitMs / 1000)}s ` +
              `until nextStartAt ${limit.nextStartAt}, then retrying once`,
          );
          await this.clock.sleep(waitMs);
          continue;
        }
        const why =
          n > 0
            ? "still full after the one retry"
            : `in ${Math.ceil(waitMs / 1000)}s, more than t3boat waits: ${LIMIT_WAIT_MAX_MS / 1000}s`;
        const fix =
          limit.kind === "concurrency"
            ? "park (boat_sandbox_park) or destroy a running sandbox, or retry after that time"
            : "retry after that time";
        throw new StartLimitError(
          `start limit: boat refused the ${kind} of ${name}: ${describeLimit(limit)}; nextStartAt ${limit.nextStartAt} ` +
            `(${why}). Nothing was started (limit kind ${limit.kind}); ${fix}.`,
          { source: "boat", kind: limit.kind, nextStartAt: limit.nextStartAt, code: limit.code, ...(limit.window ? { window: limit.window } : {}) },
        );
      }
    }
  }

  /** Cold path: install T3 and the provider CLIs, then the shared T3 init (with the guarded clone). */
  private async provisionCold(
    s: ManagedSandbox,
    opts: CreateOptions,
    env: Record<string, string>,
    t3Version: string,
    progress: Progress,
    timer: BootTimer,
  ): Promise<void> {
    this.update(s, { phase: "installing" });
    progress(`installing t3 ${t3Version} and provider CLIs`);
    await timer.phase("install", () => this.install(s.sandboxId, t3Version, env));
    await this.t3Init(s, s.access, progress, timer, {
      ...(opts.repo ? { repoStep: () => this.checkout(s, opts, progress, timer, false).then(() => undefined) } : {}),
    });
  }

  /**
   * Snapshot path: T3, the provider CLIs (and for a repo snapshot the checkout and its dependencies) are
   * already on disk. The shared T3 init runs with a fetch-first guarded checkout of the exact commit, then a
   * dependency refresh only when the lockfile changed since the bake.
   */
  private async provisionFromSnapshot(
    s: ManagedSandbox,
    opts: CreateOptions,
    env: Record<string, string>,
    entry: SnapshotEntry,
    boot: BootInfo,
    progress: Progress,
    timer: BootTimer,
  ): Promise<void> {
    if (Object.keys(env).length) await this.boat.writeFile(s.sandboxId, `${SCRIPT_DIR}/env`, envFile(env));
    await this.t3Init(s, s.access, progress, timer, {
      ...(opts.repo
        ? {
            repoStep: async () => {
              await this.checkout(s, opts, progress, timer, true);
              await timer.phase("deps", () => this.refreshDeps(s, entry, boot, progress));
            },
          }
        : {}),
    });
  }

  /** Writes and runs install.sh (T3 at `t3Version`, node, provider CLIs, settings, serve.sh) and the env file. */
  private async install(id: string, t3Version: string, env: Record<string, string>): Promise<void> {
    await this.boat.writeFile(id, `${SCRIPT_DIR}/install.sh`, installScript);
    const vmEnv = withoutCredentials(env);
    if (Object.keys(vmEnv).length) {
      await this.boat.writeFile(id, `${SCRIPT_DIR}/env`, envFile(vmEnv));
    }
    const install = await this.boat.exec(id, `bash ${SCRIPT_DIR}/install.sh ${shellQuote(t3Version)} 2>&1 | tail -40`, 600);
    if (install.exitCode !== 0 || !/install done/.test(install.stdout)) {
      throw new Error(`install failed:\n${install.stdout}${install.stderr}`);
    }
  }

  /**
   * The post-boot T3 init, shared by the cold path, snapshot boot and resume: start `t3 serve` and wait for
   * health, run `repoStep` (clone/checkout), expose the port, create a fresh pairing code and link. With
   * `relink` (resume) an existing link is dropped first, since the hosted URL and pairing are new.
   */
  private async t3Init(
    s: ManagedSandbox,
    access: LinkAccess,
    progress: Progress,
    timer: BootTimer,
    opts: { repoStep?: () => Promise<void>; relink?: boolean; guard?: WriteGuard } = {},
  ): Promise<void> {
    const id = s.sandboxId;
    this.update(s, { phase: "starting" }, opts.guard);
    progress("starting t3 serve");
    await timer.phase("t3Serve", async () => {
      // Resume: a warm machine can keep the old t3 serve, which holds boat's now-invalid AI placeholders and the
      // supervisor lock (a new serve.sh would just exit). Stop it first so the new one reads the current ones.
      if (opts.relink) {
        // Start only on proof that the lock and port are free: an integer exit 0 and the marker. A missing or
        // non-integer exit code (incomplete answer) is a failure: the old supervisor may still hold the lock.
        const stop = await this.boat.exec(id, stopServerCommand, 60);
        const stopped = !stop.exitCodeInvalid && stop.exitCode === 0 && stop.stdout.split("\n").some((l) => l.trim() === SERVE_STOPPED_MARKER);
        if (!stopped) {
          const why = stop.exitCodeInvalid ? "boat returned no integer exit code" : `exit ${stop.exitCode}`;
          throw new Error(`could not stop the old t3 serve before restarting it (${why}):\n${stop.stdout}${stop.stderr}`);
        }
      }
      await this.boat.execDetached(id, startServerCommand);
      await this.waitForHealth(id);
    });
    if (opts.repoStep) await opts.repoStep();
    await timer.phase("link", () => this.hostAndLink(s, access, progress, opts.relink === true, opts.guard));
  }

  /**
   * The slice-1 guarded clone/checkout (`projectSetupCommand`): any failure, an origin mismatch, an unreadable
   * HEAD or a HEAD other than expectedSha is a CommitGuardError (the VM is always deleted). `refresh` fetches
   * a restored checkout first. Records workspacePath, headSha and projectId; returns the HEAD.
   */
  private async checkout(
    s: ManagedSandbox,
    opts: CreateOptions,
    progress: Progress,
    timer: BootTimer,
    refresh: boolean,
  ): Promise<string> {
    const repo = opts.repo!;
    const id = s.sandboxId;
    const dir = `/home/user/${repoDirName(repo)}`;
    progress(refresh ? `fetching and checking out ${repoLabel(repo)}` : `cloning ${repoLabel(repo)}`);
    return timer.phase("checkout", async () => {
      // The whole clone/checkout/HEAD step is guarded: any failure here (including a transport error)
      // is a CommitGuardError, so the VM is always deleted, even with T3BOAT_KEEP_FAILED=1.
      const r = await this.boat
        .exec(id, projectSetupCommand(repo, opts.ref, dir, opts.expectedSha, { refresh }), 600)
        .catch((e: any) => {
          throw new CommitGuardError(`clone/checkout step failed: ${e?.message ?? e}`);
        });
      const output = redactRepo(`${r.stdout}${r.stderr}`, repo);
      const guard = parseGuardFailure(r.stdout);
      if (guard === REPO_NOT_ON_BOAT_ENV) {
        // The clear "add the repo to the Boat environment" message comes first; git's own output
        // (e.g. "could not read Username") is only supporting detail.
        const failure = parseGitFailure(r.stdout);
        const message = repoNotOnBoatEnvMessage({
          repo,
          dir,
          ...(opts.boatEnvironment ? { boatEnvironment: opts.boatEnvironment } : {}),
          ...(failure ? { failure } : {}),
          ...(opts.ref ? { ref: opts.ref } : {}),
          ...(opts.expectedSha ? { expectedSha: opts.expectedSha } : {}),
        });
        throw new CommitGuardError(`${message}\n\nsetup output:\n${output}`);
      }
      if (guard) throw new CommitGuardError(`${guard} in ${dir}:\n${output}`);
      if (r.exitCode !== 0) throw new CommitGuardError(`clone/checkout failed (exit ${r.exitCode}):\n${output}`);
      const headSha = parseHeadSha(r.stdout);
      if (!headSha) throw new CommitGuardError(`could not read HEAD after checkout:\n${output}`);
      if (opts.expectedSha && headSha !== opts.expectedSha) {
        throw new CommitGuardError(`sandbox HEAD is ${headSha}, expected ${opts.expectedSha}`);
      }
      progress(`checked out ${headSha}`);
      const projectId = r.stdout.match(/Added project ([0-9a-f-]{36})/)?.[1];
      this.update(s, { workspacePath: dir, headSha, ...(projectId ? { projectId } : {}) });
      return headSha;
    });
  }

  /** The checkout's lockfile and its hash (null: none; undefined: could not be read). */
  private async lockfileOf(id: string, dir: string) {
    const r = await this.boat.exec(id, lockfileCommand(dir), 60).catch(() => undefined);
    if (!r || r.exitCode !== 0) return undefined;
    return parseLockfile(r.stdout);
  }

  /**
   * After a snapshot checkout: reinstall dependencies only when the snapshot baked them for this repo and the
   * lockfile changed since (or appeared). A base snapshot has none, as on a cold boot. A failed refresh fails
   * the create: the installer (e.g. `npm ci`) may already have removed the baked dependencies, so the sandbox
   * would be left with an unknown, possibly empty dependency tree.
   */
  private async refreshDeps(s: ManagedSandbox, entry: SnapshotEntry, boot: BootInfo, progress: Progress): Promise<void> {
    const warning = (w: string) => {
      const msg = `WARNING: ${w}`;
      progress(msg);
      (boot.warnings ??= []).push(redact(msg));
    };
    if (entry.repo === null) {
      progress("base snapshot: no baked dependencies to refresh (as on a cold boot)");
      return;
    }
    const dir = s.workspacePath!;
    const lock = await this.lockfileOf(s.sandboxId, dir);
    if (lock === undefined) {
      warning("could not read the checkout's lockfile; dependencies not refreshed");
      return;
    }
    if (lock === null) {
      boot.depsRefreshed = false;
      progress(entry.lockfileHash ? "the lockfile is gone since the bake; nothing to refresh" : "no lockfile; nothing to refresh");
      return;
    }
    boot.lockfileHash = lock.hash;
    if (lock.lockfile === entry.lockfile && lock.hash === entry.lockfileHash) {
      boot.depsRefreshed = false;
      progress(`${lock.lockfile} unchanged since the bake; dependencies kept`);
      return;
    }
    progress(`${lock.lockfile} changed since the bake; refreshing dependencies`);
    const r = await this.boat
      .exec(s.sandboxId, depsInstallCommand(dir, lock.lockfile), 600)
      .catch((e) => ({ exitCode: -1, stdout: "", stderr: errorMessage(e) }));
    if (r.exitCode !== 0) {
      throw new Error(
        `refreshing dependencies from ${lock.lockfile} failed (exit ${r.exitCode}); the installer may have removed the ` +
          `baked dependencies, so the sandbox is not used:\n${r.stdout}${r.stderr}`,
      );
    }
    boot.depsRefreshed = true;
  }

  /** Exposes the port, creates a fresh pairing code and links (re-links with `relink`). */
  private async hostAndLink(
    s: ManagedSandbox,
    access: LinkAccess,
    progress: Progress,
    relink: boolean,
    guard?: WriteGuard,
  ): Promise<void> {
    const id = s.sandboxId;
    progress("exposing port");
    const url = new URL(await this.boat.host(id, T3_PORT, "T3 Code")).origin;
    this.update(s, { url, phase: "linking" }, guard);

    progress("pairing with local T3 Code");
    const pairing = await this.boat.exec(id, pairingCommand(`t3boat ${s.name}`), 60);
    const out = pairing.stdout;
    const code = (() => {
      try {
        return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)).credential as string | undefined;
      } catch {
        return undefined;
      }
    })();
    if (!code) throw new Error(`could not create pairing code:\n${pairing.stdout}${pairing.stderr}`);
    if (this.skipLink) {
      this.update(s, { phase: "ready" }, guard);
      progress("T3BOAT_SKIP_LINK=1: pairing code created, not linking");
      return;
    }
    if (relink && s.environmentId) {
      try {
        await this.t3.unlink(s.environmentId);
      } catch (e) {
        progress(`unlinking the old environment ${s.environmentId} failed (continuing): ${errorMessage(e)}`);
      }
    }
    const linked = await this.linkWithRetry(url, code, access);
    this.update(s, { environmentId: linked.environmentId, phase: "ready" }, guard);
    progress(`ready as environment ${linked.environmentId}`);
  }

  /**
   * Bakes a golden snapshot: boots a protected sandbox (marker + `t3boatProtected` label, never GC'd, never
   * renewed, counted against start pacing as "bake"), installs the local T3 version and the provider CLIs,
   * optionally clones `repo` at its pinned commit through the guarded checkout and installs its dependencies,
   * checks t3 (exact version), claude and codex are all present, scrubs per-machine T3 state, saves a boat
   * snapshot, waits until boat reports it ready and catalogues it (T3 version, repo, lockfile hash, date).
   * Then deletes the bake sandbox (an owned delete of our own finished bake, not an idle GC: a saved snapshot is
   * independent of its source sandbox) and prunes the key's older snapshots (keeping T3BOAT_SNAPSHOT_KEEP,
   * never one in use). A failure deletes the bake sandbox (delete-first; a kept one loses its protection) and
   * never touches an existing snapshot.
   */
  async bake(
    opts: BakeOptions,
    report: Progress = () => {},
  ): Promise<{ sandbox: ManagedSandbox; snapshot: SnapshotEntry; pruned: string[]; bakeSandboxDeleted: boolean }> {
    const progress = safeProgress(report);
    const input: CreateOptions = {
      ...(opts.repo ? { repo: opts.repo } : {}),
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.expectedSha ? { expectedSha: opts.expectedSha.toLowerCase() } : {}),
      ...(opts.size ? { size: opts.size } : {}),
      ...(opts.boatEnvironment ? { boatEnvironment: opts.boatEnvironment } : {}),
    };
    validateCreateInput(input, this.env);
    const timer = new BootTimer();
    const t3Version = this.env.T3BOAT_T3_VERSION ?? (await this.t3.version());
    const repo = input.repo ? repoLabel(input.repo) : null;
    const oh = input.repo ? originHash(input.repo) : undefined;
    const slot = slotOf({ repo, originHash: oh });
    progress(`baking a ${repo ? `${repo} ` : "base "}snapshot for t3 ${t3Version}`);
    let snapshot: SnapshotEntry | undefined;
    const sandbox = await this.launch(
      "bake",
      {
        ...input,
        name: `t3boat-bake-${randomUUID().slice(0, 8)}`,
        ttlMinutes: this.bakeMaxMinutes,
        protected: true,
        keepAlive: false,
      },
      { record: { bake: true, boot: { path: "bake" } } },
      progress,
      timer,
      async (s) => {
        const id = s.sandboxId;
        this.update(s, { phase: "installing" });
        progress(`installing t3 ${t3Version} and provider CLIs`);
        await timer.phase("install", () => this.install(id, t3Version, {}));
        // install.sh tolerates a failed codex install; a golden snapshot needs every tool.
        const tools = await this.boat.exec(id, toolCheckCommand(t3Version), 120);
        if (tools.exitCode !== 0 || !tools.stdout.includes(TOOLS_MARKER)) {
          throw new Error(`a required tool is missing after the install, not saving a snapshot:\n${tools.stdout}${tools.stderr}`);
        }
        let lock: { lockfile: string; hash: string } | null = null;
        if (input.repo) {
          await this.checkout(s, input, progress, timer, false);
          const found = await this.lockfileOf(id, s.workspacePath!);
          if (found === undefined) throw new Error("could not read the checkout's lockfile");
          lock = found;
          if (lock) {
            progress(`installing dependencies from ${lock.lockfile}`);
            const r = await timer.phase("deps", () => this.boat.exec(id, depsInstallCommand(s.workspacePath!, lock!.lockfile), 600));
            if (r.exitCode !== 0) throw new Error(`installing dependencies failed (exit ${r.exitCode}):\n${r.stdout}${r.stderr}`);
          } else {
            progress("no lockfile: no dependencies baked");
          }
        }
        this.update(s, { phase: "starting" });
        progress("scrubbing per-machine T3 state before the snapshot");
        const scrub = await this.boat.exec(id, bakeScrubCommand, 60);
        if (scrub.exitCode !== 0) throw new Error(`scrubbing the bake sandbox failed (exit ${scrub.exitCode})`);
        // The name is picked and reserved as a save intent in one catalogue write, durable before boat is asked to
        // save: a crash anywhere after this leaves a record the prune reconciles (see SAVING_RECONCILE_MARGIN_MS),
        // never an untracked snapshot on boat, and no other bake can pick the same name.
        const name = this.reserveSnapshotName(slot, id);
        progress(`saving snapshot ${name}`);
        const saved = await timer.phase("snapshotSave", () => this.saveAndWait(id, name));
        snapshot = {
          name,
          ...(typeof saved.snapshotId === "string" ? { snapshotId: saved.snapshotId } : {}),
          t3Version,
          repo,
          ...(oh ? { originHash: oh } : {}),
          ...(lock ? { lockfile: lock.lockfile, lockfileHash: lock.hash } : {}),
          ...(s.headSha ? { headSha: s.headSha } : {}),
          createdAt: new Date().toISOString(),
          sourceSandboxId: id,
        };
        const entry = snapshot;
        // One write: the entry appears and its save intent goes.
        this.catalog.update((d) => {
          d.entries.push(entry);
          d.saving = d.saving.filter((x) => x.name !== name);
        });
        // Publishing the snapshot also records the bake sandbox's retirement: a forced, explicit delete the GC
        // finishes once boat reports it archived, and that survives a live observation. (A crash between the two
        // writes is covered too: a catalogued snapshot ends the bake sandbox's protection, see bakeProtectionLapsed.)
        // The snapshot is published: a failed state write here must not turn the bake into a failure.
        this.tryUpdate(s, {
          phase: "destroying",
          destroyOrigin: "explicit",
          forceDestroy: true,
          boot: {
            path: "bake",
            snapshot: name,
            ...(entry.snapshotId ? { snapshotId: entry.snapshotId } : {}),
            ...(lock ? { lockfileHash: lock.hash } : {}),
            timing: timer.timing(),
          },
        });
        progress(`snapshot ${name} is ready`);
      },
    );
    // The snapshot is saved and ready, and boat keeps a saved snapshot whatever happens to its source sandbox:
    // the bake sandbox has done its job and is deleted now (our own owned delete, not the idle GC).
    const bakeSandboxDeleted = await this.retireBakeSandbox(sandbox, progress);
    let pruned: string[] = [];
    try {
      pruned = await this.pruneSnapshots(slot, progress);
    } catch (e) {
      progress(`pruning older snapshots failed (retried after the next bake): ${errorMessage(e)}`);
    }
    return { sandbox, snapshot: snapshot!, pruned, bakeSandboxDeleted };
  }

  /**
   * Deletes a finished bake sandbox and forgets its record. If the DELETE fails, its protection is dropped
   * (record marker and boat label) and its TTL shortened, so it parks soon and the normal GC reclaims it; the
   * record also carries a forced, explicit delete the GC finishes once boat reports it archived.
   */
  private async retireBakeSandbox(s: ManagedSandbox, progress: Progress): Promise<boolean> {
    try {
      await this.boat.deleteSandbox(s.sandboxId);
      this.forget(s);
      progress(`deleted the bake sandbox ${s.name} (the snapshot does not depend on it)`);
      return true;
    } catch (e) {
      progress(`deleting the bake sandbox ${s.name} failed (the GC reclaims it once parked): ${errorMessage(e)}`);
    }
    let unprotected = false;
    try {
      await this.boat.setLabels(s.sandboxId, { [LABEL]: "1", t3boatName: s.name, [BAKE_LABEL]: "1" });
      unprotected = true;
    } catch (e) {
      progress(`could not drop the bake sandbox's protected label: ${errorMessage(e)}`);
    }
    let expiresAt: string | undefined;
    try {
      const res = await this.boat.updateSandbox(s.sandboxId, { ttlSeconds: BAKE_PARK_SECONDS });
      const at = Date.parse(String(res?.archiveAfter ?? ""));
      expiresAt = new Date(Number.isFinite(at) ? at : Date.now() + BAKE_PARK_SECONDS * 1000).toISOString();
    } catch (e) {
      progress(`could not shorten the bake sandbox's TTL (it parks at its original TTL): ${errorMessage(e)}`);
    }
    this.tryUpdate(s, {
      phase: "destroying",
      destroyOrigin: "explicit",
      forceDestroy: true,
      ...(unprotected ? { protected: undefined } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    });
    return false;
  }

  /** Saves `name` from sandbox `id` and polls until boat reports it ready. A failed or abandoned save is queued for deletion. */
  /**
   * `bakeProtectionLapsed` for `rec` now: whether a snapshot catalogued from it exists (an unreadable catalogue
   * counts as none, so only the time bound applies).
   */
  private bakeLapsed(rec: ManagedSandbox, view: BoatView): boolean {
    let catalogued = false;
    try {
      catalogued = this.catalog.read().entries.some((e) => e.sourceSandboxId === rec.sandboxId);
    } catch {
      // time bound only
    }
    return bakeProtectionLapsed(rec, view, Date.now(), this.bakeMaxMinutes * 60_000, catalogued);
  }

  /**
   * Picks a snapshot name for `slot` that the catalogue holds neither as an entry, a pending delete nor a save in
   * flight, and records it as this bake's save intent, in one catalogue write (atomic under its lock).
   */
  private reserveSnapshotName(slot: string, sandboxId: string): string {
    return this.catalog.update((d) => {
      const taken = new Set([...d.entries.map((e) => e.name), ...d.pendingDeletes, ...d.saving.map((x) => x.name)]);
      for (let i = 0; i < 16; i++) {
        const name = this.snapshotNamer(slot);
        if (taken.has(name)) continue;
        d.saving.push({ name, sandboxId, at: new Date().toISOString() });
        return name;
      }
      throw new Error("could not pick an unused snapshot name");
    });
  }

  private async saveAndWait(id: string, name: string): Promise<SavedSnapshot> {
    try {
      let snap = await this.boat.saveSnapshot(id, name);
      const deadline = Date.now() + SNAPSHOT_SAVE_TIMEOUT_MS;
      while (snap?.status !== "ready") {
        if (snap?.status === "failed") throw new Error(`boat could not save snapshot ${name}: ${redact(String(snap.error ?? "no reason given"))}`);
        if (Date.now() > deadline) throw new Error(`snapshot ${name} not ready after ${SNAPSHOT_SAVE_TIMEOUT_MS / 60_000} min`);
        await this.clock.sleep(3_000);
        snap = await this.boat.getSavedSnapshot(name);
      }
      return snap;
    } catch (e) {
      // Our own new name only (freshSnapshotName never reuses a catalogued one), and never a catalogued snapshot:
      // delete it on the next prune.
      try {
        this.catalog.update((d) => {
          d.saving = d.saving.filter((x) => x.name !== name);
          if (d.entries.some((e) => e.name === name)) return;
          if (!d.pendingDeletes.includes(name)) d.pendingDeletes.push(name);
        });
      } catch {
        // nothing more to do
      }
      throw e;
    }
  }

  /**
   * After a successful bake: deletes all but the T3BOAT_SNAPSHOT_KEEP newest snapshots of `slot`, never one a
   * running create uses (a live lease, or a record mid-setup that booted from it). Also reconciles stale save
   * intents and retries earlier failed deletes. All pruning runs under the GC lock (one owner at a time, the same
   * lock file and takeover rules as the GC): if another manager holds it, this prune is skipped and the owner or a
   * later pass does the work. Returns the names of `slot` deleted.
   */
  async pruneSnapshots(slot: string, progress: Progress = () => {}): Promise<string[]> {
    let lock: LockHandle | undefined;
    try {
      lock = this.store.tryLock("gc", { aliveStealMs: GC_LOCK_STALE_MS });
    } catch (e) {
      progress(`not pruning snapshots: could not take the GC lock: ${errorMessage(e)}`);
      return [];
    }
    if (!lock) {
      progress("not pruning snapshots now: another manager holds the GC lock (its pass or the next one prunes)");
      return [];
    }
    try {
      return await this.pruneLocked(lock, slot, progress);
    } finally {
      lock.release();
    }
  }

  /**
   * The prune itself; the caller holds the GC lock. Everything is re-read here, after the lock was taken.
   * It reconciles every slot (every GC pass runs it; a bake runs it eagerly, `slot` only selects which deleted
   * names are returned to the bake):
   * 1. Under the catalogue lock: save intents older than the reconcile window move to `pendingDeletes` (a 404 on
   *    the DELETE means it was never saved); a pending name within its slot's retention limit is dropped from
   *    `pendingDeletes`; then, for every slot, all but its `keep` newest entries not in use are marked pending.
   * 2. For each pending name: the lock is refreshed (stop if lost), then leases and records are read again; an
   *    unreadable record stops the prune; the name is skipped if it is in use, retained, or no longer pending;
   *    then DELETE on boat (404 = done), and only on success the entry and the intent are dropped. Failures stay
   *    pending for the next prune.
   */
  private async pruneLocked(lock: LockHandle, slot: string | undefined, progress: Progress): Promise<string[]> {
    let peek: SnapshotCatalogData;
    try {
      peek = this.catalog.read();
    } catch (e) {
      progress(`not pruning snapshots: the catalogue is unreadable: ${errorMessage(e)}`);
      return [];
    }
    // Nothing to do (and no write at all) when no slot is over its limit and no name is pending or in flight.
    const keep = this.snapshots.keep;
    const overLimit = slotsOf(peek.entries).some((sl) => peek.entries.filter((e) => slotOf(e) === sl).length > keep);
    if (!overLimit && peek.pendingDeletes.length === 0 && peek.saving.length === 0) return [];
    if (!allRecordsReadable(this.store.recordsDir)) {
      progress("not pruning snapshots: a sandbox record is unreadable, so snapshots in use can't be told");
      return [];
    }
    const windowMs = this.bakeMaxMinutes * 60_000 + SAVING_RECONCILE_MARGIN_MS;
    const inUseNow = (d: SnapshotCatalogData) => {
      const live = d.leases.filter((l) => leaseActive(l, processAlive));
      d.leases = live;
      const records = this.list()
        .filter((r) => SETUP_PHASES.has(r.phase) && r.boot?.snapshot)
        .map((r) => r.boot!.snapshot!);
      return new Set<string>([...records, ...live.map((l) => l.name)]);
    };
    if (!lock.held()) {
      progress("the GC lock was lost; stopping this prune (the next owner finishes it)");
      return [];
    }
    const { names, todo } = this.catalog.update((d) => {
      const now = Date.now();
      for (const x of d.saving) {
        const at = Date.parse(x.at);
        if (Number.isFinite(at) && now - at < windowMs) continue; // a bake may still be saving it
        if (!d.entries.some((e) => e.name === x.name) && !d.pendingDeletes.includes(x.name)) d.pendingDeletes.push(x.name);
        progress(`reconciling snapshot ${x.name}: its bake ended without recording the outcome; deleting it`);
      }
      d.saving = d.saving.filter((x) => {
        const at = Date.parse(x.at);
        return Number.isFinite(at) && now - at < windowMs;
      });
      const inUse = inUseNow(d);
      // Never below the retention limit: a pending name among its slot's `keep` newest is dropped first.
      const retained = retainedNames(d.entries, keep);
      d.pendingDeletes = d.pendingDeletes.filter((n) => !retained.has(n));
      // Every slot over its limit, every pass (a skipped or partial prune is caught up by the next one).
      const names: string[] = [];
      for (const sl of slotsOf(d.entries)) {
        for (const n of selectPrunable(d.entries, sl, keep, inUse)) {
          if (sl === slot) names.push(n);
          if (!d.pendingDeletes.includes(n)) d.pendingDeletes.push(n);
        }
      }
      return { names, todo: d.pendingDeletes.filter((n) => !inUse.has(n)) };
    });
    const deleted: string[] = [];
    for (const n of todo) {
      if (!lock.refresh()) {
        progress("the GC lock was lost; stopping this prune (the next owner finishes it)");
        break;
      }
      // Re-check right before the DELETE: still pending, not leased or booting from it, not retained.
      const go = this.catalog.update((d): "go" | "skip" | "stop" => {
        // A record that became unreadable mid-prune hides what is in use (list() skips it): stop deleting.
        if (!allRecordsReadable(this.store.recordsDir)) return "stop";
        if (!d.pendingDeletes.includes(n)) return "skip";
        if (inUseNow(d).has(n)) return "skip";
        return retainedNames(d.entries, keep).has(n) ? "skip" : "go";
      });
      if (go === "stop") {
        progress("not pruning further: a sandbox record is unreadable, so snapshots in use can't be told");
        break;
      }
      if (go === "skip") continue;
      if (!lock.refresh()) {
        progress("the GC lock was lost; stopping this prune (the next owner finishes it)");
        break;
      }
      try {
        await this.boat.deleteSavedSnapshot(n);
      } catch (e) {
        progress(`deleting snapshot ${n} failed (retried by the next prune): ${errorMessage(e)}`);
        continue;
      }
      if (!lock.held()) {
        progress("the GC lock was lost; stopping this prune (the next owner finishes it)");
        break;
      }
      deleted.push(n);
      this.catalog.update((d) => {
        d.entries = d.entries.filter((e) => e.name !== n);
        d.pendingDeletes = d.pendingDeletes.filter((x) => x !== n);
      });
      progress(`pruned snapshot ${n}`);
    }
    return deleted.filter((n) => names.includes(n));
  }

  /** The snapshot catalogue (already redacted on disk). */
  snapshotList(): SnapshotEntry[] {
    try {
      return this.catalog.read().entries;
    } catch {
      return [];
    }
  }

  /**
   * Resumes a parked sandbox (start pacing "resume") and re-inits T3 inside it with the same post-boot init
   * as create (restart `t3 serve`, expose, fresh pairing, re-link). A sandbox boat already reports running
   * (resumed outside t3boat) only gets the T3 re-init. The record is claimed with a compare-and-swap (so a GC
   * pass that decided a delete wins, and a resume makes the GC's decision stale), and ends "ready" and live,
   * with its lifetime ceiling counted from the resume. A failure never deletes the sandbox.
   */
  async resume(idOrEnv: string, report: Progress = () => {}): Promise<ManagedSandbox> {
    const progress = safeProgress(report);
    const s = this.find(idOrEnv);
    if (!s) throw new Error(`no managed sandbox ${idOrEnv}`);
    if (s.bake) throw new Error(`${s.name} is a bake sandbox (no T3 environment); run a bake instead of resuming it`);
    if (s.phase === "destroying") throw new Error(`${s.name} is being destroyed; it cannot be resumed`);
    if (SETUP_PHASES.has(s.phase) && Date.now() - this.lifetimeStart(s) < STUCK_SETUP_MS) {
      throw new Error(`${s.name} is still being set up (${s.phase}); retry later`);
    }
    await this.preflight();
    const seen = s.version;
    const prior = s.phase;
    const view = await this.boatView(s.sandboxId);
    if (view.kind === "gone") throw new Error(`boat no longer has ${s.name} (${s.sandboxId})`);
    if (view.kind === "invalid") throw new Error(`could not read ${s.name} from boat; retry`);
    if (view.state === "archiving") throw new Error(`${s.name} is still stopping (boat state archiving); retry in a moment`);
    const parked = view.state === "archived";
    if (!parked && !LIVE_STATES.has(view.state)) throw new Error(`boat reports ${s.name} ${view.state}; it cannot be resumed now`);
    const timer = new BootTimer();
    const claim = this.store.mutate(s.sandboxId, (cur) =>
      cur && cur.version === seen && cur.phase !== "destroying"
        ? sanitizeRecord({ ...cur, phase: "starting", resumedAt: new Date().toISOString(), error: undefined } as ManagedSandbox)
        : undefined,
    );
    if (!claim.written) throw new Error(`${s.name} changed meanwhile (the GC or another manager acted on it); retry`);
    replaceContents(s, claim.record!);
    // Our claim: the record version and resumedAt we wrote. Anything else on disk means someone else acted.
    let mine = { version: s.version, resumedAt: s.resumedAt };
    const ours = (cur: ManagedSandbox | undefined) =>
      !!cur && cur.phase !== "destroying" && cur.version === mine.version && cur.resumedAt === mine.resumedAt;
    let lost = false;
    let started = !parked;
    // Every write after the claim is a compare-and-swap on it: a concurrent destroy (phase "destroying") or any
    // other manager's claim is never overwritten (LostClaimError ends the resume without writing).
    const claimed: WriteGuard = (cur) => cur.phase !== "destroying" && cur.resumedAt === mine.resumedAt;
    try {
      if (parked) {
        const ttlMinutes = Math.min(s.ttlMinutes || this.ttlDefaultMinutes, this.ceilingMinutes(s));
        await timer.phase("pacing", () => this.pacer.acquire("resume", progress));
        await timer.phase("resume", async () => {
          // A full boat limit: one wait (at most LIMIT_WAIT_MAX_MS) and one retry, else fail with nextStartAt.
          await this.startWithLimits("resume", s.name, progress, async () => {
            // A wait (pacing, or boat's retry time) can be long: the TTL step or the GC may have taken the record
            // back meanwhile (e.g. parked again, then a delete decided). Re-claim with a compare-and-swap right
            // before each boat call, which also makes any GC decision taken on an older version stale.
            const reclaim = this.store.mutate(s.sandboxId, (cur) =>
              ours(cur) ? sanitizeRecord({ ...cur!, phase: "starting", resumedAt: new Date().toISOString() } as ManagedSandbox) : undefined,
            );
            if (!reclaim.written) {
              lost = true;
              throw new Error(`${s.name} changed while this resume waited for a start slot (the GC or another manager acted on it); not resumed`);
            }
            replaceContents(s, reclaim.record!);
            mine = { version: s.version, resumedAt: s.resumedAt };
            progress(`resuming ${s.name}`);
            await this.boat.resumeSandbox(s.sandboxId, { ttlSeconds: Math.floor(ttlMinutes * 60) });
          });
          started = true;
          await this.boat.waitUntilReady(s.sandboxId);
        });
        this.update(
          s,
          {
            expiresAt: new Date(Date.now() + ttlMinutes * 60_000).toISOString(),
            ttlCeilingReached: undefined,
            scanKnownAt: undefined,
          },
          claimed,
        );
      } else {
        progress(`${s.name} is already running (boat state ${view.state}); re-initialising T3 only`);
      }
      // The machine restarted: t3 serve is not running, and the hosted URL and pairing must be renewed.
      await this.t3Init(s, s.access, progress, timer, { relink: true, guard: claimed });
      this.update(
        s,
        {
          parkedAt: undefined,
          parkStoppedAt: undefined,
          lastBoatState: "live",
          boot: { path: "resume", timing: timer.timing() },
        },
        claimed,
      );
      return s;
    } catch (caught) {
      const err = caught instanceof Error ? caught : new Error(String(caught));
      try {
        err.message = redact(err.message);
      } catch {
        // keep it
      }
      // Never deleted here: it is an existing sandbox. Live: normal management (idle, it parks again). A lost
      // claim writes nothing: the record now belongs to whoever took it. A sandbox boat started is live: its old
      // park evidence is cleared, so a later park starts its own grace.
      if (caught instanceof LostClaimError) lost = true;
      if (!lost) {
        try {
          const r = this.store.mutate(s.sandboxId, (cur) =>
            cur && claimed(cur)
              ? sanitizeRecord({
                  ...cur,
                  phase: started ? "ready" : prior,
                  error: `resume failed: ${err.message}`,
                  ...(started ? { parkedAt: undefined, parkStoppedAt: undefined, lastBoatState: "live" } : {}),
                } as ManagedSandbox)
              : undefined,
          );
          if (r.written) replaceContents(s, r.record!);
        } catch (e) {
          warn(`could not record the failed resume of ${s.name}: ${errorMessage(e)}`);
        }
      }
      throw err;
    }
  }

  /**
   * Parks a sandbox now instead of at its TTL: boat's stop (never forced), then waits until boat reports it
   * stopped (`archived`). boat keeps the disk, and a stopped sandbox does not count toward boat's concurrency
   * limit. The record turns "parked" with the same park bookkeeping the reaper uses, so the GC grace runs from
   * now; the T3 link stays and `resume` brings the sandbox back and re-links it. A stop boat refuses (an error
   * answer, or a stop that is `failing`, `failed` or `superseded`) is an error with boat's reason: the sandbox
   * keeps running with its data and stays under normal management. Never deletes anything.
   */
  async park(idOrEnv: string, report: Progress = () => {}, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<ManagedSandbox> {
    const progress = safeProgress(report);
    const s = this.find(idOrEnv);
    if (!s) throw new Error(`no managed sandbox ${idOrEnv}`);
    if (s.bake) throw new Error(`${s.name} is a bake sandbox; it parks at its own TTL`);
    if (s.phase === "destroying") throw new Error(`${s.name} is being destroyed; it cannot be parked`);
    if (SETUP_PHASES.has(s.phase) && Date.now() - this.lifetimeStart(s) < STUCK_SETUP_MS) {
      throw new Error(`${s.name} is still being set up (${s.phase}); retry later`);
    }
    const id = s.sandboxId;
    const refused = (op: BoatStopOperation | undefined) => {
      if (!op?.status || !STOP_REFUSED.has(op.status)) return;
      const reason = typeof op.error === "string" && op.error ? op.error : op.status === "superseded" ? "a resume ended the stop" : "no reason given";
      throw new Error(
        `boat refused to stop ${s.name} (${id}): stop ${op.status}: ${reason}. It keeps running with its data` +
          (op.status === "failing" ? " (boat keeps retrying the stop for up to 5 minutes)" : "") +
          "; not parked.",
      );
    };
    let view = await this.boatView(id);
    if (view.kind === "gone") throw new Error(`boat no longer has ${s.name} (${id})`);
    if (view.kind === "invalid") throw new Error(`could not read ${s.name} from boat; retry`);
    if (view.state !== "archived") {
      progress(`stopping ${s.name} (boat state ${view.state}); boat saves its disk first`);
      let answer: Awaited<ReturnType<BoatApi["stopSandbox"]>>;
      try {
        answer = await this.boat.stopSandbox(id);
      } catch (e) {
        throw new Error(`boat refused to stop ${s.name} (${id}): ${errorMessage(e)}. It keeps running; not parked.`);
      }
      refused(answer.operation ?? stopOf(answer.sandbox));
      const timeoutMs = opts.timeoutMs ?? PARK_WAIT_MS;
      const deadline = this.clock.now() + timeoutMs;
      for (;;) {
        view = await this.boatView(id);
        if (view.kind === "gone") throw new Error(`boat no longer has ${s.name} (${id})`);
        if (view.kind === "ok") {
          if (view.state === "archived") break;
          refused(stopOf(view.info));
        }
        if (this.clock.now() >= deadline) {
          const state = view.kind === "ok" ? `boat state ${view.state}` : "boat's answer unreadable";
          throw new Error(
            `${s.name} (${id}) was not stopped after ${Math.round(timeoutMs / 1000)}s (${state}); boat may still stop it, ` +
              `and the TTL tick marks it parked when it does`,
          );
        }
        await this.clock.sleep(opts.pollMs ?? PARK_POLL_MS);
      }
    }
    // Stopped: the same park bookkeeping as the reaper (parkedAt now, boat's stoppedAt pinned). A concurrent
    // destroy owns the record: never written back.
    const rec = this.find(id) ?? s;
    try {
      this.update(rec, { ...parkObservation(rec, view, Date.now()), phase: "parked" }, (cur) => cur.phase !== "destroying");
    } catch (e) {
      if (!(e instanceof LostClaimError)) throw e;
      progress(`${rec.name} was stopped, but its record changed meanwhile (${rec.phase}); left as is`);
      return rec;
    }
    progress(`${rec.name} is parked: stopped, disk kept, not counted toward boat's concurrency limit; resume brings it back`);
    return rec;
  }

  /** Where the lifetime ceiling and setup timeouts count from: the last resume, else creation. */
  lifetimeStart(s: Pick<ManagedSandbox, "createdAt" | "resumedAt">): number {
    const created = Date.parse(s.createdAt);
    const resumed = Date.parse(s.resumedAt ?? "");
    return Number.isFinite(resumed) && resumed > created ? resumed : created;
  }

  private async waitForHealth(id: string, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.boat.exec(id, healthCommand, 15).catch(() => undefined);
      if (r?.exitCode === 0) return;
      if (Date.now() > deadline) {
        const log = await this.boat.exec(id, "tail -40 ~/.t3boat/serve.log", 15).catch(() => undefined);
        throw new Error(`t3 serve did not come up:\n${log?.stdout ?? ""}`);
      }
      await sleep(2_000);
    }
  }

  /** The hosted URL can take a few seconds to route after `POST /host`. */
  private async linkWithRetry(url: string, code: string, access: LinkAccess) {
    let last: unknown;
    for (let i = 0; i < 5; i++) {
      try {
        return await this.t3.link(url, code, access);
      } catch (e: any) {
        last = e;
        // A refused/consumed pairing code will not succeed on retry.
        if (/pairing|scope|denied|disabled|refus/i.test(e.message)) throw e;
        await sleep(3_000 * (i + 1));
      }
    }
    throw last;
  }

  /**
   * Unlinks locally first (so delegation followers stop), then deletes the sandbox. A protected sandbox
   * (record marker or boat label) is refused unless `force` is set: checked before anything happens, and
   * again on a fresh boat read immediately before the DELETE.
   */
  async destroy(idOrEnv: string, opts: { force?: boolean } = {}): Promise<ManagedSandbox> {
    const s = this.find(idOrEnv);
    if (!s) throw new Error(`no managed sandbox ${idOrEnv}`);
    if (!opts.force) await this.explicitDeleteCheck(s);
    // State writes are best effort here: nothing may stand between us and the delete call.
    this.tryUpdate(s, { phase: "destroying", destroyOrigin: "explicit", ...(opts.force ? { forceDestroy: true } : {}) });
    return this.finishDestroy(s, opts.force === true);
  }

  /**
   * An unforced explicit delete's check: a fresh boat read and `mayDelete` (explicit: no grace, any boat
   * state). Throws when the sandbox is protected or the read is not a well-formed answer. Returns "gone"
   * for an HTTP 404 (nothing left to protect or delete).
   */
  private async explicitDeleteCheck(s: ManagedSandbox, unlinked = false): Promise<"gone" | "ok"> {
    const view = await this.boatView(s.sandboxId);
    if (view.kind === "gone") return "gone";
    const why = mayDelete(s, view, Date.now(), { origin: "explicit", graceMs: 0, anyState: true, bakeLapsed: this.bakeLapsed(s, view) });
    if (why === undefined) return "ok";
    const note = unlinked ? ` It was unlinked locally but NOT deleted.` : "";
    if (why === "it is protected") {
      throw new Error(`${s.name} (${s.sandboxId}) is protected (it may hold snapshots); pass force to destroy it anyway.${note}`);
    }
    throw new Error(
      `could not verify that ${s.name} (${s.sandboxId}) is not protected (${why}); retry, or pass force to destroy it anyway.${note}`,
    );
  }

  /**
   * Unlink; then (unless forced) a fresh protection check, the last await before the DELETE; then delete
   * the VM (404 = already gone); then tombstone the record. A refused check keeps the record "destroying".
   */
  private async finishDestroy(s: ManagedSandbox, force: boolean): Promise<ManagedSandbox> {
    let unlinkError: unknown;
    if (s.environmentId) {
      try {
        await this.t3.unlink(s.environmentId);
      } catch (e) {
        unlinkError = e;
      }
    }
    const fresh = force ? "ok" : await this.explicitDeleteCheck(s, unlinkError === undefined);
    if (fresh === "ok") await this.boat.deleteSandbox(s.sandboxId);
    if (unlinkError !== undefined) {
      // VM is gone; keep the record (phase destroying) so the reaper retries the unlink.
      throw new Error(`deleted sandbox ${s.sandboxId}, but unlinking ${s.environmentId} failed: ${errorMessage(unlinkError)}`);
    }
    this.forget(s);
    return s;
  }

  async exec(idOrEnv: string, command: string, timeoutSeconds = 60) {
    const s = this.find(idOrEnv);
    if (!s) throw new Error(`no managed sandbox ${idOrEnv}`);
    // Command output leaves the process (tool/CLI output): redact it.
    return redactDeep(await this.boat.exec(s.sandboxId, command, timeoutSeconds));
  }

  /**
   * Reads thread statuses on the VM without writing state. `busy`: a thread is running or waits on the user
   * (pending question, user input or approval). `known` is false when any part of the scan failed or was
   * incomplete: discovery failed, no project was found on a sandbox that has a checkout or ever had threads,
   * a project listing failed, a row was malformed, or a question check failed, was skipped or found the
   * thread changed since the list snapshot. Callers must then treat it as UNKNOWN (kept up, shorter ceiling). Throws on transport
   * errors and unparseable output (also "not known").
   */
  async scanThreads(s: ManagedSandbox): Promise<ActivityScan & { threads: ThreadInfo[] }> {
    const knownDirs = s.workspacePath ? [s.workspacePath] : [];
    const r = await this.boat.exec(s.sandboxId, threadListCommand(knownDirs), 60);
    if (r.exitCode !== 0) throw new Error(`thread list failed (exit ${r.exitCode}): ${r.stderr || r.stdout}`);
    const listing = readListing(s, JSON.parse(r.stdout));
    let attentionLines: string[] | undefined = [];
    if (listing.candidates.length > MAX_ATTENTION_CHECKS) {
      attentionLines = undefined;
    } else if (listing.candidates.length) {
      const ids = listing.candidates.map((t) => String(t.threadId));
      const timeout = Math.min(600, 30 + 3 * ids.length);
      const a = await this.boat.exec(s.sandboxId, threadAttentionCommand(ids), timeout).catch(() => undefined);
      attentionLines = a && a.exitCode === 0 ? a.stdout.split("\n") : undefined;
    }
    return checkAttention(listing, attentionLines);
  }

  /**
   * `scanThreads`, then records the threads, (when busy) the activity time and (when complete) the time
   * of the last complete scan, which the UNKNOWN ceiling counts from.
   */
  async refresh(s: ManagedSandbox): Promise<ActivityScan> {
    const { busy, known, threads } = await this.scanThreads(s);
    const sawThread = s.sawThread || threads.length > 0;
    const now = new Date().toISOString();
    // Skip no-op writes (every write bumps the version); scanKnownAt is refreshed at most once a minute.
    const knownStale = known && !(Date.now() - Date.parse(s.scanKnownAt ?? "") < 60_000);
    if (busy || knownStale || sawThread !== s.sawThread || JSON.stringify(threads) !== JSON.stringify(s.threads ?? [])) {
      this.update(s, {
        threads,
        sawThread,
        ...(busy ? { lastBusyAt: now } : {}),
        ...(known ? { scanKnownAt: now } : {}),
      });
    }
    return { busy, known };
  }

  /** Where UNKNOWN-driven renewals stop: the last complete scan (else creation) + unknownCeilingMinutes. */
  unknownCeilingAt(s: ManagedSandbox): number {
    const known = Date.parse(s.scanKnownAt ?? "");
    const from = Number.isFinite(known) ? known : this.lifetimeStart(s);
    return from + this.unknownCeilingMinutes * 60_000;
  }

  /**
   * Renews the TTL of a sandbox that must not park (busy, waiting on the user, keepAlive, or UNKNOWN):
   * when less than ttlMarginMinutes is left, PATCHes `ttlSeconds` with `extendOnly` so the deadline is
   * ttlStepMinutes from now, capped by the ceiling (createdAt + ceilingMinutes) and, when `reason` is
   * "unknown", by the shorter UNKNOWN ceiling. Best effort: boat applies the relative TTL when it handles
   * the PATCH, so the deadline may land a little past the cap; nothing pulls it back. At the cap it stops
   * renewing and logs once. A failed PATCH is logged and retried on the next tick; this never throws.
   */
  async extendTtl(
    s: ManagedSandbox,
    boatInfo: BoatSandbox | undefined,
    log: (msg: string) => void,
    reason: "busy" | "unknown" | "keepAlive" = "busy",
  ): Promise<void> {
    const now = Date.now();
    const known = Date.parse(s.expiresAt ?? "");
    let expires = known;
    if (boatInfo && "archiveAfter" in boatInfo) {
      if (boatInfo.archiveAfter === null) return; // auto-stop disabled on boat's side
      const t = Date.parse(String(boatInfo.archiveAfter));
      if (Number.isFinite(t)) expires = t;
    }
    if (!Number.isFinite(expires)) expires = this.lifetimeStart(s) + s.ttlMinutes * 60_000;
    if (expires - now >= this.ttlMarginMinutes * 60_000) {
      if (known !== expires) this.tryUpdate(s, { expiresAt: new Date(expires).toISOString() });
      return;
    }
    const ceilingMin = this.ceilingMinutes(s);
    const ceilingAt = this.lifetimeStart(s) + ceilingMin * 60_000;
    const cap = reason === "unknown" ? Math.min(ceilingAt, this.unknownCeilingAt(s)) : ceilingAt;
    const ttlSeconds = Math.floor((Math.min(now + this.ttlStepMinutes * 60_000, cap) - now) / 1000);
    if (ttlSeconds < 60 || (now + ttlSeconds * 1000) - expires < 60_000) {
      if (reason === "unknown" && cap < ceilingAt) {
        log(
          `WARNING: ${s.name}'s thread scan has been UNKNOWN for ${this.unknownCeilingMinutes} min; not renewing ` +
            `its TTL further (boat parks it at ${new Date(expires).toISOString()})`,
        );
        return;
      }
      if (!s.ttlCeilingReached) {
        log(
          `${s.name} reached its ${ceilingMin} min lifetime ceiling; not extending the TTL further ` +
            `(boat parks it at ${new Date(expires).toISOString()})`,
        );
        this.tryUpdate(s, { ttlCeilingReached: true, expiresAt: new Date(expires).toISOString() });
      }
      return;
    }
    if (reason === "unknown") {
      log(
        `WARNING: renewing ${s.name}'s TTL because its thread scan is UNKNOWN (failed or incomplete); ` +
          `UNKNOWN renewals stop at ${new Date(cap).toISOString()}`,
      );
    }
    let res: BoatSandbox | undefined;
    try {
      res = await this.boat.updateSandbox(s.sandboxId, { ttlSeconds, extendOnly: true });
    } catch (e) {
      log(`could not extend the TTL of ${s.name} (retrying next tick): ${errorMessage(e)}`);
      return;
    }
    let deadline = Date.parse(String(res?.archiveAfter ?? ""));
    if (!Number.isFinite(deadline)) deadline = now + ttlSeconds * 1000;
    const expiresAt = new Date(deadline).toISOString();
    if (boatInfo) boatInfo.archiveAfter = expiresAt; // later checks this tick see the new deadline
    this.tryUpdate(s, { expiresAt, ttlExtendedAt: new Date(now).toISOString() });
    log(`extended ${s.name} TTL to ${expiresAt} (${reason}; ceiling ${new Date(ceilingAt).toISOString()})`);
  }

  /**
   * One tick for every sandbox at once (no cap): the fast TTL step (boat's view, parking, renewal of a
   * sandbox last known busy), then the slower thread scan unless that sandbox's scan from an earlier tick
   * is still running. One slow sandbox never holds up another. Nothing here deletes a sandbox: an idle
   * one is simply not renewed, and boat parks it at its deadline. A failed, incomplete or unparseable scan
   * counts as busy (UNKNOWN), and is renewed only up to the shorter UNKNOWN ceiling.
   */
  async reap(log: (msg: string) => void = () => {}): Promise<void> {
    const say = (m: string) => {
      try {
        log(redact(m));
      } catch {
        // ignore
      }
    };
    const work: Promise<void>[] = [];
    await Promise.all(
      this.list().map(async (s) => {
        const id = s.sandboxId;
        let view: TtlView | undefined;
        try {
          view = await this.maintainTtl(s, say);
        } catch (e) {
          say(`TTL check failed for ${s.name}: ${errorMessage(e)}`);
        }
        if (this.inFlight.has(id)) return;
        this.inFlight.add(id);
        work.push(
          this.checkSandbox(s, view, say)
            .catch((e) => say(`activity check failed for ${s.name}: ${errorMessage(e)}`))
            .finally(() => this.inFlight.delete(id)),
        );
      }),
    );
    await Promise.all(work);
  }

  /**
   * The fast per-tick TTL step; never waits on a thread scan. Reads boat's view: a 404 clears the record
   * (after unlinking), a stopped sandbox becomes "parked" (a parked one boat reports running again goes
   * back to "ready"). A ready sandbox last known busy (or keepAlive) gets its TTL renewed. Returns boat's
   * view (undefined when this step is already running).
   */
  private async maintainTtl(s: ManagedSandbox, say: (m: string) => void): Promise<TtlView | undefined> {
    const id = s.sandboxId;
    if (this.ttlInFlight.has(id)) return undefined;
    this.ttlInFlight.add(id);
    try {
      const view: TtlView = await this.boatView(id);
      if (!this.sandboxes.has(id)) return view;
      const settled =
        s.phase === "ready" || s.phase === "parked" || s.phase === "failed" || s.phase === "destroying" ||
        Date.now() - this.lifetimeStart(s) > STUCK_SETUP_MS;
      if (view.kind === "gone") {
        // Only an actual HTTP 404 means gone.
        if (settled) await this.dropGone(s, say);
        return view;
      }
      // A resume in progress owns the record: boat may still report it archived for a moment.
      if (s.resumedAt !== undefined && SETUP_PHASES.has(s.phase) && Date.now() - this.lifetimeStart(s) < STUCK_SETUP_MS) {
        return view;
      }
      // A malformed answer changes nothing here (no park, no unpark); a ready sandbox still gets its renewal.
      if (view.kind === "ok" && LIVE_STATES.has(view.state) && s.phase === "destroying") {
        // A decided delete (explicit or automatic) of a VM boat reports live is void: back to normal management,
        // so a later park is never deleted on the strength of this old decision.
        this.backToNormal(s, s.version, view.state, say);
      } else if (view.kind === "ok") {
        const patch = parkObservation(s, view, Date.now());
        const parked = PARKED_STATES.has(view.state);
        const fresh = parked && s.phase !== "parked" && s.phase !== "destroying";
        const resumed = LIVE_STATES.has(view.state) && (s.phase === "parked" || s.parkedAt !== undefined);
        if (fresh) patch.phase = "parked";
        if (resumed && s.phase === "parked") patch.phase = "ready";
        if (Object.keys(patch).length) this.tryUpdate(s, patch);
        if (fresh) {
          say(`${s.name} is parked (boat state ${view.state}): stopped, disk kept; the GC deletes it after ${this.parkedGcHours} h`);
        } else if (parked && "parkedAt" in patch) {
          say(`${s.name} was stopped again (boat state ${view.state}); its park grace starts over`);
        }
        // Resumed outside t3boat (e.g. `boat resume`): live again, so never GC it as parked; the next park
        // starts its own grace period.
        if (resumed) say(`${s.name} is running again (boat state ${view.state}); not parked`);
        if (parked) return view;
      }
      if (s.phase !== "ready") return view;
      const reason = this.renewReason(s);
      if (reason) {
        await this.extendTtl(s, view.kind === "ok" ? view.info : undefined, say, reason);
        view.extended = true;
      }
      return view;
    } finally {
      this.ttlInFlight.delete(id);
    }
  }

  /** boat no longer knows the sandbox (404): unlink, then forget the record. No DELETE is sent. */
  private async dropGone(s: ManagedSandbox, say: (m: string) => void) {
    if (s.environmentId) {
      try {
        await this.t3.unlink(s.environmentId);
      } catch (e) {
        say(`${s.name} is gone on boat; unlinking ${s.environmentId} failed (retrying next tick): ${errorMessage(e)}`);
        return;
      }
    }
    this.forget(s);
    say(`${s.name} is gone on boat (404); record cleared`);
  }

  /**
   * boat's view of `id`, read with `parseBoatSandbox`: "gone" only for an HTTP 404, "invalid" for any other
   * error or a malformed answer, else the parsed sandbox.
   */
  private async boatView(id: string): Promise<BoatView> {
    let raw: unknown;
    try {
      raw = await this.boat.getSandbox(id);
    } catch (e: any) {
      return { kind: e?.status === 404 ? "gone" : "invalid" };
    }
    const p = parseBoatSandbox(raw, id);
    if (!p.ok) return { kind: "invalid" };
    const { ok: _ok, ...rest } = p;
    return { kind: "ok", ...rest };
  }

  /**
   * Why the TTL step renews `s`, if it does: keepAlive; busy (activity recorded, or this process's last
   * scan was busy, within the margin); unknown (the last scan was incomplete, or one is still running).
   */
  private renewReason(s: ManagedSandbox): "busy" | "unknown" | "keepAlive" | undefined {
    if (s.bake) return undefined; // a bake sandbox is never renewed: it parks at its TTL
    const margin = this.ttlMarginMinutes * 60_000;
    const last = this.lastScan.get(s.sandboxId);
    const recent = last && Date.now() - last.at < margin;
    const busyAt = Date.parse(s.lastBusyAt ?? "");
    if ((recent && last!.busy) || (Number.isFinite(busyAt) && Date.now() - busyAt < margin)) return "busy";
    if (s.keepAlive) return "keepAlive";
    if (this.inFlight.has(s.sandboxId) || (recent && !last!.known)) return "unknown";
    return undefined;
  }

  private noteScan(s: ManagedSandbox, scan: ActivityScan) {
    this.lastScan.set(s.sandboxId, { busy: scan.busy, known: scan.known, at: Date.now() });
  }

  /** One sandbox's scan for a tick (see `reap`). `view` is boat's view from the TTL step, if any. */
  private async checkSandbox(s: ManagedSandbox, given: TtlView | undefined, say: (m: string) => void) {
    // A bake sandbox holds no T3 work: no scan, no renewal, it parks at its TTL (and, protected, is never GC'd).
    if (s.phase !== "ready" || s.bake || !this.sandboxes.has(s.sandboxId)) return;
    const view: TtlView = given ?? (await this.boatView(s.sandboxId));
    if (view.kind === "gone" || (view.kind === "ok" && PARKED_STATES.has(view.state))) return; // the TTL step handles these
    const info = view.kind === "ok" ? view.info : undefined;
    let scan: ActivityScan;
    try {
      scan = await this.refresh(s);
    } catch (e) {
      say(`could not read threads on ${s.name}, treating it as UNKNOWN (kept up): ${errorMessage(e)}`);
      // Not "busy": a failure is no evidence of activity, so it only earns UNKNOWN's shorter ceiling.
      scan = { busy: false, known: false };
    }
    this.noteScan(s, scan);
    if (!this.sandboxes.has(s.sandboxId) || view.extended) return;
    // Positive evidence of activity (even in an otherwise incomplete scan) is busy; no evidence is UNKNOWN.
    if (scan.busy) await this.extendTtl(s, info, say, "busy");
    else if (!scan.known) await this.extendTtl(s, info, say, "unknown");
    else if (s.keepAlive) await this.extendTtl(s, info, say, "keepAlive");
    // Idle and known: not renewed. boat parks it at its deadline.
  }

  /**
   * The slow, single-owner GC pass. Holds the state dir's "gc" lock (no wait: another manager running it
   * means this one skips) and runs at most once per gcIntervalMinutes across all managers. Decides from
   * boat's state and the record's age only (no thread scan):
   *  - "destroying" (a delete already decided): retry DELETE, then unlink (a protected record only if forced);
   *  - "parked" for longer than parkedGcHours and boat still reports it archived: DELETE, unless protected
   *    (record marker or boat label). A parked sandbox boat reports live again goes back to "ready".
   * Returns how many sandboxes it deleted (undefined when it did not run).
   */
  async gc(log: (msg: string) => void = () => {}, opts: { force?: boolean } = {}): Promise<number | undefined> {
    const say = (m: string) => {
      try {
        log(redact(m));
      } catch {
        // ignore
      }
    };
    let lock: LockHandle | undefined;
    try {
      // A live holder keeps the lock (refreshed after every sandbox); only a dead or long-wedged one loses it.
      lock = this.store.tryLock("gc", { aliveStealMs: GC_LOCK_STALE_MS });
    } catch (e) {
      say(`GC skipped, could not take its lock: ${errorMessage(e)}`);
      return undefined;
    }
    if (!lock) return undefined; // another manager is running the GC
    try {
      const stamp = join(this.store.dir, "gc.json");
      if (!opts.force) {
        let last = NaN;
        try {
          last = Date.parse(JSON.parse(readFileSync(stamp, "utf8")).at);
        } catch {
          // never ran
        }
        if (Number.isFinite(last) && Date.now() - last < this.gcIntervalMinutes * 60_000) return undefined;
      }
      try {
        writeStateFile(stamp, JSON.stringify({ at: new Date().toISOString(), pid: process.pid }));
      } catch (e) {
        say(`could not record the GC run: ${errorMessage(e)}`);
      }
      let deleted = 0;
      for (const s of this.list()) {
        if (!lock.refresh()) {
          say("GC lock was lost; stopping this pass");
          break;
        }
        try {
          if (await this.gcOne(s, lock, say)) deleted++;
        } catch (e) {
          say(`GC of ${s.name} failed (retrying next pass): ${errorMessage(e)}`);
        }
        if (!lock.held()) {
          say("GC lock was lost; stopping this pass");
          break;
        }
      }
      // Snapshot housekeeping under the same lock: stale save intents and pending deletes (no new selection).
      if (lock.refresh()) {
        try {
          await this.pruneLocked(lock, undefined, say);
        } catch (e) {
          say(`snapshot pruning failed (retrying next pass): ${errorMessage(e)}`);
        }
      }
      return deleted;
    } finally {
      lock.release();
    }
  }

  /**
   * One record's GC step. Every delete must pass `mayDelete` twice: on the decision and on a final read of
   * boat immediately before the DELETE. Both reads use `parseBoatSandbox`; both apply the park bookkeeping
   * (`parkObservation`), so a new park seen on either read restarts the grace instead of deleting.
   *  - "parked", and "destroying" decided automatically (GC, failed-create cleanup, older versions):
   *    archived, unprotected, and the current park at least the grace old (`currentParkAge`).
   *  - "destroying" decided by the user's explicit destroy: archived and unprotected (no grace); a forced
   *    destroy skips protection.
   * The decision is committed with a compare-and-swap on the record version snapshotted before any await.
   * Then DELETE, then unlink (a failed unlink keeps the record "destroying", and the next pass sees the 404).
   * A live sandbox is never deleted here: its park and destroy intent are cleared and it goes back to normal
   * management. A malformed answer changes nothing. A resume landing in the one request gap between the
   * last GET and the DELETE cannot be excluded (boat has no state precondition on DELETE).
   */
  private async gcOne(s: ManagedSandbox, lock: LockHandle, say: (m: string) => void): Promise<boolean> {
    if (s.phase !== "destroying" && s.phase !== "parked") return false;
    const seen: ManagedSandbox = { ...s };
    const explicit = seen.phase === "destroying" && seen.destroyOrigin === "explicit";
    const mode: DeleteMode = {
      origin: explicit ? "explicit" : "automatic",
      force: explicit && seen.forceDestroy === true,
      graceMs: this.parkedGcHours * 3_600_000,
    };
    if (!explicit) {
      const parkedAt = Date.parse(seen.parkedAt ?? "");
      if (Number.isFinite(parkedAt) && Date.now() - parkedAt < mode.graceMs) return false;
    }
    const view = await this.boatView(s.sandboxId);
    if (!lock.held()) {
      say(`not deleting ${s.name}: GC lock was lost`);
      return false;
    }
    // Anything to record (a new park, a pin) ends this pass for this record: no delete on a changed record.
    if (!(await this.gcObserve(s, seen, view, say))) return false;
    const why = mayDelete(seen, view, Date.now(), { ...mode, bakeLapsed: this.bakeLapsed(seen, view) });
    if (why !== undefined) {
      if (why === "it is protected" || why.startsWith("no evidence")) say(`not deleting ${s.name}: ${why}`);
      return false;
    }
    // The decision holds only for the exact record it was made on.
    let committed = false;
    try {
      const r = this.store.mutate(s.sandboxId, (cur) =>
        cur && cur.version === seen.version
          ? {
              ...cur,
              phase: "destroying",
              destroyOrigin: mode.origin,
              gcDeleteAt: new Date().toISOString(),
            }
          : undefined,
      );
      committed = r.written;
      if (r.written) replaceContents(s, r.record!);
    } catch (e) {
      say(`could not mark ${s.name} for deletion (retrying next pass): ${errorMessage(e)}`);
    }
    if (!committed) return false;
    const decided: ManagedSandbox = { ...s };
    // Last look, immediately before the DELETE (no other await in between): the same predicate again.
    const last = await this.boatView(s.sandboxId);
    if (!lock.held()) {
      say(`not deleting ${s.name}: GC lock was lost`);
      return false;
    }
    if (!(await this.gcObserve(s, decided, last, say))) return false;
    const now = Date.now();
    const whyNot = mayDelete(decided, last, now, { ...mode, bakeLapsed: this.bakeLapsed(decided, last) });
    if (whyNot !== undefined) {
      say(`not deleting ${s.name} after all (final check): ${whyNot}`);
      return false;
    }
    if (this.store.read(s.sandboxId)?.version !== decided.version) return false;
    // Fresh token + stale-window check and stamp refresh immediately before the DELETE.
    if (!lock.refresh()) {
      say(`not deleting ${s.name}: GC lock was lost`);
      return false;
    }
    await this.boat.deleteSandbox(s.sandboxId);
    if (!lock.held()) {
      say(`GC lock was lost while deleting ${s.name}; not counting`);
      return false;
    }
    if (s.environmentId) {
      try {
        await this.t3.unlink(s.environmentId);
      } catch (e) {
        if (!lock.held()) {
          say(`GC lock was lost while unlinking ${s.name}; not counting`);
          return false;
        }
        // The VM is gone; the record stays "destroying" and the next pass (boat 404) retries the unlink.
        say(`deleted ${s.name}, but unlinking ${s.environmentId} failed (retrying next pass): ${errorMessage(e)}`);
        return true;
      }
      if (!lock.held()) {
        say(`GC lock was lost while unlinking ${s.name}; not forgetting or counting`);
        return false;
      }
    }
    this.forget(s);
    const age = last.kind === "ok" ? currentParkAge(decided, last, now) : undefined;
    say(
      explicit
        ? `deleted ${s.name} (finished an explicit destroy; boat reports it archived)`
        : `deleted ${s.name}: parked ${((age ?? 0) / 3_600_000).toFixed(1)} h`,
    );
    return true;
  }

  /**
   * The GC's handling of one boat read against the record as it was (`rec`): a 404 clears it, a live
   * sandbox goes back to normal, a malformed answer changes nothing, and park bookkeeping (a new park, a
   * pin) is written. Every write is a compare-and-swap on `rec.version`. Returns whether the GC may go on
   * deciding: only when nothing at all had to change.
   */
  private async gcObserve(s: ManagedSandbox, rec: ManagedSandbox, view: BoatView, say: (m: string) => void): Promise<boolean> {
    if (view.kind === "gone") {
      await this.dropGone(s, say);
      return false;
    }
    if (view.kind === "invalid") return false;
    if (LIVE_STATES.has(view.state)) {
      this.backToNormal(s, rec.version, view.state, say);
      return false;
    }
    const patch = parkObservation(rec, view, Date.now());
    if (Object.keys(patch).length === 0) return true;
    this.casUpdate(s, rec.version, patch, say);
    if ("parkedAt" in patch) say(`${s.name} is in a new park (boat state ${view.state}); its grace starts over`);
    return false;
  }

  /** Writes `patch` only if the record is still at `version` (compare-and-swap). Never throws. */
  private casUpdate(s: ManagedSandbox, version: number | undefined, patch: Partial<ManagedSandbox>, say: (m: string) => void) {
    try {
      const r = this.store.mutate(s.sandboxId, (cur) =>
        cur && cur.version === version ? sanitizeRecord({ ...cur, ...patch } as ManagedSandbox) : undefined,
      );
      if (r.written) replaceContents(s, r.record!);
    } catch (e) {
      say(`could not update ${s.name}: ${errorMessage(e)}`);
    }
  }

  /**
   * boat reports the sandbox live: the GC never deletes it. Clears the park and any destroy intent (if the
   * record is still at `version`) and returns it to normal management: "ready", or "failed" for a failed
   * create (never renewed, so it parks and is collected later).
   */
  private backToNormal(s: ManagedSandbox, version: number | undefined, state: string, say: (m: string) => void) {
    if (s.bake && s.phase === "destroying") {
      // A bake sandbox's retirement (or failed-bake cleanup) stays decided while it runs: it is never renewed, so
      // it parks, and the GC then finishes the delete. Only park evidence is cleared (a later park starts over).
      try {
        const r = this.store.mutate(s.sandboxId, (cur) => {
          if (!cur || cur.version !== version || cur.phase !== "destroying") return undefined;
          if (cur.parkedAt === undefined && cur.parkStoppedAt === undefined && cur.gcDeleteAt === undefined && cur.lastBoatState === "live") {
            return undefined;
          }
          const { parkedAt: _p, parkStoppedAt: _s, gcDeleteAt: _g, ...rest } = cur;
          return { ...rest, lastBoatState: "live" } as ManagedSandbox;
        });
        if (r.written) replaceContents(s, r.record!);
      } catch (e) {
        say(`could not update ${s.name}: ${errorMessage(e)}`);
      }
      return;
    }
    let back: Phase = s.phase === "destroying" && s.error ? "failed" : "ready";
    try {
      const r = this.store.mutate(s.sandboxId, (cur) => {
        if (!cur || cur.version !== version) return undefined;
        back = cur.phase === "destroying" && cur.error ? "failed" : cur.phase === "failed" ? "failed" : "ready";
        const { parkedAt: _p, parkStoppedAt: _s, forceDestroy: _f, gcDeleteAt: _g, destroyOrigin: _o, ...rest } = cur;
        return { ...rest, phase: back, lastBoatState: "live" } as ManagedSandbox;
      });
      if (r.written) replaceContents(s, r.record!);
    } catch (e) {
      say(`could not return ${s.name} to ${back}: ${errorMessage(e)}`);
    }
    say(`${s.name} is running (boat state ${state}); the GC never deletes a live sandbox, back to ${back}`);
  }

  /** Sandboxes carrying our label that this state file does not know (e.g. lost state). */
  async orphans(): Promise<string[]> {
    const live = await this.boat.listSandboxes(`${LABEL}=1`);
    this.reload();
    return live.filter((b) => !this.sandboxes.has(b.id) && b.state !== "archived").map((b) => b.id);
  }
}

// Lifecycle of boat sandboxes that act as linked T3 Code environments:
// create → install → serve → host → pair → link, and unlink → delete.
// State is persisted (one file per sandbox, see state.ts) so a restarted MCP server still reaps what it
// started, and several servers sharing one state dir see each other's sandboxes.

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { type BoatClient, type BoatSandbox, EXEC_ATTEMPTS, EXEC_RETRY_PAUSE_MAX_SECONDS, EXEC_TRANSPORT_SLACK_SECONDS } from "./boat.ts";
import {
  ATTENTION_ERROR,
  FINAL_SCAN,
  FINAL_SCAN_TIMEOUT_SECONDS,
  MAX_ATTENTION_CHECKS,
  PROJECTS_SCANNED,
  SCRIPT_DIR,
  THREAD_LIST_ERROR,
  T3_PORT,
  envFile,
  finalScanCommand,
  healthCommand,
  installScript,
  isAwaitingInput,
  isBusyThread,
  mayEndWithQuestion,
  pairingCommand,
  parseGuardFailure,
  parseHeadSha,
  projectSetupCommand,
  shellQuote,
  startServerCommand,
  threadAttentionCommand,
  threadListCommand,
} from "./bootstrap.ts";
import {
  CommitGuardError,
  DEFAULT_SIZE,
  type Size,
  displayRepo,
  redactRepo,
  repoLabel,
  validateCreateInput,
} from "./guards.ts";
import { errorMessage, redact, redactDeep } from "./redact.ts";
import { StaleWriteError, StateStore, writeStateFile } from "./state.ts";
import { type LinkAccess, LocalT3 } from "./t3local.ts";

export { writeStateFile } from "./state.ts";

/**
 * Lifecycle. "claimed": a reaper is running its final idle check; nothing was sent to boat yet, and an
 * abandoned claim goes back to "ready" (never straight to a delete). "destroying": the delete was decided
 * (or already sent); retrying the DELETE and the unlink is safe because both are idempotent.
 */
export type Phase = "creating" | "installing" | "starting" | "linking" | "ready" | "claimed" | "destroying" | "failed";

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
  idleMinutes: number;
  ttlMinutes: number;
  keepAlive: boolean;
  lastBusyAt?: string;
  sawThread: boolean;
  error?: string;
  threads?: ThreadInfo[];
  /** When boat stops the sandbox (its auto-stop deadline), as last known. */
  expiresAt?: string;
  /** Hard ceiling on the lifetime, from createdAt; TTL extensions never go past it. */
  maxTtlMinutes?: number;
  /** Last time the reaper pushed the TTL out. */
  ttlExtendedAt?: string;
  /** Set once the TTL could not be extended further (logged once). */
  ttlCeilingReached?: boolean;
  /**
   * Which manager holds this sandbox for an idle check (phase "claimed") or a delete (phase "destroying"),
   * and until when. Records written before `until` existed expire DELETE_CLAIM_MS after `at`.
   */
  reapClaim?: { by: string; at: string; until?: string };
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
>;

/** The local T3 operations the manager uses. */
export type LocalT3Api = Pick<LocalT3, "cli" | "home" | "linkedEnvironmentsEnabled" | "version" | "link" | "unlink" | "list">;

export interface ManagerOptions {
  t3?: LocalT3Api;
  /** State dir (records in <stateDir>/sandboxes/). Default $T3BOAT_STATE_DIR, else ~/.t3boat. */
  stateDir?: string;
  /** Provision and pair but don't link locally. Default $T3BOAT_SKIP_LINK === "1". */
  skipLink?: boolean;
  /** Env used for guards and forwarding. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Persists one (already redacted) record file. Default: atomic write (`writeStateFile`). */
  writeState?: (file: string, json: string) => void;
  /** Reaper interval; sets the default TTL extension margin. Default $T3BOAT_REAP_INTERVAL_SECONDS, else 60. */
  reapIntervalSeconds?: number;
  /** Test hooks. */
  hooks?: ManagerHooks;
}

export interface ManagerHooks {
  /** Called right before the reaper claims a sandbox for deletion (to interleave another manager). */
  beforeClaim?: (s: ManagedSandbox) => void;
  /** Called after an idle claim, right before the final pre-delete scan. */
  beforeFinalScan?: (s: ManagedSandbox) => void;
}

const LABEL = "t3boat";
/**
 * A delete claim (phase "destroying") older than this is abandoned (its manager died); another manager
 * takes over and retries the idempotent DELETE/unlink.
 */
const DELETE_CLAIM_MS = 5 * 60_000;
/**
 * How long an idle claim (phase "claimed") lasts: longer than the worst case of the one exec it covers,
 * the final scan, with every retry boat's client may make (attempts x (command timeout + transport slack +
 * retry pause)), plus 10 minutes. A manager whose claim ran out never deletes; another manager that finds
 * the claim expired only puts the record back to "ready".
 */
export const IDLE_CLAIM_MS =
  (EXEC_ATTEMPTS * (FINAL_SCAN_TIMEOUT_SECONDS + EXEC_TRANSPORT_SLACK_SECONDS + EXEC_RETRY_PAUSE_MAX_SECONDS) + 600) * 1000;

/** When a claim stops protecting its record. */
function claimUntil(c: { at: string; until?: string }): number {
  const until = c.until ? Date.parse(c.until) : NaN;
  if (Number.isFinite(until)) return until;
  const at = Date.parse(c.at);
  return Number.isFinite(at) ? at + DELETE_CLAIM_MS : 0;
}
/**
 * boat applies a relative TTL when it handles the PATCH, a little after we send it. Extensions capped by
 * the ceiling aim this much below it, and a deadline boat reports past the ceiling is pulled back.
 */
export const CEILING_SLACK_MS = 60_000;
export const DEFAULT_TTL_MINUTES = 120;
export const DEFAULT_TTL_CEILING_MINUTES = 480;
export const DEFAULT_TTL_STEP_MINUTES = 30;

/** A positive finite number from an env string, else undefined. */
const envNumber = (v: string | undefined) => {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const minutesSince = (iso: string) => (Date.now() - Date.parse(iso)) / 60_000;
const warn = (msg: string) => {
  try {
    process.stderr.write(`[t3boat] ${redact(msg)}\n`);
  } catch {
    // nothing left to report to
  }
};

/** A record with every string redacted and `repo` in display form (owner/name for GitHub). */
function sanitizeRecord(s: ManagedSandbox): ManagedSandbox {
  const clean = redactDeep(s);
  if (clean.repo !== undefined) clean.repo = displayRepo(clean.repo);
  return clean;
}

/** Repo URL → directory name, e.g. git@github.com:a/b.git → b */
const repoDirName = (repo: string) =>
  repo.replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).pop() || "workspace";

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

/**
 * The cleanup policy's verdict on a record (no thread data): idle cleanup is allowed (not keepAlive) and
 * due (idle for idleMinutes since the last activity, or 3 x idleMinutes if no thread ever ran).
 */
function idleDeleteDue(r: ManagedSandbox): boolean {
  if (r.keepAlive) return false;
  const limit = r.sawThread ? r.idleMinutes : r.idleMinutes * 3;
  return minutesSince(r.lastBusyAt ?? r.createdAt) >= limit;
}

/** Boat's view of a sandbox: its record, or "gone" (404) / "unknown" (any other error). */
interface BoatView {
  info?: BoatSandbox;
  state: string;
  /** The TTL step already ran the TTL extension check this tick. */
  extended?: boolean;
}

/** Makes `target` hold exactly `src`'s fields (same object identity, stale fields removed). */
function replaceContents<T extends object>(target: T, src: T): T {
  for (const k of Object.keys(target)) if (!(k in src)) delete (target as Record<string, unknown>)[k];
  return Object.assign(target, src);
}

/** JSON with object keys sorted, so equal listings compare equal whatever t3's key order. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** A listing as one string, independent of row order: any difference in any row (or row count) shows. */
function canonicalListing(rows: unknown[]): string {
  return rows.map(stableJson).sort().join("\n");
}

export class SandboxManager {
  readonly boat: BoatApi;
  readonly t3: LocalT3Api;
  private readonly store: StateStore<ManagedSandbox>;
  /** Test switch: provision the VM and create a pairing code, but don't link it locally. */
  private readonly skipLink: boolean;
  private readonly env: NodeJS.ProcessEnv;
  /** Identifies this manager in reap claims. */
  private readonly instanceId = `${process.pid}-${randomUUID().slice(0, 8)}`;
  private sandboxes = new Map<string, ManagedSandbox>();
  /**
   * Sandboxes this process created whose first state write failed: kept in memory so this process still
   * cleans them up. Only a record that was never on disk can be retried; a failed write never re-creates
   * a record that was deleted (tombstoned) or that exists elsewhere.
   */
  private readonly pendingCreate = new Set<string>();
  /** Sandboxes whose reap work (scan, final check, delete) is running; a tick skips them. */
  private readonly inFlight = new Set<string>();
  /** Sandboxes whose TTL step is running. */
  private readonly ttlInFlight = new Set<string>();
  /** What this process's last scan of each sandbox found, and when. */
  private readonly lastScan = new Map<string, { busy: boolean; known: boolean; at: number }>();
  private readonly hooks: ManagerHooks;
  /** Extend the TTL when less than this is left. */
  readonly ttlMarginMinutes: number;
  /** How far one extension pushes the deadline (from now). */
  readonly ttlStepMinutes: number;
  /** No sandbox lives longer than this from creation through extensions. */
  readonly ttlCeilingMinutes: number;

  constructor(boat: BoatApi, opts: ManagerOptions = {}) {
    this.boat = boat;
    this.env = opts.env ?? process.env;
    this.t3 = opts.t3 ?? new LocalT3();
    const stateDir = opts.stateDir ?? this.env.T3BOAT_STATE_DIR ?? join(homedir(), ".t3boat");
    this.store = new StateStore<ManagedSandbox>(stateDir, opts.writeState ?? writeStateFile);
    this.skipLink = opts.skipLink ?? this.env.T3BOAT_SKIP_LINK === "1";
    this.hooks = opts.hooks ?? {};
    const intervalSeconds = opts.reapIntervalSeconds ?? envNumber(this.env.T3BOAT_REAP_INTERVAL_SECONDS) ?? 60;
    this.ttlMarginMinutes = envNumber(this.env.T3BOAT_TTL_EXTEND_MARGIN_MINUTES) ?? Math.max(10, (2 * intervalSeconds) / 60);
    // A step no larger than the margin would extend on every tick.
    this.ttlStepMinutes = Math.max(envNumber(this.env.T3BOAT_TTL_EXTEND_STEP_MINUTES) ?? DEFAULT_TTL_STEP_MINUTES, this.ttlMarginMinutes + 1);
    this.ttlCeilingMinutes = envNumber(this.env.T3BOAT_TTL_HARD_CEILING_MINUTES) ?? DEFAULT_TTL_CEILING_MINUTES;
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
      // The disk record replaces our copy (fields removed on disk, e.g. a released reapClaim, go too).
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
   * stale (e.g. still hold a claim another manager released) and never leaks into the write. A record that is gone
   * or tombstoned is never written back (it is dropped here too), except the first write of a sandbox this
   * process created. Throws on write errors and StaleWriteError; `s` holds the patch in memory either way.
   */
  private persist(s: ManagedSandbox, patch: Partial<ManagedSandbox>, create = false) {
    const clean = redactDeep(patch);
    const id = s.sandboxId;
    Object.assign(s, clean);
    let r;
    try {
      r = this.store.mutate(id, (cur) => {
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

  /** Applies `patch` (redacted) and saves. Throws on state write errors. */
  update(s: ManagedSandbox, patch: Partial<ManagedSandbox>) {
    this.persist(s, patch);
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

  /** True when another manager holds a claim on `cur` that has not run out. */
  private foreignClaim(cur: ManagedSandbox): boolean {
    const c = cur.reapClaim;
    return !!c && c.by !== this.instanceId && Date.now() < claimUntil(c);
  }

  /**
   * Takes the right to delete `s` (failed, stuck, gone or already being destroyed: no idle check needed),
   * atomically with a last check: the record must still be at `expectedVersion` (nobody recorded activity
   * or changed it since we decided), must not be mid idle check ("claimed"), and no other live manager may
   * hold a fresh claim. Sets phase "destroying". Returns false when any check fails or the record is gone;
   * state trouble (other than a changed record) does not block cleanup of a record this process never
   * managed to save.
   */
  private claim(s: ManagedSandbox, expectedVersion: number | undefined): boolean {
    try {
      const r = this.store.mutate(s.sandboxId, (cur) => {
        if (!cur) return undefined;
        if (cur.version !== expectedVersion || cur.phase === "claimed") return undefined;
        if (this.foreignClaim(cur)) return undefined;
        const now = Date.now();
        return {
          ...cur,
          phase: "destroying",
          reapClaim: { by: this.instanceId, at: new Date(now).toISOString(), until: new Date(now + DELETE_CLAIM_MS).toISOString() },
        };
      });
      if (r.written) {
        replaceContents(s, r.record!);
        return true;
      }
      if (!r.record && !r.deleted && this.pendingCreate.has(s.sandboxId)) return true;
      if (!r.record) this.sandboxes.delete(s.sandboxId);
      return false;
    } catch (e) {
      // A claim we could not record (other managers can't see it) or a record that changed under us:
      // don't delete; the next tick decides again.
      warn(`could not claim ${s.sandboxId} for deletion: ${errorMessage(e)}`);
      return false;
    }
  }

  /**
   * Starts an idle delete: phase "ready" -> "claimed" (intent only; nothing is sent to boat), under the
   * record's lock, if the record is still at `expectedVersion`, the policy still allows and calls for an
   * idle delete (re-read from disk: keepAlive, idleMinutes, lastBusyAt), and no other manager holds a
   * fresh claim. Returns the version our claim wrote (the only version `commitDelete` accepts), or
   * undefined.
   */
  private claimIdle(s: ManagedSandbox, expectedVersion: number | undefined): number | undefined {
    try {
      const r = this.store.mutate(s.sandboxId, (cur) => {
        if (!cur || cur.version !== expectedVersion || cur.phase !== "ready" || this.foreignClaim(cur)) return undefined;
        if (!idleDeleteDue(cur)) return undefined;
        const now = Date.now();
        return {
          ...cur,
          phase: "claimed",
          reapClaim: { by: this.instanceId, at: new Date(now).toISOString(), until: new Date(now + IDLE_CLAIM_MS).toISOString() },
        };
      });
      if (r.written) replaceContents(s, r.record!);
      else if (!r.record) this.sandboxes.delete(s.sandboxId);
      return r.written ? r.record!.version : undefined;
    } catch (e) {
      warn(`could not claim ${s.sandboxId} for an idle check: ${errorMessage(e)}`);
      return undefined;
    }
  }

  /**
   * Turns our idle claim into a delete ("claimed" -> "destroying"), synchronously, right before the
   * DELETE. Under the record's lock it re-reads the record and requires that NOTHING changed since our
   * claim was written: the version must equal `claimedVersion` (fixed when the claim was written, never
   * taken from the shared in-memory copy, which reloads and other writes refresh). Every write (settings
   * from the configure tool or CLI, recorded activity, TTL bookkeeping, another manager's release) goes
   * through the versioned compare-and-swap and so invalidates the claim. It also re-checks the policy on
   * the record (keepAlive off, idle long enough), that the claim is ours and still "claimed", and that it
   * has not run out. Returns false (do not delete) on any doubt.
   */
  private commitDelete(s: ManagedSandbox, claimedVersion: number): boolean {
    try {
      const r = this.store.mutate(s.sandboxId, (cur) => {
        const c = cur?.reapClaim;
        if (!cur || cur.version !== claimedVersion || cur.phase !== "claimed" || !c || c.by !== this.instanceId) return undefined;
        const now = Date.now();
        if (now >= claimUntil(c) || !idleDeleteDue(cur)) return undefined;
        return {
          ...cur,
          phase: "destroying",
          reapClaim: { by: this.instanceId, at: new Date(now).toISOString(), until: new Date(now + DELETE_CLAIM_MS).toISOString() },
        };
      });
      if (r.written) replaceContents(s, r.record!);
      else if (!r.record) this.sandboxes.delete(s.sandboxId);
      return r.written;
    } catch (e) {
      warn(`could not commit the delete of ${s.sandboxId}: ${errorMessage(e)}`);
      return false;
    }
  }

  /**
   * An idle claim ("claimed") whose manager is gone (claim ran out) goes back to "ready", if the record is
   * still at `expectedVersion`. Never deletes: the next tick checks the sandbox from scratch. Returns
   * whether it released the claim.
   */
  private releaseAbandonedClaim(s: ManagedSandbox, expectedVersion: number | undefined): boolean {
    try {
      const r = this.store.mutate(s.sandboxId, (cur) => {
        if (!cur || cur.version !== expectedVersion || cur.phase !== "claimed" || this.foreignClaim(cur)) return undefined;
        const { reapClaim: _c, ...rest } = cur;
        return { ...rest, phase: "ready" } as ManagedSandbox;
      });
      if (r.written) {
        delete s.reapClaim;
        replaceContents(s, r.record!);
      }
      return r.written;
    } catch (e) {
      warn(`could not release the abandoned idle claim on ${s.sandboxId}: ${errorMessage(e)}`);
      return false;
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
    const progress: Progress = (m) => {
      try {
        report(redact(m));
      } catch {
        // ignore
      }
    };
    // Owner allowlist, ref/sha syntax, size cap and minute values: all checked before any VM exists.
    validateCreateInput(opts, this.env);
    validateMinutes(opts);
    if (opts.expectedSha) opts = { ...opts, expectedSha: opts.expectedSha.toLowerCase() };
    await this.preflight();
    // Match the local client's version so both ends speak the same protocol.
    const t3Version = this.env.T3BOAT_T3_VERSION ?? (await this.t3.version());
    const ceiling = this.ceilingMinutes({ maxTtlMinutes: opts.maxTtlMinutes });
    // The initial TTL never exceeds the ceiling either.
    const ttlMinutes = Math.min(opts.ttlMinutes ?? DEFAULT_TTL_MINUTES, ceiling);
    const name = opts.name ?? `t3boat-${randomUUID().slice(0, 8)}`;
    if (opts.ttlMinutes !== undefined && ttlMinutes < opts.ttlMinutes) {
      progress(`ttlMinutes ${opts.ttlMinutes} exceeds the ${ceiling} min ceiling; using ${ttlMinutes}`);
    }

    progress(`creating boat sandbox ${name}`);
    const forwarded = Object.fromEntries(
      (this.env.T3BOAT_FORWARD_ENV ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k && this.env[k])
        .map((k) => [k, this.env[k]!]),
    );
    const env = { ...forwarded, ...opts.env };
    // Everything that can fail is computed before the VM exists. The lifetime is measured from just
    // before the create call, so boat's own creation time is never earlier than createdAt.
    const createdMs = Date.now();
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
    };
    const created = await this.boat.createSandbox({
      name,
      ttlSeconds: Math.floor(ttlMinutes * 60),
      labels: { [LABEL]: "1", t3boatName: name },
      idempotencyKey: randomUUID(),
      ...(Object.keys(env).length ? { env } : {}),
      // Always explicit, so the size cap never depends on boat's default machine type.
      type: opts.size ?? DEFAULT_SIZE,
      ...(opts.boatEnvironment ? { environment: opts.boatEnvironment } : {}),
    });
    const s: ManagedSandbox = { ...base, sandboxId: created.id };
    // From here on a VM exists: every failure (including state writes) goes through cleanup below.
    try {
      this.sandboxes.set(s.sandboxId, s);
      this.persist(s, {}, true);
      await this.provision(s, { ...opts, env }, t3Version, progress);
      return s;
    } catch (caught) {
      // A commit-guard failure always deletes the VM: it must never be used at the wrong commit.
      const keep = this.env.T3BOAT_KEEP_FAILED === "1" && !(caught instanceof CommitGuardError);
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
        say(`setup failed, keeping sandbox ${s.sandboxId} for debugging (reaper deletes it later)`);
        this.tryUpdate(s, { phase: "failed", error: err.message });
      } else if (deleteFailed) {
        err.message += `\n(also: deleting sandbox ${s.sandboxId} failed: ${errorMessage(deleteError)}; the reaper retries)`;
        say(`setup failed, deleting sandbox ${s.sandboxId} failed too`);
        this.tryUpdate(s, { phase: "failed", error: err.message });
      } else {
        say(`setup failed, sandbox deleted: ${err.message}`);
        let unlinked = true;
        if (s.environmentId) {
          try {
            await this.t3.unlink(s.environmentId);
          } catch (u) {
            unlinked = false;
            say(`unlinking ${s.environmentId} failed (the reaper retries): ${errorMessage(u)}`);
          }
        }
        if (unlinked) {
          this.forget(s);
        } else {
          this.tryUpdate(s, { phase: "destroying", error: err.message });
        }
      }
      throw err;
    }
  }

  private async provision(
    s: ManagedSandbox,
    opts: CreateOptions,
    t3Version: string,
    progress: Progress,
  ): Promise<void> {
    const id = s.sandboxId;
    await this.boat.waitUntilReady(id);

    this.update(s, { phase: "installing" });
    progress(`installing t3 ${t3Version} and provider CLIs`);
    await this.boat.writeFile(id, `${SCRIPT_DIR}/install.sh`, installScript);
    if (opts.env && Object.keys(opts.env).length) {
      await this.boat.writeFile(id, `${SCRIPT_DIR}/env`, envFile(opts.env));
    }
    const install = await this.boat.exec(
      id,
      `bash ${SCRIPT_DIR}/install.sh ${shellQuote(t3Version)} 2>&1 | tail -40`,
      600,
    );
    if (install.exitCode !== 0 || !/install done/.test(install.stdout)) {
      throw new Error(`install failed:\n${install.stdout}${install.stderr}`);
    }

    this.update(s, { phase: "starting" });
    progress("starting t3 serve");
    await this.boat.execDetached(id, startServerCommand);
    await this.waitForHealth(id);

    if (opts.repo) {
      const dir = `/home/user/${repoDirName(opts.repo)}`;
      progress(`cloning ${repoLabel(opts.repo)}`);
      // The whole clone/checkout/HEAD step is guarded: any failure here (including a transport error)
      // is a CommitGuardError, so the VM is always deleted, even with T3BOAT_KEEP_FAILED=1.
      const r = await this.boat
        .exec(id, projectSetupCommand(opts.repo, opts.ref, dir, opts.expectedSha), 600)
        .catch((e: any) => {
          throw new CommitGuardError(`clone/checkout step failed: ${e?.message ?? e}`);
        });
      const output = redactRepo(`${r.stdout}${r.stderr}`, opts.repo);
      const guard = parseGuardFailure(r.stdout);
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
    }

    progress("exposing port");
    const url = new URL(await this.boat.host(id, T3_PORT, "T3 Code")).origin;
    this.update(s, { url, phase: "linking" });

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
      this.update(s, { phase: "ready" });
      progress("T3BOAT_SKIP_LINK=1: pairing code created, not linking");
      return;
    }
    const linked = await this.linkWithRetry(url, code, s.access);
    this.update(s, { environmentId: linked.environmentId, phase: "ready" });
    progress(`ready as environment ${linked.environmentId}`);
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

  /** Unlinks locally first (so delegation followers stop), then deletes the sandbox. */
  async destroy(idOrEnv: string): Promise<ManagedSandbox> {
    const s = this.find(idOrEnv);
    if (!s) throw new Error(`no managed sandbox ${idOrEnv}`);
    // State writes are best effort here: nothing may stand between us and the delete call.
    this.tryUpdate(s, { phase: "destroying" });
    return this.finishDestroy(s);
  }

  /** Unlink, then delete the VM (404 = already gone), then tombstone the record. */
  private async finishDestroy(s: ManagedSandbox): Promise<ManagedSandbox> {
    let unlinkError: unknown;
    if (s.environmentId) {
      try {
        await this.t3.unlink(s.environmentId);
      } catch (e) {
        unlinkError = e;
      }
    }
    await this.boat.deleteSandbox(s.sandboxId);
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
   * thread changed since the list snapshot. Callers must then treat the sandbox as busy. Throws on transport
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
   * The last check before an idle delete, in ONE exec that brackets itself (`finalScanCommand`): list the
   * threads, run the question check on that listing's candidates, list again. Idle only if the first
   * listing plus its checks prove idleness (as `scanThreads`) AND the second listing is identical to the
   * first (no new thread, no status/run/updatedAt change, same projects). Throws on transport errors and
   * on missing or unparseable output (the caller keeps the sandbox).
   */
  async finalScan(s: ManagedSandbox): Promise<ActivityScan & { threads: ThreadInfo[] }> {
    const knownDirs = s.workspacePath ? [s.workspacePath] : [];
    const r = await this.boat.exec(s.sandboxId, finalScanCommand(knownDirs), FINAL_SCAN_TIMEOUT_SECONDS);
    if (r.exitCode !== 0) throw new Error(`final thread scan failed (exit ${r.exitCode}): ${r.stderr || r.stdout}`);
    const lines = r.stdout.split("\n");
    const one = (prefix: string) => {
      const found = lines.filter((l) => l.startsWith(prefix));
      if (found.length !== 1) throw new Error(`final thread scan output is incomplete (${prefix.trim()} x${found.length})`);
      return found[0]!.slice(prefix.length);
    };
    const first: unknown = JSON.parse(one(FINAL_SCAN.first));
    const second: unknown = JSON.parse(one(FINAL_SCAN.second));
    const listing = readListing(s, first);
    const attentionLines =
      listing.candidates.length > MAX_ATTENTION_CHECKS
        ? undefined
        : lines.filter((l) => l.startsWith(FINAL_SCAN.attention)).map((l) => l.slice(FINAL_SCAN.attention.length));
    const scan = checkAttention(listing, attentionLines);
    // Anything that changed while the check ran (a new thread, a status or updatedAt change): busy.
    if (!Array.isArray(second) || canonicalListing(first as unknown[]) !== canonicalListing(second)) scan.busy = true;
    return scan;
  }

  /** `scanThreads`, then records the threads and (when busy) the activity time. */
  async refresh(s: ManagedSandbox): Promise<ActivityScan> {
    const { busy, known, threads } = await this.scanThreads(s);
    const sawThread = s.sawThread || threads.length > 0;
    // Skip no-op writes: every write bumps the version, which makes other managers re-check.
    if (busy || sawThread !== s.sawThread || JSON.stringify(threads) !== JSON.stringify(s.threads ?? [])) {
      this.update(s, { threads, sawThread, ...(busy ? { lastBusyAt: new Date().toISOString() } : {}) });
    }
    return { busy, known };
  }

  /**
   * Pulls boat's deadline back when it is past the ceiling (e.g. a PATCH that boat applied late, whose
   * correction failed). Runs every tick for every live sandbox, busy or not, until boat reports a deadline
   * within bounds. Failures are logged (redacted) and retried on the next tick; this never throws.
   */
  async enforceCeiling(s: ManagedSandbox, boatInfo: BoatSandbox | undefined, log: (msg: string) => void): Promise<void> {
    if (!boatInfo || boatInfo.archiveAfter === null || boatInfo.archiveAfter === undefined) return;
    const deadline = Date.parse(String(boatInfo.archiveAfter));
    const ceilingAt = Date.parse(s.createdAt) + this.ceilingMinutes(s) * 60_000;
    if (!Number.isFinite(deadline) || !Number.isFinite(ceilingAt) || deadline <= ceilingAt) return;
    // Aim a little early: boat applies the relative TTL after it receives it. At or past the ceiling: 1 s.
    const ttlSeconds = Math.max(1, Math.floor((ceilingAt - Date.now()) / 1000) - 5);
    try {
      const res = await this.boat.updateSandbox(s.sandboxId, { ttlSeconds });
      const d = Date.parse(String(res?.archiveAfter ?? ""));
      const expiresAt = new Date(Number.isFinite(d) ? d : Date.now() + ttlSeconds * 1000).toISOString();
      this.tryUpdate(s, { expiresAt });
      log(`pulled ${s.name}'s deadline back to its ceiling (${expiresAt})`);
      if (boatInfo) boatInfo.archiveAfter = expiresAt;
    } catch (e) {
      log(`${s.name}'s deadline is past its ceiling and pulling it back failed (retrying next tick): ${errorMessage(e)}`);
    }
  }

  /**
   * Keeps a busy sandbox from hitting boat's auto-stop mid-task: when less than ttlMarginMinutes is left,
   * PATCHes the TTL so the deadline is ttlStepMinutes from now, but never past the ceiling (createdAt +
   * ceilingMinutes). ttlSeconds is computed right before the PATCH from the absolute ceiling, minus
   * CEILING_SLACK_MS for the time boat takes to apply it; a deadline boat reports past the ceiling is pulled
   * back with a second PATCH. At the ceiling it stops extending and logs once. A failed PATCH is logged and
   * retried on the next tick; this never throws.
   */
  async extendTtl(s: ManagedSandbox, boatInfo: BoatSandbox | undefined, log: (msg: string) => void): Promise<void> {
    const now = Date.now();
    const known = Date.parse(s.expiresAt ?? "");
    let expires = known;
    if (boatInfo && "archiveAfter" in boatInfo) {
      if (boatInfo.archiveAfter === null) return; // auto-stop disabled on boat's side
      const t = Date.parse(String(boatInfo.archiveAfter));
      if (Number.isFinite(t)) expires = t;
    }
    if (!Number.isFinite(expires)) expires = Date.parse(s.createdAt) + s.ttlMinutes * 60_000;
    if (expires - now >= this.ttlMarginMinutes * 60_000) {
      if (known !== expires) this.tryUpdate(s, { expiresAt: new Date(expires).toISOString() });
      return;
    }
    const ceilingMin = this.ceilingMinutes(s);
    const ceilingAt = Date.parse(s.createdAt) + ceilingMin * 60_000;
    const limit = ceilingAt - CEILING_SLACK_MS;
    const atCeiling = () => {
      if (!s.ttlCeilingReached) {
        log(
          `${s.name} reached its ${ceilingMin} min lifetime ceiling; not extending the TTL further ` +
            `(boat stops it at ${new Date(expires).toISOString()})`,
        );
        this.tryUpdate(s, { ttlCeilingReached: true, expiresAt: new Date(expires).toISOString() });
      }
    };
    if (Math.min(now + this.ttlStepMinutes * 60_000, limit) - expires < 60_000) return atCeiling();
    // Computed at send time from the absolute ceiling.
    const sendAt = Date.now();
    const ttlSeconds = Math.floor((Math.min(sendAt + this.ttlStepMinutes * 60_000, limit) - sendAt) / 1000);
    if (ttlSeconds < 60) return atCeiling();
    let res: BoatSandbox | undefined;
    try {
      res = await this.boat.updateSandbox(s.sandboxId, { ttlSeconds, extendOnly: true });
    } catch (e) {
      log(`could not extend the TTL of ${s.name} (retrying next tick): ${errorMessage(e)}`);
      return;
    }
    let deadline = Date.parse(String(res?.archiveAfter ?? ""));
    if (!Number.isFinite(deadline)) deadline = sendAt + ttlSeconds * 1000;
    if (deadline > ceilingAt) {
      // boat applied the TTL later than allowed for: pull the deadline back to the ceiling.
      const back = Math.floor((ceilingAt - Date.now()) / 1000) - 5;
      if (back >= 1) {
        try {
          const r2 = await this.boat.updateSandbox(s.sandboxId, { ttlSeconds: back });
          const d2 = Date.parse(String(r2?.archiveAfter ?? ""));
          deadline = Number.isFinite(d2) ? d2 : Date.now() + back * 1000;
        } catch (e) {
          log(`could not pull the TTL of ${s.name} back to its ceiling: ${errorMessage(e)}`);
        }
      }
    }
    const expiresAt = new Date(deadline).toISOString();
    if (boatInfo) boatInfo.archiveAfter = expiresAt; // later checks this tick see the new deadline
    this.tryUpdate(s, { expiresAt, ttlExtendedAt: new Date(sendAt).toISOString() });
    log(`extended ${s.name} TTL to ${expiresAt} (busy; ceiling ${new Date(ceilingAt).toISOString()})`);
  }

  /**
   * Destroys `s` (failed, stuck, gone, or already being destroyed) if the record is still at
   * `expectedVersion` (the version the decision was made on) and no other manager is on it. Returns
   * whether it ran.
   */
  private async reapOne(s: ManagedSandbox, expectedVersion: number | undefined): Promise<boolean> {
    this.hooks.beforeClaim?.(s);
    if (!this.claim(s, expectedVersion)) return false;
    await this.finishDestroy(s);
    return true;
  }

  /**
   * Idle delete, in two phases. 1) Claim ("claimed": intent only, nothing sent). 2) One self-bracketing
   * final scan (`finalScan`). Only on proof of idleness, and only if our claim is still ours and has not
   * run out, the record turns "destroying" and the DELETE goes out right away: between the end of the scan
   * and the DELETE request there is no other await. Unlinking comes after the DELETE (a failed unlink
   * keeps the record "destroying" so the next tick retries). Anything else releases the claim.
   */
  private async reapIdle(s: ManagedSandbox, expectedVersion: number | undefined, log: (msg: string) => void): Promise<boolean> {
    this.hooks.beforeClaim?.(s);
    const claimedVersion = this.claimIdle(s, expectedVersion);
    if (claimedVersion === undefined) return false;
    this.hooks.beforeFinalScan?.(s);
    let scan: (ActivityScan & { threads: ThreadInfo[] }) | undefined;
    try {
      scan = await this.finalScan(s);
    } catch (e) {
      log(`final check on ${s.name} failed, keeping it: ${errorMessage(e)}`);
    }
    // No awaits from here to the DELETE request.
    if (scan) this.noteScan(s, scan);
    if (!scan || scan.busy || !scan.known) {
      if (scan?.busy) log(`${s.name} became busy before deletion, keeping it`);
      else if (scan) log(`final check on ${s.name} was incomplete, keeping it`);
      this.releaseClaim(s, scan);
      return false;
    }
    if (!this.commitDelete(s, claimedVersion)) {
      log(`${s.name} changed during the final check (settings, activity, or the claim ran out or was lost), keeping it`);
      this.releaseClaim(s, undefined);
      return false;
    }
    await this.boat.deleteSandbox(s.sandboxId);
    if (s.environmentId) {
      try {
        await this.t3.unlink(s.environmentId);
      } catch (e) {
        // VM is gone; the record stays "destroying" so the next tick retries the unlink.
        throw new Error(`deleted sandbox ${s.sandboxId}, but unlinking ${s.environmentId} failed: ${errorMessage(e)}`);
      }
    }
    this.forget(s);
    return true;
  }

  /**
   * Undoes our idle claim ("claimed" back to "ready"), recording what the final scan saw. Only touches a
   * record that is still "claimed" by us. Never throws.
   */
  private releaseClaim(s: ManagedSandbox, scan: { busy: boolean; threads: ThreadInfo[] } | undefined) {
    try {
      const r = this.store.mutate(s.sandboxId, (cur) => {
        if (!cur || cur.phase !== "claimed" || cur.reapClaim?.by !== this.instanceId) return undefined;
        const { reapClaim: _c, ...rest } = cur;
        return {
          ...rest,
          phase: "ready",
          ...(scan ? { threads: scan.threads } : {}),
          ...(scan?.busy ? { lastBusyAt: new Date().toISOString() } : {}),
        } as ManagedSandbox;
      });
      if (r.written) {
        delete s.reapClaim;
        replaceContents(s, r.record!);
      }
    } catch (e) {
      // Harmless: a "claimed" record is never deleted on that claim; once it runs out, the next tick puts
      // it back to "ready". (Only reachable when the state dir is unwritable.)
      warn(`could not release the idle claim on ${s.sandboxId}: ${errorMessage(e)}`);
    }
  }

  /**
   * Auto-cleanup. Deleting needs positive proof:
   *  - a ready sandbox that ran at least one thread, where a complete scan shows no thread busy or waiting on
   *    the user, and the last activity was idleMinutes ago; or
   *  - a ready sandbox where no thread ever started within idleMinutes * 3 (forgotten), on a complete scan;
   *  - records that failed, are being destroyed, were stuck mid-setup for 30 min, or that boat already
   *    archived or deleted.
   * A failed, incomplete or unparseable scan counts as busy: never deleted, and its TTL is extended.
   * keepAlive skips idle cleanup. The delete is claimed atomically with a re-check that the record did not
   * change since the decision (another manager may have recorded activity); otherwise it waits a tick.
   * Idle deletes go through `reapIdle` ("claimed", a self-bracketing final scan, then "destroying").
   */
  async reap(log: (msg: string) => void = () => {}): Promise<void> {
    const say = (m: string) => {
      try {
        log(redact(m));
      } catch {
        // ignore
      }
    };
    // Per sandbox, all sandboxes at once (no cap): first the fast TTL step, then the slow reap work unless
    // that sandbox's work from an earlier tick is still running. One slow sandbox never holds up another.
    const work: Promise<void>[] = [];
    await Promise.all(
      this.list().map(async (s) => {
        const id = s.sandboxId;
        const seen = s.version;
        let view: BoatView | undefined;
        try {
          view = await this.maintainTtl(s, say);
        } catch (e) {
          say(`TTL check failed for ${s.name}: ${errorMessage(e)}`);
        }
        if (this.inFlight.has(id)) return;
        this.inFlight.add(id);
        work.push(
          this.reapSandbox(s, seen, view, say)
            .catch((e) => say(`reap check failed for ${s.name}: ${errorMessage(e)}`))
            .finally(() => this.inFlight.delete(id)),
        );
      }),
    );
    await Promise.all(work);
  }

  /**
   * The fast per-tick TTL step; never waits on a thread scan. Reads boat's view of the sandbox, pulls a
   * deadline past the ceiling back, and extends the TTL of a sandbox last known busy: its reap work is
   * still running (e.g. a long scan), or the last scan was busy or incomplete, or activity was recorded,
   * within the extension margin. Returns boat's view (undefined when this step is already running).
   */
  private async maintainTtl(s: ManagedSandbox, say: (m: string) => void): Promise<BoatView | undefined> {
    const id = s.sandboxId;
    if (this.ttlInFlight.has(id)) return undefined;
    this.ttlInFlight.add(id);
    try {
      const view = await this.boatView(id);
      if (view.state === "gone" || view.state === "archived" || view.state === "archiving") return view;
      if (s.phase === "failed" || s.phase === "destroying" || !this.sandboxes.has(id)) return view;
      // Every tick, busy or idle: a deadline past the ceiling is pulled back until boat reports it fixed.
      await this.enforceCeiling(s, view.info, say);
      if ((s.phase === "ready" || s.phase === "claimed") && this.lastKnownBusy(s)) {
        await this.extendTtl(s, view.info, say);
        view.extended = true;
      }
      return view;
    } finally {
      this.ttlInFlight.delete(id);
    }
  }

  private async boatView(id: string): Promise<BoatView> {
    try {
      const info = await this.boat.getSandbox(id);
      return { info, state: info.state };
    } catch (e: any) {
      return { state: e?.status === 404 ? "gone" : "unknown" };
    }
  }

  /** See `maintainTtl`. */
  private lastKnownBusy(s: ManagedSandbox): boolean {
    if (this.inFlight.has(s.sandboxId)) return true;
    const margin = this.ttlMarginMinutes * 60_000;
    const last = this.lastScan.get(s.sandboxId);
    if (last && (last.busy || !last.known) && Date.now() - last.at < margin) return true;
    const busyAt = Date.parse(s.lastBusyAt ?? "");
    return Number.isFinite(busyAt) && Date.now() - busyAt < margin;
  }

  private noteScan(s: ManagedSandbox, scan: ActivityScan) {
    this.lastScan.set(s.sandboxId, { busy: scan.busy, known: scan.known, at: Date.now() });
  }

  /** One sandbox's reap work for a tick (see `reap`). `view` is boat's view from the TTL step, if any. */
  private async reapSandbox(s: ManagedSandbox, seen: number | undefined, view: BoatView | undefined, say: (m: string) => void) {
    if (s.phase === "claimed") {
      // Another manager is running its final idle check: leave it alone. A claim that ran out is only
      // released back to "ready"; whether to delete is decided from scratch on a later tick.
      if (this.foreignClaim(s)) {
        // Keep checking it meanwhile: activity seen here is recorded, which changes the record, so the
        // claim holder's commit fails (it never deletes a changed record); a busy one gets its TTL.
        const scan = await this.scanThreads(s).catch(() => ({ busy: true, known: false }));
        this.noteScan(s, scan);
        if (scan.busy) this.tryUpdate(s, { lastBusyAt: new Date().toISOString() });
        if ((scan.busy || !scan.known) && !view?.extended) await this.extendTtl(s, (view ?? (await this.boatView(s.sandboxId))).info, say);
        return;
      }
      if (this.releaseAbandonedClaim(s, s.version)) say(`released an abandoned idle claim on ${s.name}`);
      return;
    }
    if (s.phase === "failed" || s.phase === "destroying") {
      if (await this.reapOne(s, s.version)) say(`reaped ${s.name} (${s.phase})`);
      return;
    }
    if (s.phase !== "ready") {
      // Still being set up (maybe by another server); the TTL step keeps its deadline within the ceiling.
      if (minutesSince(s.createdAt) > 30 && (await this.reapOne(s, s.version))) say(`reaped ${s.name} (stuck in ${s.phase})`);
      return;
    }
    if (!view) {
      view = await this.boatView(s.sandboxId);
      if (view.state !== "gone" && view.state !== "archived" && view.state !== "archiving") await this.enforceCeiling(s, view.info, say);
    }
    if (view.state === "gone" || view.state === "archived" || view.state === "archiving") {
      if (await this.reapOne(s, seen)) say(`reaped ${s.name} (boat state ${view.state}, probably TTL)`);
      return;
    }
    let scan: ActivityScan;
    try {
      scan = await this.refresh(s);
    } catch (e) {
      say(`could not read threads on ${s.name}, treating it as busy: ${errorMessage(e)}`);
      scan = { busy: true, known: false };
    }
    this.noteScan(s, scan);
    if (!this.sandboxes.has(s.sandboxId)) return; // deleted by another manager meanwhile
    if (!scan.known && !scan.busy) say(`thread scan on ${s.name} was incomplete, treating it as busy`);
    if (scan.busy || !scan.known) {
      if (!view.extended) await this.extendTtl(s, view.info, say);
      return;
    }
    if (!idleDeleteDue(s)) return;
    const idleFor = minutesSince(s.lastBusyAt ?? s.createdAt);
    if (await this.reapIdle(s, s.version, say)) say(`reaped ${s.name}: idle ${idleFor.toFixed(1)} min`);
  }

  /** Sandboxes carrying our label that this state file does not know (e.g. lost state). */
  async orphans(): Promise<string[]> {
    const live = await this.boat.listSandboxes(`${LABEL}=1`);
    this.reload();
    return live.filter((b) => !this.sandboxes.has(b.id) && b.state !== "archived").map((b) => b.id);
  }
}

// On-disk state shared by every t3boat process that uses the same state dir.
//
// Several MCP servers (one per T3 parent thread) can run at once against one state dir. Each sandbox
// has its own record, <stateDir>/sandboxes/<id>.json, carrying a monotonically increasing `version`.
//
// - Every change is a compare-and-swap: under the record's lock, read the current version, apply the
//   change, and write only if the version on disk is still the one read (checked again right before
//   the atomic rename). A writer whose lock was taken from it therefore fails instead of overwriting.
// - A deleted record leaves a tombstone, <id>.deleted. No later write, retry or legacy migration
//   brings a tombstoned id back.
// - Locks hold {pid, token, at}. A lock is only taken over when its holder's process is gone (same host)
//   or it is far older than any critical section; release removes the lock only if it is still ours.
// - The pre-0.2 single state.json is migrated once into per-sandbox records.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Atomic write: a unique temp file in the same dir, then rename over the target. */
export function writeStateFile(file: string, json: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, json);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * A lock whose holder process still exists is never taken over before this age. Critical sections are
 * synchronous and take microseconds, so only a stopped or wedged process holds a lock this long; if one
 * resumes after losing its lock, its compare-and-swap fails.
 */
export const ALIVE_LOCK_STEAL_MS = 10 * 60_000;
const LEGACY_FILE = "state.json";
const MIGRATING = `${LEGACY_FILE}.migrating.`;
/** A claimed legacy file older than this belongs to a migration that crashed; it is picked up again. */
const STALE_MIGRATION_MS = 60_000;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // exists, owned by someone else
  }
}

interface LockInfo {
  pid: number;
  token: string;
  at: number;
}

function readLock(path: string): LockInfo | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw?.token === "string") return { pid: Number(raw.pid), token: raw.token, at: Number(raw.at) };
  } catch {
    // unreadable: written by an older build, or being written right now
  }
  return undefined;
}

/** A held named lock (see `StateStore.tryLock`). */
export interface LockHandle {
  release(): void;
  /** Re-stamps the lock's age, while it is still ours and not yet stale. Long holders call this so a live owner is never robbed. */
  refresh(): boolean;
  /** Whether the lock on disk is still ours and within its stale window. */
  held(): boolean;
}

export interface RecordLike {
  sandboxId: string;
  version?: number;
}

/** The record changed (or was deleted) under us: our lock was taken over. Nothing was written. */
export class StaleWriteError extends Error {}

export type Mutation<T> = (current: T | undefined) => T | undefined;

export interface MutateResult<T> {
  /** The record as written, or the current one when nothing was written. */
  record: T | undefined;
  written: boolean;
  /** The id has a tombstone. */
  deleted: boolean;
}

export class StateStore<T extends RecordLike> {
  readonly dir: string;
  readonly recordsDir: string;
  private readonly write: (file: string, json: string) => void;
  /** Test hook: called right before the final version check of a write. */
  beforeCommit: ((file: string) => void) | undefined;
  /** How long to wait for a busy lock before giving up. */
  lockTimeoutMs = 5_000;

  constructor(dir: string, write: (file: string, json: string) => void = writeStateFile) {
    this.dir = dir;
    this.recordsDir = join(dir, "sandboxes");
    this.write = write;
  }

  fileFor(id: string): string {
    return join(this.recordsDir, `${encodeURIComponent(id)}.json`);
  }

  tombstoneFor(id: string): string {
    return join(this.recordsDir, `${encodeURIComponent(id)}.deleted`);
  }

  isDeleted(id: string): boolean {
    return existsSync(this.tombstoneFor(id));
  }

  /** One live record, or undefined when it does not exist, is tombstoned or is unreadable. */
  read(id: string): T | undefined {
    if (this.isDeleted(id)) return undefined;
    try {
      return JSON.parse(readFileSync(this.fileFor(id), "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  /** Every live record on disk. Unreadable files are skipped this round. */
  readAll(): T[] {
    let names: string[];
    try {
      names = readdirSync(this.recordsDir);
    } catch {
      return [];
    }
    const dead = new Set(names.filter((n) => n.endsWith(".deleted")).map((n) => n.slice(0, -".deleted".length)));
    const out: T[] = [];
    for (const n of names.sort()) {
      if (!n.endsWith(".json") || dead.has(n.slice(0, -".json".length))) continue;
      try {
        const rec = JSON.parse(readFileSync(join(this.recordsDir, n), "utf8")) as T;
        if (rec && typeof rec.sandboxId === "string") out.push(rec);
      } catch {
        // ignore
      }
    }
    return out;
  }

  /**
   * Compare-and-swap update of one record under its lock. `fn` gets the current record (undefined when
   * missing) and returns the new one, or undefined to write nothing. The store sets `version`.
   * Never writes a tombstoned id. Throws StaleWriteError if the record changed under us after the read
   * (our lock was taken over), and the write error if the write fails.
   */
  mutate(id: string, fn: Mutation<T>): MutateResult<T> {
    return this.withLock(id, () => {
      if (this.isDeleted(id)) return { record: undefined, written: false, deleted: true };
      const cur = this.read(id);
      const next = fn(cur);
      if (next === undefined) return { record: cur, written: false, deleted: false };
      const version = (cur?.version ?? 0) + 1;
      const rec = { ...next, sandboxId: id, version } as T;
      this.commit(id, cur?.version, rec);
      return { record: rec, written: true, deleted: false };
    });
  }

  /** Writes `rec` if the record on disk still has version `expected` (undefined = absent) and no tombstone. */
  private commit(id: string, expected: number | undefined, rec: T) {
    const file = this.fileFor(id);
    this.beforeCommit?.(file);
    const check = () => {
      if (this.isDeleted(id)) throw new StaleWriteError(`state for ${id} was deleted meanwhile`);
      const now = this.read(id);
      if (now?.version !== expected) {
        throw new StaleWriteError(`state for ${id} changed meanwhile (version ${now?.version} != ${expected})`);
      }
    };
    check();
    this.write(file, JSON.stringify(rec, null, 2));
  }

  /**
   * Deletes a record for good: writes its tombstone, then removes the record. Idempotent.
   * With `expectedVersion`, only if the record still has that version (else StaleWriteError).
   */
  remove(id: string, expectedVersion?: number): void {
    this.withLock(id, () => {
      if (!this.isDeleted(id)) {
        if (expectedVersion !== undefined) {
          const cur = this.read(id);
          if (cur && cur.version !== expectedVersion) {
            throw new StaleWriteError(`state for ${id} changed meanwhile (version ${cur.version} != ${expectedVersion})`);
          }
        }
        writeStateFile(this.tombstoneFor(id), JSON.stringify({ sandboxId: id, deletedAt: new Date().toISOString() }));
      }
      rmSync(this.fileFor(id), { force: true });
    });
  }

  /** Runs `fn` while holding the lock <dir>/<name>.lock (not a record's). Throws if it cannot be taken in time. */
  withNamedLock<R>(name: string, fn: () => R): R {
    const release = this.lock(join(this.dir, `${name}.lock`));
    try {
      return fn();
    } finally {
      release();
    }
  }

  /** Runs `fn` while holding the lock for `id`. Throws if the lock cannot be taken in time. */
  withLock<R>(id: string, fn: () => R): R {
    const release = this.lock(`${this.fileFor(id)}.lock`);
    try {
      return fn();
    } finally {
      release();
    }
  }

  private lock(path: string): () => void {
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      const release = this.acquire(path);
      if (release) return release;
      if (Date.now() > deadline) throw new Error(`state lock ${path} is busy`);
      sleepSync(5);
    }
  }

  /**
   * Takes the lock <dir>/<name>.lock without waiting (a lock whose holder is gone is taken over). Returns its
   * release, or undefined while another live process holds it. For long, async owners such as the GC pass:
   * one holder at a time across every process sharing the state dir.
   */
  tryLock(name: string, opts: { aliveStealMs?: number } = {}): LockHandle | undefined {
    const path = join(this.dir, `${name}.lock`);
    const steal = opts.aliveStealMs ?? ALIVE_LOCK_STEAL_MS;
    const token = randomUUID();
    const release = this.acquire(path, steal, token);
    if (!release) return undefined;
    const isHeld = () => {
      const info = readLock(path);
      return !!info && info.token === token && Date.now() - info.at < steal;
    };
    return {
      release,
      refresh: () => {
        // Rewrite `at` only while the lock is still ours and not yet past the stale takeover window.
        if (!isHeld()) return false;
        try {
          writeStateFile(path, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
          return true;
        } catch {
          return false;
        }
      },
      held: isHeld,
    };
  }

  /** One attempt at `path`: create it exclusively (after taking over a dead holder's lock). */
  private acquire(path: string, aliveStealMs = ALIVE_LOCK_STEAL_MS, token = randomUUID()): (() => void) | undefined {
    mkdirSync(dirname(path), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, "wx");
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
        } finally {
          closeSync(fd);
        }
        return () => {
          // Remove the lock only while it is still ours (it may have been taken over).
          if (readLock(path)?.token === token) rmSync(path, { force: true });
        };
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
      }
      if (attempt === 0) this.tryTakeOver(path, aliveStealMs);
    }
    return undefined;
  }

  /** Removes `path` if its holder is gone. Safe when several processes try this at once. */
  private tryTakeOver(path: string, aliveStealMs = ALIVE_LOCK_STEAL_MS) {
    const info = readLock(path);
    let age: number;
    try {
      age = Date.now() - (info ? info.at : statSync(path).mtimeMs);
    } catch {
      return; // released meanwhile
    }
    const dead = info ? !pidAlive(info.pid) : age > 1_000; // unreadable for a second: a crashed half-write
    if (!dead && age < aliveStealMs) return;
    // Move it aside atomically, then make sure we moved the lock we judged (not a fresh one).
    const aside = `${path}.stale.${process.pid}.${randomUUID().slice(0, 8)}`;
    try {
      renameSync(path, aside);
    } catch {
      return; // someone else got there first
    }
    const moved = readLock(aside);
    if (info && moved?.token !== info.token) {
      // A new holder's lock: put it back (link fails if yet another lock appeared; then CAS protects).
      try {
        linkSync(aside, path);
      } catch {
        // ignore
      }
    }
    rmSync(aside, { force: true });
  }

  /**
   * Moves records from a legacy <dir>/state.json into per-sandbox records, through `sanitize`.
   * Idempotent and safe when several processes start at once: the legacy file is claimed with an atomic
   * rename, an id that already has a record or a tombstone is skipped, and a partial migration is retried
   * only for ids that are still neither. Returns the number of records written.
   */
  migrateLegacy(sanitize: (rec: T) => T): number {
    const legacy = join(this.dir, LEGACY_FILE);
    const claims: string[] = [];
    const claimName = () => join(this.dir, `${MIGRATING}${process.pid}.${randomUUID().slice(0, 8)}`);
    if (existsSync(legacy)) {
      const claim = claimName();
      try {
        renameSync(legacy, claim);
        claims.push(claim);
      } catch {
        // another process claimed it first
      }
    }
    try {
      for (const n of readdirSync(this.dir)) {
        if (!n.startsWith(MIGRATING)) continue;
        const p = join(this.dir, n);
        if (claims.includes(p)) continue;
        try {
          if (Date.now() - statSync(p).mtimeMs > STALE_MIGRATION_MS) {
            const mine = claimName();
            renameSync(p, mine);
            claims.push(mine);
          }
        } catch {
          // someone else took it
        }
      }
    } catch {
      // no state dir yet
    }
    let written = 0;
    for (const claim of claims) {
      let saved: T[] = [];
      try {
        const parsed = JSON.parse(readFileSync(claim, "utf8"));
        if (Array.isArray(parsed)) saved = parsed.filter((r) => r && typeof r.sandboxId === "string");
      } catch {
        // unreadable legacy file: nothing to migrate
      }
      const pending: T[] = [];
      let failed: unknown;
      for (const rec of saved) {
        try {
          const clean = sanitize(rec);
          const r = this.mutate(clean.sandboxId, (cur) => (cur ? undefined : clean));
          if (r.written) written++;
        } catch (e) {
          failed ??= e;
          pending.push(rec);
        }
      }
      if (failed !== undefined) {
        // Keep only the rows that were not migrated, sanitized, for a later retry (tombstoned or already
        // migrated ids are skipped then anyway).
        try {
          writeStateFile(claim, JSON.stringify(pending.map(sanitize), null, 2));
        } catch {
          // keep the previous content
        }
        try {
          if (!existsSync(legacy)) renameSync(claim, legacy);
        } catch {
          // left as a claim; picked up as stale later
        }
        throw failed;
      }
      // The legacy file may hold credential-bearing URLs: never keep it once its records are safe.
      rmSync(claim, { force: true });
    }
    return written;
  }
}

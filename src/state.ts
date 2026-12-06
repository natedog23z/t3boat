// On-disk state shared by every t3boat process that uses the same state dir.
//
// Several MCP servers (one per T3 parent thread) can run at once against one state dir. Each sandbox
// therefore has its own file, <stateDir>/sandboxes/<id>.json, written atomically (unique temp file +
// rename). Read-modify-write of one record runs under a per-record O_EXCL lock file with stale-lock
// recovery, so two processes patching the same record merge instead of overwriting each other.
// The pre-0.2 single state.json is migrated once into per-sandbox files.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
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

/** A lock older than this is treated as left behind by a crashed process. Locks are held for microseconds. */
const STALE_LOCK_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;
const LEGACY_FILE = "state.json";
const MIGRATING = `${LEGACY_FILE}.migrating.`;
/** A claimed legacy file older than this belongs to a migration that crashed; it is picked up again. */
const STALE_MIGRATION_MS = 60_000;

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface RecordLike {
  sandboxId: string;
}

export class StateStore<T extends RecordLike> {
  readonly dir: string;
  readonly recordsDir: string;
  private readonly write: (file: string, json: string) => void;

  constructor(dir: string, write: (file: string, json: string) => void = writeStateFile) {
    this.dir = dir;
    this.recordsDir = join(dir, "sandboxes");
    this.write = write;
  }

  fileFor(id: string): string {
    return join(this.recordsDir, `${encodeURIComponent(id)}.json`);
  }

  /** One record, or undefined when it does not exist (or is unreadable). */
  read(id: string): T | undefined {
    try {
      return JSON.parse(readFileSync(this.fileFor(id), "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  exists(id: string): boolean {
    return existsSync(this.fileFor(id));
  }

  /** Every record on disk. Unreadable files (e.g. a write in progress elsewhere) are skipped this round. */
  readAll(): T[] {
    let names: string[];
    try {
      names = readdirSync(this.recordsDir);
    } catch {
      return [];
    }
    const out: T[] = [];
    for (const n of names.sort()) {
      if (!n.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(readFileSync(join(this.recordsDir, n), "utf8")) as T;
        if (rec && typeof rec.sandboxId === "string") out.push(rec);
      } catch {
        // ignore
      }
    }
    return out;
  }

  /** Writes one record (the caller has already redacted it). Throws on write errors. */
  put(rec: T): void {
    this.write(this.fileFor(rec.sandboxId), JSON.stringify(rec, null, 2));
  }

  /** Removes a record. Idempotent. */
  remove(id: string): void {
    rmSync(this.fileFor(id), { force: true });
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
    mkdirSync(dirname(path), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        const fd = openSync(path, "wx");
        try {
          writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
        } finally {
          closeSync(fd);
        }
        return () => rmSync(path, { force: true });
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
      }
      try {
        if (Date.now() - statSync(path).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(path); // left by a crashed process
          continue;
        }
      } catch {
        continue; // released between our open and stat
      }
      if (Date.now() > deadline) throw new Error(`state lock ${path} is busy`);
      sleepSync(5);
    }
  }

  /**
   * Moves records from a legacy <dir>/state.json into per-sandbox files, through `sanitize`.
   * Safe when several processes start at once: the legacy file is claimed with an atomic rename, so
   * exactly one process migrates it, and an existing per-sandbox file is never overwritten.
   * Returns the number of records written.
   */
  migrateLegacy(sanitize: (rec: T) => T): number {
    const legacy = join(this.dir, LEGACY_FILE);
    const claims: string[] = [];
    if (existsSync(legacy)) {
      const claim = join(this.dir, `${MIGRATING}${process.pid}.${randomUUID().slice(0, 8)}`);
      try {
        renameSync(legacy, claim);
        claims.push(claim);
      } catch {
        // another process claimed it first
      }
    }
    // A claim left by a process that crashed mid-migration.
    try {
      for (const n of readdirSync(this.dir)) {
        if (!n.startsWith(MIGRATING)) continue;
        const p = join(this.dir, n);
        if (claims.includes(p)) continue;
        try {
          if (Date.now() - statSync(p).mtimeMs > STALE_MIGRATION_MS) {
            const mine = join(this.dir, `${MIGRATING}${process.pid}.${randomUUID().slice(0, 8)}`);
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
        if (Array.isArray(parsed)) saved = parsed;
      } catch {
        // unreadable legacy file: nothing to migrate
      }
      let failed: unknown;
      for (const rec of saved) {
        if (!rec || typeof rec.sandboxId !== "string") continue;
        try {
          const clean = sanitize(rec);
          this.withLock(clean.sandboxId, () => {
            if (this.exists(clean.sandboxId)) return;
            this.put(clean);
            written++;
          });
        } catch (e) {
          failed ??= e;
        }
      }
      if (failed !== undefined) {
        // Keep the records: put the legacy file back (sanitized if possible) so a later start retries;
        // records already written are skipped then.
        try {
          writeStateFile(claim, JSON.stringify(saved.filter((r) => r && typeof r.sandboxId === "string").map(sanitize), null, 2));
        } catch {
          // keep the original content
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

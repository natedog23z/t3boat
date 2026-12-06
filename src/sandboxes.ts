// Lifecycle of boat sandboxes that act as linked T3 Code environments:
// create → install → serve → host → pair → link, and unlink → delete.
// State is persisted (one file per sandbox, see state.ts) so a restarted MCP server still reaps what it
// started, and several servers sharing one state dir see each other's sandboxes.

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BoatClient, BoatSandbox } from "./boat.ts";
import {
  MAX_ATTENTION_CHECKS,
  SCRIPT_DIR,
  T3_PORT,
  envFile,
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
import { StateStore, writeStateFile } from "./state.ts";
import { type LinkAccess, LocalT3 } from "./t3local.ts";

export { writeStateFile } from "./state.ts";

export type Phase = "creating" | "installing" | "starting" | "linking" | "ready" | "destroying" | "failed";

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
  /** Which manager is deleting this sandbox, so two reapers don't race on it. */
  reapClaim?: { by: string; at: string };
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
}

const LABEL = "t3boat";
/** A reap claim older than this is abandoned (its manager died); another manager may take over. */
const CLAIM_MINUTES = 5;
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
  /** Records whose last write failed: kept in memory so this process still cleans them up. */
  private readonly unsaved = new Set<string>();
  private reaping = false;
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
      const clean = sanitizeRecord(raw);
      if (JSON.stringify(clean) !== JSON.stringify(raw)) {
        try {
          this.store.withLock(clean.sandboxId, () => this.store.put(clean));
        } catch (e) {
          warn(`could not rewrite state for ${clean.sandboxId}: ${errorMessage(e)}`);
        }
      }
      const mine = this.sandboxes.get(clean.sandboxId);
      next.set(clean.sandboxId, mine ? Object.assign(mine, clean) : clean);
    }
    for (const id of this.unsaved) {
      const mine = this.sandboxes.get(id);
      if (mine && !next.has(id)) next.set(id, mine);
    }
    this.sandboxes = next;
  }

  /**
   * Merges `patch` (redacted) into the record on disk under its lock and writes it. A record that another
   * manager deleted is not brought back (it is dropped here too) unless `create` is set.
   * Throws on state write errors; `s` is updated in memory either way.
   */
  private persist(s: ManagedSandbox, patch: Partial<ManagedSandbox>, create = false) {
    const clean = redactDeep(patch);
    const id = s.sandboxId;
    let writeError: unknown;
    try {
      this.store.withLock(id, () => {
        const cur = this.store.read(id);
        if (!cur && !create && !this.unsaved.has(id)) {
          Object.assign(s, clean);
          this.sandboxes.delete(id); // removed by another manager
          return;
        }
        const merged = redactDeep({ ...s, ...cur, ...clean });
        Object.assign(s, merged);
        this.sandboxes.set(id, s);
        try {
          this.store.put(merged);
          this.unsaved.delete(id);
        } catch (e) {
          this.unsaved.add(id);
          writeError = e;
        }
      });
    } catch (e) {
      // lock trouble: keep the change in memory
      Object.assign(s, clean);
      this.unsaved.add(id);
      writeError = e;
    }
    if (writeError !== undefined) throw writeError;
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

  /** Forgets a record here and on disk. Never throws (cleanup paths). */
  private forget(s: ManagedSandbox) {
    this.sandboxes.delete(s.sandboxId);
    this.unsaved.delete(s.sandboxId);
    try {
      this.store.withLock(s.sandboxId, () => this.store.remove(s.sandboxId));
    } catch {
      try {
        this.store.remove(s.sandboxId);
      } catch (e) {
        warn(`could not remove state for ${s.sandboxId}: ${errorMessage(e)}`);
      }
    }
  }

  /**
   * Takes the right to delete `s` (one reaper at a time). False when the record is gone (another manager
   * already deleted it) or another live manager holds a fresh claim. State trouble never blocks cleanup.
   */
  private claim(s: ManagedSandbox): boolean {
    try {
      return this.store.withLock(s.sandboxId, () => {
        const cur = this.store.read(s.sandboxId);
        if (!cur) {
          if (this.unsaved.has(s.sandboxId)) return true;
          this.sandboxes.delete(s.sandboxId);
          return false;
        }
        const c = cur.reapClaim;
        if (c && c.by !== this.instanceId && minutesSince(c.at) < CLAIM_MINUTES) return false;
        const merged = { ...cur, reapClaim: { by: this.instanceId, at: new Date().toISOString() } };
        this.store.put(merged);
        Object.assign(s, merged);
        return true;
      });
    } catch {
      return true;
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

  /** Lifetime ceiling for `s` in minutes from createdAt (never below its initial TTL). */
  ceilingMinutes(s: ManagedSandbox): number {
    const own = Number.isFinite(s.maxTtlMinutes) && s.maxTtlMinutes! > 0 ? s.maxTtlMinutes! : this.ttlCeilingMinutes;
    return Math.max(Number(s.ttlMinutes) || 0, Math.min(own, this.ttlCeilingMinutes));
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
    // Owner allowlist, ref/sha syntax and size cap: all checked before any VM exists.
    validateCreateInput(opts, this.env);
    if (opts.expectedSha) opts = { ...opts, expectedSha: opts.expectedSha.toLowerCase() };
    await this.preflight();
    // Match the local client's version so both ends speak the same protocol.
    const t3Version = this.env.T3BOAT_T3_VERSION ?? (await this.t3.version());
    const ttlMinutes = opts.ttlMinutes ?? DEFAULT_TTL_MINUTES;
    const name = opts.name ?? `t3boat-${randomUUID().slice(0, 8)}`;

    progress(`creating boat sandbox ${name}`);
    const forwarded = Object.fromEntries(
      (this.env.T3BOAT_FORWARD_ENV ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k && this.env[k])
        .map((k) => [k, this.env[k]!]),
    );
    const env = { ...forwarded, ...opts.env };
    const created = await this.boat.createSandbox({
      name,
      ttlSeconds: ttlMinutes * 60,
      labels: { [LABEL]: "1", t3boatName: name },
      idempotencyKey: randomUUID(),
      ...(Object.keys(env).length ? { env } : {}),
      // Always explicit, so the size cap never depends on boat's default machine type.
      type: opts.size ?? DEFAULT_SIZE,
      ...(opts.boatEnvironment ? { environment: opts.boatEnvironment } : {}),
    });

    const createdMs = Date.now();
    const s: ManagedSandbox = {
      sandboxId: created.id,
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
      ...(Number.isFinite(opts.maxTtlMinutes) && opts.maxTtlMinutes! > 0 ? { maxTtlMinutes: opts.maxTtlMinutes } : {}),
      keepAlive: opts.keepAlive ?? false,
      sawThread: false,
    };
    s.maxTtlMinutes = this.ceilingMinutes(s);
    // From here on a VM exists: every failure (including state writes) goes through cleanup below.
    this.sandboxes.set(s.sandboxId, s);
    try {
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
   * Reads thread statuses on the VM and records activity. Returns true when the sandbox is in use: a thread
   * is running, or waits on the user (pending question, user input or approval). Waiting on the user is
   * not idle: it refreshes lastBusyAt and counts as busy for TTL extension.
   */
  async refresh(s: ManagedSandbox): Promise<boolean> {
    const r = await this.boat.exec(s.sandboxId, threadListCommand, 30);
    if (r.exitCode !== 0) throw new Error(r.stderr || r.stdout);
    const parsed = JSON.parse(r.stdout || "[]");
    const rows: Record<string, unknown>[] = (Array.isArray(parsed) ? parsed : []).filter((t) => t && typeof t === "object");
    const threads: ThreadInfo[] = rows.map((t) => ({
      threadId: String(t.threadId),
      ...(typeof t.title === "string" ? { title: t.title } : {}),
      status: String(t.status),
      ...(isAwaitingInput(t) ? { awaitingInput: true } : {}),
    }));
    // A turn that ended with a plain-text question is listed as "completed": check its last message.
    const candidates = rows
      .filter((t) => !isBusyThread(t) && !isAwaitingInput(t) && mayEndWithQuestion(t))
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
      .slice(0, MAX_ATTENTION_CHECKS)
      .map((t) => String(t.threadId));
    if (candidates.length) {
      const a = await this.boat.exec(s.sandboxId, threadAttentionCommand(candidates), 60).catch(() => undefined);
      for (const line of a?.stdout.split("\n") ?? []) {
        let row: any;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (row?.endedWithQuestion !== true && !(Number(row?.pendingRequestCount) > 0)) continue;
        const t = threads.find((x) => x.threadId === String(row.threadId));
        if (t) t.awaitingInput = true;
      }
    }
    const busy = threads.some((t) => isBusyThread(t) || t.awaitingInput === true);
    this.update(s, {
      threads,
      sawThread: s.sawThread || threads.length > 0,
      ...(busy ? { lastBusyAt: new Date().toISOString() } : {}),
    });
    return busy;
  }

  /**
   * Keeps a busy sandbox from hitting boat's auto-stop mid-task: when less than ttlMarginMinutes is left,
   * PATCHes the TTL so the deadline is ttlStepMinutes from now, but never past the ceiling (createdAt +
   * ceilingMinutes). At the ceiling it stops extending and logs once. A failed PATCH is logged and retried
   * on the next tick; it never throws.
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
    const target = Math.min(now + this.ttlStepMinutes * 60_000, ceilingAt);
    const ttlSeconds = Math.floor((target - now) / 1000);
    if (target - expires < 60_000 || ttlSeconds < 60) {
      if (!s.ttlCeilingReached) {
        log(
          `${s.name} reached its ${ceilingMin} min lifetime ceiling; not extending the TTL further ` +
            `(boat stops it at ${new Date(expires).toISOString()})`,
        );
        this.tryUpdate(s, { ttlCeilingReached: true, expiresAt: new Date(expires).toISOString() });
      }
      return;
    }
    try {
      await this.boat.updateSandbox(s.sandboxId, { ttlSeconds, extendOnly: true });
    } catch (e) {
      log(`could not extend the TTL of ${s.name} (retrying next tick): ${errorMessage(e)}`);
      return;
    }
    const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
    this.tryUpdate(s, { expiresAt, ttlExtendedAt: new Date(now).toISOString() });
    log(`extended ${s.name} TTL to ${expiresAt} (busy; ceiling ${new Date(ceilingAt).toISOString()})`);
  }

  /** Destroys `s` unless another manager is already on it or it is gone. Returns whether it ran. */
  private async reapOne(s: ManagedSandbox): Promise<boolean> {
    if (!this.claim(s)) return false;
    await this.destroy(s.sandboxId);
    return true;
  }

  /**
   * Auto-cleanup. A ready sandbox is destroyed when:
   *  - it ran at least one thread, none is busy or waiting on the user now, and the last activity was
   *    idleMinutes ago; or
   *  - no thread ever started within idleMinutes * 3 of becoming ready (forgotten sandbox).
   * keepAlive skips idle cleanup. While busy, the TTL is extended up to the lifetime ceiling.
   * Sandboxes that failed or were abandoned mid-setup are deleted too. boat's own TTL is the backstop.
   * Several managers may reap one state dir: deletes are claimed per record and idempotent.
   */
  async reap(log: (msg: string) => void = () => {}): Promise<void> {
    if (this.reaping) return;
    this.reaping = true;
    const say = (m: string) => {
      try {
        log(redact(m));
      } catch {
        // ignore
      }
    };
    try {
      for (const s of this.list()) {
        try {
          if (s.phase === "failed" || s.phase === "destroying") {
            if (await this.reapOne(s)) say(`reaped ${s.name} (${s.phase})`);
            continue;
          }
          if (s.phase !== "ready") {
            if (minutesSince(s.createdAt) > 30 && (await this.reapOne(s))) say(`reaped ${s.name} (stuck in ${s.phase})`);
            continue;
          }
          let info: BoatSandbox | undefined;
          let boatState: string;
          try {
            info = await this.boat.getSandbox(s.sandboxId);
            boatState = info.state;
          } catch (e: any) {
            boatState = e?.status === 404 ? "gone" : "unknown";
          }
          if (boatState === "gone" || boatState === "archived" || boatState === "archiving") {
            if (await this.reapOne(s)) say(`reaped ${s.name} (boat state ${boatState}, probably TTL)`);
            continue;
          }
          const busy = await this.refresh(s);
          if (!this.sandboxes.has(s.sandboxId)) continue; // deleted by another manager meanwhile
          if (busy) {
            await this.extendTtl(s, info, say);
            continue;
          }
          if (s.keepAlive) continue;
          const idleFor = minutesSince(s.lastBusyAt ?? s.createdAt);
          const limit = s.sawThread ? s.idleMinutes : s.idleMinutes * 3;
          if (idleFor >= limit && (await this.reapOne(s))) say(`reaped ${s.name}: idle ${idleFor.toFixed(1)} min`);
        } catch (e) {
          say(`reap check failed for ${s.name}: ${errorMessage(e)}`);
        }
      }
    } finally {
      this.reaping = false;
    }
  }

  /** Sandboxes carrying our label that this state file does not know (e.g. lost state). */
  async orphans(): Promise<string[]> {
    const live = await this.boat.listSandboxes(`${LABEL}=1`);
    this.reload();
    return live.filter((b) => !this.sandboxes.has(b.id) && b.state !== "archived").map((b) => b.id);
  }
}

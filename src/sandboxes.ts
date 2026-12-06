// Lifecycle of boat sandboxes that act as linked T3 Code environments:
// create → install → serve → host → pair → link, and unlink → delete.
// State is persisted so a restarted MCP server still reaps what it started.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BoatClient } from "./boat.ts";
import {
  BUSY_STATUSES,
  SCRIPT_DIR,
  T3_PORT,
  envFile,
  healthCommand,
  installScript,
  pairingCommand,
  parseGuardFailure,
  parseHeadSha,
  projectSetupCommand,
  shellQuote,
  startServerCommand,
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
import { type LinkAccess, LocalT3 } from "./t3local.ts";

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
  threads?: { threadId: string; title?: string; status: string }[];
}

export interface CreateOptions {
  repo?: string;
  ref?: string;
  /** Full 40-hex commit the clone must end up at; create fails (and deletes the VM) otherwise. */
  expectedSha?: string;
  name?: string;
  ttlMinutes?: number;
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
  "createSandbox" | "getSandbox" | "waitUntilReady" | "exec" | "execDetached" | "writeFile" | "host" | "listSandboxes" | "deleteSandbox"
>;

/** The local T3 operations the manager uses. */
export type LocalT3Api = Pick<LocalT3, "cli" | "home" | "linkedEnvironmentsEnabled" | "version" | "link" | "unlink" | "list">;

export interface ManagerOptions {
  t3?: LocalT3Api;
  /** Where state.json lives. Default $T3BOAT_STATE_DIR, else ~/.t3boat. */
  stateDir?: string;
  /** Provision and pair but don't link locally. Default $T3BOAT_SKIP_LINK === "1". */
  skipLink?: boolean;
  /** Env used for guards and forwarding. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Persists the (already redacted) state JSON. Default: atomic write to <stateDir>/state.json. */
  writeState?: (file: string, json: string) => void;
}

function writeStateFile(file: string, json: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, json);
  renameSync(tmp, file);
}

const LABEL = "t3boat";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const minutesSince = (iso: string) => (Date.now() - Date.parse(iso)) / 60_000;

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
  private readonly stateDir: string;
  private readonly stateFile: string;
  /** Test switch: provision the VM and create a pairing code, but don't link it locally. */
  private readonly skipLink: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly writeState: (file: string, json: string) => void;
  private sandboxes = new Map<string, ManagedSandbox>();
  private reaping = false;

  constructor(boat: BoatApi, opts: ManagerOptions = {}) {
    this.boat = boat;
    this.env = opts.env ?? process.env;
    this.t3 = opts.t3 ?? new LocalT3();
    this.stateDir = opts.stateDir ?? this.env.T3BOAT_STATE_DIR ?? join(homedir(), ".t3boat");
    this.stateFile = join(this.stateDir, "state.json");
    this.skipLink = opts.skipLink ?? this.env.T3BOAT_SKIP_LINK === "1";
    this.writeState = opts.writeState ?? writeStateFile;
    try {
      const saved: ManagedSandbox[] = JSON.parse(readFileSync(this.stateFile, "utf8"));
      let dirty = false;
      for (const s of saved) {
        // Records written before the credential guard may hold raw (credential-bearing) URLs.
        const clean = sanitizeRecord(s);
        dirty ||= JSON.stringify(clean) !== JSON.stringify(s);
        this.sandboxes.set(clean.sandboxId, clean);
      }
      if (dirty) this.trySave();
    } catch {
      // first run
    }
  }

  /** Writes state; every string is redacted on the way out. Throws on write errors. */
  private save() {
    this.writeState(this.stateFile, JSON.stringify(redactDeep([...this.sandboxes.values()]), null, 2));
  }

  /** `save` for cleanup paths: a state write error must never stop a VM delete. Returns the error, if any. */
  private trySave(): unknown {
    try {
      this.save();
      return undefined;
    } catch (e) {
      try {
        process.stderr.write(`[t3boat] could not write state: ${errorMessage(e)}\n`);
      } catch {
        // nothing left to report to
      }
      return e;
    }
  }

  /** Applies `patch` (redacted) and saves. Throws on state write errors. */
  update(s: ManagedSandbox, patch: Partial<ManagedSandbox>) {
    Object.assign(s, redactDeep(patch));
    this.save();
  }

  /** `update` that never throws (cleanup paths). */
  private tryUpdate(s: ManagedSandbox, patch: Partial<ManagedSandbox>) {
    try {
      Object.assign(s, redactDeep(patch));
    } catch {
      // keep the record as is
    }
    this.trySave();
  }

  list(): ManagedSandbox[] {
    return [...this.sandboxes.values()];
  }

  find(idOrEnv: string): ManagedSandbox | undefined {
    return (
      this.sandboxes.get(idOrEnv) ??
      this.list().find((s) => s.environmentId === idOrEnv || s.name === idOrEnv)
    );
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
    const ttlMinutes = opts.ttlMinutes ?? 120;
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

    const s: ManagedSandbox = {
      sandboxId: created.id,
      name,
      phase: "creating",
      createdAt: new Date().toISOString(),
      ...(opts.repo ? { repo: repoLabel(opts.repo) } : {}),
      ...(opts.ref ? { ref: opts.ref } : {}),
      ...(opts.expectedSha ? { expectedSha: opts.expectedSha } : {}),
      access: opts.access ?? "full-access",
      idleMinutes: opts.idleMinutes ?? 10,
      ttlMinutes,
      keepAlive: opts.keepAlive ?? false,
      sawThread: false,
    };
    // From here on a VM exists: every failure (including state writes) goes through cleanup below.
    this.sandboxes.set(s.sandboxId, s);
    try {
      this.save();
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
          this.sandboxes.delete(s.sandboxId);
          this.trySave();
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
    this.sandboxes.delete(s.sandboxId);
    this.trySave();
    return s;
  }

  async exec(idOrEnv: string, command: string, timeoutSeconds = 60) {
    const s = this.find(idOrEnv);
    if (!s) throw new Error(`no managed sandbox ${idOrEnv}`);
    // Command output leaves the process (tool/CLI output): redact it.
    return redactDeep(await this.boat.exec(s.sandboxId, command, timeoutSeconds));
  }

  /** Reads thread statuses on the VM and records activity. */
  async refresh(s: ManagedSandbox): Promise<void> {
    const r = await this.boat.exec(s.sandboxId, threadListCommand, 30);
    if (r.exitCode !== 0) throw new Error(r.stderr || r.stdout);
    const rows: any[] = JSON.parse(r.stdout || "[]");
    const threads = rows.map((t) => ({ threadId: t.threadId, title: t.title, status: String(t.status) }));
    const busy = threads.some((t) => BUSY_STATUSES.has(t.status));
    this.update(s, {
      threads,
      sawThread: s.sawThread || threads.length > 0,
      ...(busy ? { lastBusyAt: new Date().toISOString() } : {}),
    });
  }

  /**
   * Auto-cleanup. A ready sandbox is destroyed when:
   *  - it ran at least one thread, none is busy now, and the last activity was idleMinutes ago; or
   *  - no thread ever started within idleMinutes * 3 of becoming ready (forgotten sandbox).
   * Sandboxes that failed or were abandoned mid-setup are deleted too. boat's own TTL is the backstop.
   */
  async reap(log: (msg: string) => void = () => {}): Promise<void> {
    if (this.reaping) return;
    this.reaping = true;
    try {
      for (const s of this.list()) {
        try {
          if (s.phase === "failed" || s.phase === "destroying") {
            await this.destroy(s.sandboxId);
            log(`reaped ${s.name} (${s.phase})`);
            continue;
          }
          if (s.phase !== "ready") {
            if (minutesSince(s.createdAt) > 30) {
              await this.destroy(s.sandboxId);
              log(`reaped ${s.name} (stuck in ${s.phase})`);
            }
            continue;
          }
          const boatState = await this.boat.getSandbox(s.sandboxId).then((b) => b.state).catch((e) => (e.status === 404 ? "gone" : "unknown"));
          if (boatState === "gone" || boatState === "archived" || boatState === "archiving") {
            await this.destroy(s.sandboxId);
            log(`reaped ${s.name} (boat state ${boatState}, probably TTL)`);
            continue;
          }
          if (s.keepAlive) continue;
          await this.refresh(s);
          const busy = s.threads?.some((t) => BUSY_STATUSES.has(t.status));
          if (busy) continue;
          const idleFor = minutesSince(s.lastBusyAt ?? s.createdAt);
          const limit = s.sawThread ? s.idleMinutes : s.idleMinutes * 3;
          if (idleFor >= limit) {
            await this.destroy(s.sandboxId);
            log(`reaped ${s.name}: idle ${idleFor.toFixed(1)} min`);
          }
        } catch (e: any) {
          log(`reap check failed for ${s.name}: ${e.message}`);
        }
      }
    } finally {
      this.reaping = false;
    }
  }

  /** Sandboxes carrying our label that this state file does not know (e.g. lost state). */
  async orphans(): Promise<string[]> {
    const live = await this.boat.listSandboxes(`${LABEL}=1`);
    return live.filter((b) => !this.sandboxes.has(b.id) && b.state !== "archived").map((b) => b.id);
  }
}

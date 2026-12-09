// In-process fake of the boat REST client plus a fake local T3, for SandboxManager tests.
// No network, no child processes: every call is recorded so tests can assert on it.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoatError, type BoatSandbox, type BoatStopOperation, type CommandResult, type SavedSnapshot, parseBoatLimit } from "../../src/boat.ts";
import { HEAD_MARKER } from "../../src/bootstrap.ts";
import type { BoatApi, LocalT3Api } from "../../src/sandboxes.ts";

export interface FakeBoatOptions {
  /** HEAD the fake clone step reports; default: expectedSha from the command, else a fixed SHA. */
  headSha?: string | ((command: string) => string);
  /** Exit code of the clone step. */
  cloneExitCode?: number;
  /** Replaces the clone step's whole stdout. */
  cloneStdout?: string;
  /** The clone step's stderr (default empty). */
  cloneStderr?: string;
  /** Exit code of install.sh (non-zero = a non-guard setup failure). */
  installExitCode?: number;
}

/** sha256-shaped lockfile hashes for tests. */
export const LOCK_A = "a".repeat(64);
export const LOCK_B = "b".repeat(64);

/** A thread row as `t3 thread list --json` prints it (only the fields t3boat reads, plus extras). */
export type ThreadRow = Record<string, unknown> & { threadId: string; status: string };

export const DEFAULT_HEAD = "0123456789abcdef0123456789abcdef01234567";

/**
 * A boat 429 for a full limit, built like the real client builds it (`parseBoatLimit`): `rate_limited` (a start
 * window; boat sends `nextStartAt`) or `limit_reached` (sandboxes at once; boat sends only `Retry-After`).
 */
export function boatLimitError(
  code: "rate_limited" | "limit_reached" | "member_limit_reached",
  waitMs: number,
  opts: { now?: number; window?: string; limit?: number; cause?: string } = {},
): BoatError {
  const now = opts.now ?? Date.now();
  const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
  const body =
    code === "rate_limited"
      ? { window: opts.window ?? "hour", limit: opts.limit ?? 60, cause: opts.cause ?? "plan", nextStartAt: new Date(now + waitMs).toISOString(), retryAfterSeconds }
      : {};
  const message = code === "rate_limited" ? "start limit full" : "too many sandboxes at once";
  return new BoatError(429, code, message, false, retryAfterSeconds, parseBoatLimit(429, code, { code, ...body }, retryAfterSeconds, now));
}

export class FakeBoat implements BoatApi {
  readonly calls: { method: string; args: unknown[] }[] = [];
  readonly created: Parameters<BoatApi["createSandbox"]>[0][] = [];
  readonly deleted: string[] = [];
  readonly commands: string[] = [];
  /** PATCH /sandboxes/{id} calls, in order. */
  readonly updates: { id: string; input: { ttlSeconds: number; extendOnly?: boolean } }[] = [];
  /** Rows `t3 thread list --json` returns, per sandbox id (default: none). */
  threads: Record<string, ThreadRow[]> = {};
  /**
   * stdout of the `t3 thread show` attention check, per sandbox id (one JSON object per line).
   * Default: one "no question" line per requested thread.
   */
  attention: Record<string, string> = {};
  /** Extra fields getSandbox returns, per sandbox id (e.g. archiveAfter, state). */
  info: Record<string, Partial<BoatSandbox>> = {};
  /** When set, updateSandbox throws it. */
  updateError: Error | undefined;
  /** Per PATCH (in order): how long after the call boat applies the relative TTL. Default 0. */
  applyDelaysMs: number[] = [];
  /** Projects the fake thread list reports as listed, per sandbox id (default 1). */
  projects: Record<string, number> = {};
  /** Replaces the whole `t3 thread list` result, per sandbox id. */
  listResult: Record<string, CommandResult> = {};
  /** Sandbox ids getSandbox answers with 404 (boat no longer knows them). */
  readonly gone = new Set<string>();
  /** Saved snapshots boat holds, by name. */
  readonly saved = new Map<string, SavedSnapshot>();
  /** Saved-snapshot names deleted, in order. */
  readonly deletedSnapshots: string[] = [];
  /** POST /saved-snapshots calls. */
  readonly saves: { sandboxId: string; name: string }[] = [];
  /** POST /sandboxes/{id}/resume calls. */
  readonly resumes: { id: string; input: { ttlSeconds?: number } }[] = [];
  /** Statuses the next saves report: first the POST answer, then one per GET (default: ready at once). */
  saveStatuses: string[] = [];
  /** The checkout's lockfile as `lockfileCommand` reports it (null: none). Per sandbox overrides in `locks`. */
  lock: { lockfile: string; hash: string } | null = { lockfile: "package-lock.json", hash: LOCK_A };
  locks: Record<string, { lockfile: string; hash: string } | null> = {};
  /** Exit code of the dependency install. */
  depsExitCode = 0;
  /** Output of the dependency install. */
  depsStdout = "added 1 package\n";
  /** When set, getSavedSnapshot throws it. */
  getSavedError: Error | undefined;
  /** Exit code of the bake's tool check (t3, claude, codex present). */
  toolsExitCode = 0;
  /** PATCH /sandboxes/{id} label replacements, in order. */
  readonly labelSets: { id: string; labels: Record<string, string> }[] = [];
  /** When set, setLabels throws it. */
  setLabelsError: Error | undefined;
  /** Errors the next createSandbox / resumeSandbox calls throw, in order, before acting (e.g. boatLimitError). */
  startRefusals: Error[] = [];
  /** Like boat's concurrency limit: sandboxes running at once (created or resumed, not stopped or deleted). */
  maxRunning: number | undefined;
  /** The fake boat's clock (for the concurrency refusal's retry time). */
  now: () => number = () => Date.now();
  /** Retry-After of the fake's concurrency refusal, in seconds (boat sends 30). */
  concurrencyRetryAfterSeconds = 30;
  /** Sandboxes the fake counts as running (toward `maxRunning`). */
  readonly running = new Set<string>();
  /** POST /sandboxes/{id}/stop calls. */
  readonly stops: string[] = [];
  /** When set, stopSandbox throws it (boat answered the stop with an error). */
  stopError: Error | undefined;
  /** When set, the stop is refused: the sandbox keeps running and carries this stop operation. */
  stopRefusal: BoatStopOperation | undefined;
  /** GET reads a stop stays `archiving` before boat reports `archived` (default 1). */
  stopReads = 1;
  /** Exit code of the command that stops the old t3 serve before a resume restarts it (default 0). */
  serveStopExitCode = 0;
  private readonly stopping = new Map<string, number>();
  private next = 1;

  private readonly opts: FakeBoatOptions;

  constructor(opts: FakeBoatOptions = {}) {
    this.opts = opts;
  }

  private record(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
  }

  /** A queued start refusal, else boat's concurrency limit when `maxRunning` is full. */
  private refuseStart() {
    const refusal = this.startRefusals.shift();
    if (refusal) throw refusal;
    if (this.maxRunning !== undefined && this.running.size >= this.maxRunning) {
      throw boatLimitError("limit_reached", this.concurrencyRetryAfterSeconds * 1000, { now: this.now() });
    }
  }

  async createSandbox(input: Parameters<BoatApi["createSandbox"]>[0]): Promise<BoatSandbox> {
    this.record("createSandbox", input);
    this.refuseStart();
    this.created.push(input);
    if (input.from !== undefined && this.saved.get(input.from)?.status !== "ready") {
      throw Object.assign(new Error(`boat 404 snapshot_not_found: ${input.from}`), { status: 404 });
    }
    const id = `sbx_${this.next++}`;
    this.running.add(id);
    return { id, state: "starting", name: input.name };
  }

  async stopSandbox(id: string): Promise<{ status?: string; sandbox?: BoatSandbox; operation?: BoatStopOperation }> {
    this.record("stopSandbox", id);
    this.stops.push(id);
    if (this.stopError) throw this.stopError;
    if (this.gone.has(id)) throw Object.assign(new Error(`boat 404 not_found: ${id}`), { status: 404 });
    if (this.stopRefusal) {
      // boat keeps the sandbox running; the refusal shows on its stop operation.
      this.info[id] = { ...this.info[id], stop: { ...this.stopRefusal } };
      return { status: "archiving", operation: { ...this.stopRefusal } };
    }
    const { stop: _s, ...rest } = this.info[id] ?? {};
    this.info[id] = { ...rest, state: "archiving", stop: { id: `stop_${id}`, status: "pending", error: null } };
    this.stopping.set(id, this.stopReads);
    return { status: "archiving", operation: { id: `stop_${id}`, status: "pending", error: null } };
  }

  async getSandbox(id: string): Promise<BoatSandbox> {
    this.record("getSandbox", id);
    if (this.gone.has(id)) throw Object.assign(new Error(`boat 404 not_found: ${id}`), { status: 404 });
    const left = this.stopping.get(id);
    if (left !== undefined) {
      // a stop in progress: archiving for `stopReads` reads, then archived with a fresh stoppedAt
      if (left > 0) this.stopping.set(id, left - 1);
      else {
        this.stopping.delete(id);
        this.running.delete(id);
        this.info[id] = { ...this.info[id], state: "archived", stoppedAt: new Date().toISOString(), stop: { id: `stop_${id}`, status: "completed", error: null } };
      }
    }
    // Like boat: a sandbox always carries a labels object (empty when none were set).
    return { id, state: "ready", labels: {}, ...this.info[id] };
  }

  async waitUntilReady(id: string): Promise<BoatSandbox> {
    this.record("waitUntilReady", id);
    return { id, state: "ready" };
  }

  async exec(id: string, command: string, timeoutSeconds?: number): Promise<CommandResult> {
    this.record("exec", id, command, timeoutSeconds);
    this.commands.push(command);
    if (command.includes("install.sh")) {
      const exitCode = this.opts.installExitCode ?? 0;
      return { exitCode, stdout: exitCode ? "boom\n" : "[t3boat] install done\n", stderr: "" };
    }
    if (command.includes("/.well-known/t3/environment")) return { exitCode: 0, stdout: "{}", stderr: "" };
    if (command.includes("T3BOAT_SERVE_STOPPED")) {
      return this.serveStopExitCode
        ? { exitCode: this.serveStopExitCode, stdout: "", stderr: "t3boat: the old t3 serve did not stop (lock holders: 42 )\n" }
        : { exitCode: 0, stdout: "T3BOAT_SERVE_STOPPED\n", stderr: "" };
    }
    if (command.includes(" clone --quiet ")) {
      const head =
        typeof this.opts.headSha === "function"
          ? this.opts.headSha(command)
          : (this.opts.headSha ?? command.match(/checkout --quiet --detach '([0-9a-f]{40})'/)?.[1] ?? DEFAULT_HEAD);
      return {
        exitCode: this.opts.cloneExitCode ?? 0,
        stdout: this.opts.cloneStdout ?? `${HEAD_MARKER}${head}\nAdded project 11111111-2222-3333-4444-555555555555 (repo) at /home/user/repo.\n`,
        stderr: this.opts.cloneStderr ?? "",
      };
    }
    if (command.includes("auth pairing create")) return { exitCode: 0, stdout: '{"credential":"PAIRCODE"}', stderr: "" };
    if (command.includes("T3BOAT_TOOLS=ok")) {
      return this.toolsExitCode
        ? { exitCode: this.toolsExitCode, stdout: "", stderr: "t3boat: codex is not installed or does not run\n" }
        : { exitCode: 0, stdout: "T3BOAT_TOOLS=ok\n", stderr: "" };
    }
    if (command.includes("T3BOAT_LOCK=")) {
      const lock = id in this.locks ? this.locks[id] : this.lock;
      return { exitCode: 0, stdout: lock ? `T3BOAT_LOCK=${lock.lockfile}:${lock.hash}\n` : "T3BOAT_LOCK=none\n", stderr: "" };
    }
    if (command.includes("npm ci") || command.includes("--frozen-lockfile")) {
      return { exitCode: this.depsExitCode, stdout: this.depsStdout, stderr: "" };
    }
    if (command.includes("scrubbed")) return { exitCode: 0, stdout: "[t3boat] scrubbed\n", stderr: "" };
    if (command.includes("thread list") && this.listResult[id]) return this.listResult[id]!;
    if (command.includes("thread list")) {
      // Like the real command: thread rows, then how many projects were listed (one checkout).
      return { exitCode: 0, stdout: JSON.stringify([...(this.threads[id] ?? []), { t3boatProjectsScanned: this.projects[id] ?? 1 }]), stderr: "" };
    }
    if (command.includes("thread show")) {
      if (this.attention[id] !== undefined) return { exitCode: 0, stdout: this.attention[id]!, stderr: "" };
      // Default: every requested thread was re-read unchanged and did not end with a question.
      const ids = [...(command.match(/for t in (.*?); do/)?.[1] ?? "").matchAll(/'([^']*)'/g)].map((m) => m[1]);
      const stdout = ids
        .map((t) => {
          const row = (this.threads[id] ?? []).find((r) => r.threadId === t);
          return JSON.stringify({ ...this.showRow(row), threadId: t, pendingRequestCount: 0, endedWithQuestion: false });
        })
        .join("\n");
      return { exitCode: 0, stdout, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  /** The fields `t3 thread show` reports for a listed thread (as the attention check echoes them). */
  showRow(row: ThreadRow | undefined): Record<string, unknown> {
    if (!row) return {};
    const { status, settled, latestRunId, updatedAt } = row;
    return { status, settled, latestRunId, updatedAt, activeRunId: null };
  }

  async execDetached(id: string, command: string): Promise<string | undefined> {
    this.record("execDetached", id, command);
    return "proc_1";
  }

  async writeFile(id: string, path: string, content: string): Promise<void> {
    this.record("writeFile", id, path, content);
  }

  async host(id: string, port: number): Promise<string> {
    this.record("host", id, port);
    return `https://${id}-${port}.example.test/`;
  }

  async updateSandbox(id: string, input: { ttlSeconds: number; extendOnly?: boolean }): Promise<BoatSandbox> {
    this.record("updateSandbox", id, input);
    if (this.updateError) throw this.updateError;
    this.updates.push({ id, input });
    const delay = this.applyDelaysMs.shift() ?? 0;
    return { id, state: "ready", archiveAfter: new Date(Date.now() + delay + input.ttlSeconds * 1000).toISOString() };
  }

  async listSandboxes(label: string): Promise<BoatSandbox[]> {
    this.record("listSandboxes", label);
    return [];
  }

  async setLabels(id: string, labels: Record<string, string>): Promise<BoatSandbox> {
    this.record("setLabels", id, labels);
    if (this.setLabelsError) throw this.setLabelsError;
    this.labelSets.push({ id, labels });
    this.info[id] = { ...this.info[id], labels: { ...labels } };
    return { id, state: "ready", labels };
  }

  async resumeSandbox(id: string, input: { ttlSeconds?: number } = {}): Promise<BoatSandbox> {
    this.record("resumeSandbox", id, input);
    this.refuseStart();
    this.resumes.push({ id, input });
    this.running.add(id);
    // boat starts it again: later reads report it live (no stoppedAt).
    const { stoppedAt: _s, ...rest } = this.info[id] ?? {};
    this.info[id] = { ...rest, state: "ready" };
    return { id, state: "provisioning" };
  }

  async saveSnapshot(sandboxId: string, name: string): Promise<SavedSnapshot> {
    this.record("saveSnapshot", sandboxId, name);
    this.saves.push({ sandboxId, name });
    const status = this.saveStatuses.shift() ?? "ready";
    const snap: SavedSnapshot = {
      name,
      status,
      sourceSandboxId: sandboxId,
      createdAt: new Date().toISOString(),
      ...(status === "ready" ? { snapshotId: `snap_${name}` } : {}),
      ...(status === "failed" ? { error: "disk full" } : {}),
    };
    this.saved.set(name, snap);
    return { ...snap };
  }

  async getSavedSnapshot(name: string): Promise<SavedSnapshot> {
    this.record("getSavedSnapshot", name);
    if (this.getSavedError) throw this.getSavedError;
    const snap = this.saved.get(name);
    if (!snap) throw Object.assign(new Error(`boat 404 snapshot_not_found: ${name}`), { status: 404 });
    if (snap.status === "saving") {
      const next = this.saveStatuses.shift() ?? "ready";
      snap.status = next;
      if (next === "ready") snap.snapshotId = `snap_${name}`;
      if (next === "failed") snap.error = "disk full";
    }
    return { ...snap };
  }

  async deleteSavedSnapshot(name: string): Promise<void> {
    this.record("deleteSavedSnapshot", name);
    this.deletedSnapshots.push(name);
    this.saved.delete(name);
  }

  async deleteSandbox(id: string): Promise<void> {
    this.record("deleteSandbox", id);
    this.deleted.push(id);
    this.running.delete(id);
  }
}

export class FakeT3 implements LocalT3Api {
  readonly cli = "fake-t3";
  readonly home = "/nonexistent/fake-t3-home";
  readonly links: string[] = [];
  readonly unlinks: string[] = [];
  linkedEnvironmentsEnabled() {
    return true;
  }
  async version() {
    return "0.0.0-test";
  }
  async link(url: string) {
    this.links.push(url);
    return { environmentId: `env_${this.links.length}`, url };
  }
  async unlink(environmentId: string) {
    this.unlinks.push(environmentId);
  }
  async list() {
    return [];
  }
}

/** A fresh temp state dir; call the returned cleanup when done. */
export function tempStateDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "t3boat-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

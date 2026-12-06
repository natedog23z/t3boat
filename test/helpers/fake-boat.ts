// In-process fake of the boat REST client plus a fake local T3, for SandboxManager tests.
// No network, no child processes: every call is recorded so tests can assert on it.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoatSandbox, CommandResult } from "../../src/boat.ts";
import { FINAL_SCAN, HEAD_MARKER, mayEndWithQuestion } from "../../src/bootstrap.ts";
import type { BoatApi, LocalT3Api } from "../../src/sandboxes.ts";

export interface FakeBoatOptions {
  /** HEAD the fake clone step reports; default: expectedSha from the command, else a fixed SHA. */
  headSha?: string | ((command: string) => string);
  /** Exit code of the clone step. */
  cloneExitCode?: number;
  /** Replaces the clone step's whole stdout. */
  cloneStdout?: string;
  /** Exit code of install.sh (non-zero = a non-guard setup failure). */
  installExitCode?: number;
}

/** A thread row as `t3 thread list --json` prints it (only the fields t3boat reads, plus extras). */
export type ThreadRow = Record<string, unknown> & { threadId: string; status: string };

export const DEFAULT_HEAD = "0123456789abcdef0123456789abcdef01234567";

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
  /** Replaces the whole final-scan (`finalScanCommand`) result, per sandbox id. */
  finalScanResult: Record<string, CommandResult> = {};
  /**
   * Runs inside the final scan, after its first listing and before its question checks and second
   * listing (e.g. add a thread, or stall the scan by returning a promise).
   */
  duringFinalScan: ((id: string) => void | Promise<void>) | undefined;
  private next = 1;

  private readonly opts: FakeBoatOptions;

  constructor(opts: FakeBoatOptions = {}) {
    this.opts = opts;
  }

  private record(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
  }

  async createSandbox(input: Parameters<BoatApi["createSandbox"]>[0]): Promise<BoatSandbox> {
    this.record("createSandbox", input);
    this.created.push(input);
    return { id: `sbx_${this.next++}`, state: "starting", name: input.name };
  }

  async getSandbox(id: string): Promise<BoatSandbox> {
    this.record("getSandbox", id);
    return { id, state: "ready", ...this.info[id] };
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
    if (command.includes(" clone --quiet ")) {
      const head =
        typeof this.opts.headSha === "function"
          ? this.opts.headSha(command)
          : (this.opts.headSha ?? command.match(/checkout --quiet --detach '([0-9a-f]{40})'/)?.[1] ?? DEFAULT_HEAD);
      return {
        exitCode: this.opts.cloneExitCode ?? 0,
        stdout: this.opts.cloneStdout ?? `${HEAD_MARKER}${head}\nAdded project 11111111-2222-3333-4444-555555555555 (repo) at /home/user/repo.\n`,
        stderr: "",
      };
    }
    if (command.includes("auth pairing create")) return { exitCode: 0, stdout: '{"credential":"PAIRCODE"}', stderr: "" };
    if (command.includes(FINAL_SCAN.first)) return this.finalScan(id);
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

  /** Like the real `finalScanCommand`: list, (hook), question checks on the first listing, list again. */
  private async finalScan(id: string): Promise<CommandResult> {
    if (this.finalScanResult[id]) return this.finalScanResult[id]!;
    const list = () => JSON.stringify([...(this.threads[id] ?? []), { t3boatProjectsScanned: this.projects[id] ?? 1 }]);
    const first = list();
    await this.duringFinalScan?.(id);
    const ids = (JSON.parse(first) as Record<string, unknown>[])
      .filter((r) => typeof r.threadId === "string" && mayEndWithQuestion(r))
      .map((r) => String(r.threadId));
    const attention =
      this.attention[id] !== undefined
        ? this.attention[id]!.split("\n").filter((l) => l.trim())
        : ids.map((t) => {
            const row = (this.threads[id] ?? []).find((r) => r.threadId === t);
            return JSON.stringify({ ...this.showRow(row), threadId: t, pendingRequestCount: 0, endedWithQuestion: false });
          });
    const stdout = [
      `${FINAL_SCAN.first}${first}`,
      ...attention.map((l) => `${FINAL_SCAN.attention}${l}`),
      `${FINAL_SCAN.second}${list()}`,
    ].join("\n");
    return { exitCode: 0, stdout, stderr: "" };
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

  async deleteSandbox(id: string): Promise<void> {
    this.record("deleteSandbox", id);
    this.deleted.push(id);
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

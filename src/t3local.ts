// Wrappers around the local T3 Code CLI (`t3`), used to link and unlink peers.
// Works with the standalone `t3` install and the desktop app's `t3` shim.
// `t3 environment link` writes the local database directly, so the running
// desktop server picks a new link up without a restart.

import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactWith } from "./redact.ts";

const run = promisify(execFile);

export type LinkAccess = "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";

export interface LinkedEnvironment {
  environmentId: string;
  label?: string;
  url?: string;
  [key: string]: unknown;
}

/** `t3` on PATH (standalone install or the desktop app's shim), else the desktop shim in ~/.t3/bin. */
function findCli(): string {
  try {
    const onPath = execFileSync("sh", ["-c", "command -v t3"], { encoding: "utf8" }).trim();
    if (onPath) return onPath;
  } catch {
    // not on PATH
  }
  const shim = join(homedir(), ".t3", "bin", "t3");
  return existsSync(shim) ? shim : "t3";
}

/** Values of secret-bearing flags in a `t3` argument list (e.g. the pairing code). */
export function secretArgs(args: string[]): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (/^--(pairing-code|token|password|secret|credential)$/.test(a) && args[i + 1]) out.push(args[i + 1]!);
    const m = a.match(/^--(?:pairing-code|token|password|secret|credential)=(.+)$/);
    if (m) out.push(m[1]!);
  });
  return out;
}

// T3 0.1.16 has no JSON mode for policy show. Accept only a recognized,
// synchronized policy report. Never include raw policy or CLI output in errors.
function peerPolicyProblem(output: string): string | null {
  const report = output.trim().replaceAll("\r\n", "\n");
  const unknown = "Cannot verify the running T3 link policy. Check t3 policy show for this T3 home.";
  const match = report.match(/^The running server \(pid \d+, started [^)]+\) (.+)$/m);
  if (!match || !report.endsWith(match[0])) return unknown;
  if (report.startsWith("No managed policy on this machine.") &&
      match[1] === "runs without a policy, as installed.") return null;
  if (!report.startsWith("Managed by ") || match[1] !== "loaded this policy.") return unknown;
  const body = report.slice(0, match.index).trimEnd();
  const limits = body.split("\nLimits:\n");
  if (limits.length === 1 && !/limits:|linkedEnvironments/i.test(body)) return null;
  if (limits.length !== 2) return unknown;
  try {
    const data = JSON.parse(limits[1]);
    if (!data || typeof data !== "object" || Array.isArray(data)) return unknown;
    if (data.linkedEnvironments === false) return "Managed T3 policy prohibits linked environments.";
    return data.linkedEnvironments === undefined || data.linkedEnvironments === true ? null : unknown;
  } catch {
    return unknown;
  }
}

export class LocalT3 {
  readonly cli: string;
  readonly home: string;

  /** Explicit --base-dir only when the user chose one; otherwise the CLI's own default (~/.t3). */
  private readonly baseDirArgs: string[];

  constructor() {
    this.cli = process.env.T3BOAT_T3_CLI ?? findCli();
    const explicit = process.env.T3BOAT_T3_HOME ?? process.env.T3CODE_HOME;
    this.home = explicit ?? join(homedir(), ".t3");
    this.baseDirArgs = explicit ? ["--base-dir", explicit] : [];
  }

  private async t3(args: string[], timeoutMs = 90_000): Promise<string> {
    try {
      const { stdout } = await run(this.cli, [...args, ...this.baseDirArgs], {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      });
      return stdout;
    } catch (e: any) {
      // The subprocess can echo its arguments (a pairing code) or print credentials: redact the
      // literal secret arguments and every known credential shape before the text goes anywhere.
      const detail = redactWith((e.stderr || e.stdout || e.message || "").toString().trim(), secretArgs(args));
      throw new Error(`\`t3 ${args.slice(0, 2).join(" ")}\` failed: ${detail}`);
    }
  }

  async version(): Promise<string> {
    const { stdout } = await run(this.cli, ["--version"], { timeout: 30_000 }).catch((e: any) => {
      throw new Error(`\`t3 --version\` failed: ${redactWith(String(e?.message ?? e), [])}`);
    });
    const m = stdout.match(/v?(\d+\.\d+\.\d+)/);
    if (!m) throw new Error(`cannot parse t3 version from "${redactWith(stdout.trim(), [])}"`);
    return m[1];
  }

  /** Check the same CLI and T3 home that will create the link, before any rental. */
  async checkLinks(version?: string): Promise<{ count: number } | { problem: string }> {
    const v = version ?? await this.version().catch(() => "");
    if (!/^\d+\.\d+\.\d+$/.test(v)) return { problem: "Cannot verify the local T3 version." };
    const [major, minor, patch] = v.split(".").map(Number);
    if (major === 0 && (minor === 0 || (minor === 1 && patch < 16))) {
      const path = join(this.home, "userdata", "settings.json");
      try {
        const settings = JSON.parse(readFileSync(path, "utf8"));
        if (settings?.linkedEnvironmentsEnabled !== true) {
          return { problem: `T3 ${v} requires Linked environments in Settings → Labs (${path}).` };
        }
      } catch {
        return { problem: `Cannot read valid legacy T3 settings at ${path}.` };
      }
    } else {
      // 0.1.16 retired the user flag. An empty list is normal before the first rental
      // and does not establish permission. Check the running server's policy separately.
      const policy = await this.t3(["policy", "show"], 15_000).catch(() => "");
      const problem = peerPolicyProblem(policy);
      if (problem) return { problem };
    }
    try {
      return { count: (await this.list()).length };
    } catch {
      return { problem: "Cannot read T3 peer links. Check t3 environment list --json." };
    }
  }

  async link(url: string, pairingCode: string, access: LinkAccess): Promise<LinkedEnvironment> {
    const out = await this.t3(["environment", "link", url, "--pairing-code", pairingCode, "--access", access]);
    // "Linked <label> (<environmentId>) with <access> access, until <iso>."
    const m = out.match(/Linked (.*) \(([^)\s]+)\) with/);
    const listed = await this.list().catch(() => []);
    const byId = m ? listed.find((l) => l.environmentId === m[2]) : undefined;
    const byUrl = listed.find((l) => JSON.stringify(l).includes(new URL(url).host));
    const found = byId ?? byUrl;
    if (found) return found;
    if (m) return { environmentId: m[2], label: m[1], url };
    throw new Error(`linked, but could not read the environment id from: ${redactWith(out.trim(), [pairingCode])}`);
  }

  async list(): Promise<LinkedEnvironment[]> {
    const out = await this.t3(["environment", "list", "--json"]);
    const parsed = JSON.parse(out);
    const rows: any[] = Array.isArray(parsed) ? parsed : (parsed?.links ?? parsed?.environments);
    if (!Array.isArray(rows)) throw new Error("Unexpected T3 environment list response");
    return rows.map((r) => ({ ...r, environmentId: r.environmentId ?? r.id }));
  }

  async unlink(environmentId: string): Promise<void> {
    try {
      await this.t3(["environment", "unlink", environmentId]);
    } catch (e: any) {
      if (/not.?found|unknown|no such/i.test(e.message)) return;
      throw e;
    }
  }
}

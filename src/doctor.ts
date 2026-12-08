// `t3boat doctor` / `boat_doctor`: checks the setup without printing secrets. Every value in the report
// is a yes/no, a status, a setting or a count; the report also goes through the redactor on output.

import { type AiProxySettings, BoatError } from "./boat.ts";
import { allowedOwners, maxSize, sshReposAllowed } from "./guards.ts";
import { type SnapshotSettings, snapshotSettings } from "./golden.ts";
import { type StartLimits, startLimitsFromEnv } from "./pacing.ts";
import { redact } from "./redact.ts";
import {
  DEFAULT_GC_INTERVAL_MINUTES,
  DEFAULT_PARKED_GC_HOURS,
  DEFAULT_TTL_CEILING_MINUTES,
  DEFAULT_TTL_MINUTES,
  DEFAULT_UNKNOWN_CEILING_MINUTES,
} from "./sandboxes.ts";
import type { LocalT3Api } from "./sandboxes.ts";

export type CheckStatus = "ok" | "fail" | "unknown" | "info";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do when status is fail or unknown. */
  fix?: string;
}

export interface DoctorReport {
  /** True when no check failed (and, in strict mode, none is unknown). */
  ok: boolean;
  /** Strict mode: an unknown check (e.g. an unreadable AI proxy switch) is a failure, not a warning. */
  strict: boolean;
  /** Names of unknown checks that count as warnings (non-strict mode only). */
  warnings: string[];
  checks: DoctorCheck[];
  /** Effective settings, reported as values (not checks). */
  settings: {
    allowedOwners: string[];
    allowSshRepos: boolean;
    maxSize: string;
    ttlCeilingMinutes: number;
    ttlDefaultMinutes: number;
    unknownCeilingMinutes: number;
    parkedGcHours: number;
    gcIntervalMinutes: number;
    startLimits: StartLimits;
    /** Golden boot: snapshot max age, stale handling and how many are kept per key. */
    snapshots: SnapshotSettings;
  };
}

/** The boat calls the doctor makes. */
export interface DoctorBoat {
  ping(): Promise<void>;
  getAiProxy(): Promise<AiProxySettings>;
}

export interface DoctorDeps {
  /** undefined when BOAT_API_KEY is not set. */
  boat: DoctorBoat | undefined;
  t3: Pick<LocalT3Api, "cli" | "home" | "version" | "linkedEnvironmentsEnabled" | "list">;
  env: NodeJS.ProcessEnv;
  /** Treat unknown checks as failures. Default: T3BOAT_DOCTOR_STRICT=1. */
  strict?: boolean;
}

/** A positive finite number from an env string, else `fallback` (the manager's own parsing). */
const envNumber = (v: string | undefined, fallback: number) => {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * A fixed description of a failed call: the HTTP status and boat's error code (when it is a plain
 * identifier), never upstream message text, which can carry account details such as an email address.
 */
function describeFailure(e: unknown): string {
  if (e instanceof BoatError) {
    const code = e.code && /^[A-Za-z0-9_.-]{1,64}$/.test(e.code) ? ` ${e.code}` : "";
    return redact(`boat answered HTTP ${e.status}${code}`);
  }
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return "the request timed out";
  if (e instanceof TypeError) return "boat could not be reached (network error)";
  return "boat sent an unexpected response";
}

const PROXY_FIX =
  "Turn on boat's AI credentials proxy: dashboard > Agents & Proxying > Proxying tab, or `boat ai proxy on` " +
  "(`boat --org <org> ai proxy on` for an organization wallet). Sandboxes then get placeholder AI keys, never real ones.";

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const { env } = deps;
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  // 1. boat key: present, and accepted by boat.
  if (!deps.boat) {
    add({ name: "boatKeySet", status: "fail", detail: "BOAT_API_KEY is not set", fix: "Create one with `boat api-key create t3boat --preset ci` and export BOAT_API_KEY." });
  } else {
    add({ name: "boatKeySet", status: "ok", detail: "BOAT_API_KEY is set" });
    let accepted = false;
    try {
      await deps.boat.ping();
      accepted = true;
      add({ name: "boatKeyAccepted", status: "ok", detail: "boat accepted the key" });
    } catch (e) {
      const status = e instanceof BoatError ? e.status : undefined;
      add({
        name: "boatKeyAccepted",
        status: "fail",
        detail: status === 401 ? "boat rejected the key (401)" : `could not check the key: ${describeFailure(e)}`,
        fix: status === 401 ? "Create a new key (`boat api-key create t3boat --preset ci`) and export it as BOAT_API_KEY." : "Check network access to boat (BOAT_API_BASE) and retry.",
      });
    }

    // 2. AI credentials proxy of the account in scope (the active wallet, as for sandbox creates).
    if (accepted) {
      try {
        const proxy = await deps.boat.getAiProxy();
        const who = proxy.org === true ? "organization" : proxy.org === false ? "personal account" : "account";
        add(
          proxy.enabled
            ? { name: "aiProxy", status: "ok", detail: `AI credentials proxy is on for the ${who} in scope` }
            : { name: "aiProxy", status: "fail", detail: `AI credentials proxy is off for the ${who} in scope: sandboxes would receive real AI keys`, fix: PROXY_FIX },
        );
      } catch (e) {
        const status = e instanceof BoatError ? e.status : undefined;
        add({
          name: "aiProxy",
          status: "unknown",
          detail:
            status === 403
              ? "AI credentials proxy state could not be verified: BOAT_API_KEY is a scoped key without account.admin, so boat refused GET /ai-proxy (403)"
              : `AI credentials proxy state could not be verified: ${describeFailure(e)}`,
          fix: `Check it with \`boat ai proxy\` (or the dashboard's Agents & Proxying page), or run doctor with an admin key (account.admin). ${PROXY_FIX}`,
        });
      }
    } else {
      add({ name: "aiProxy", status: "unknown", detail: "not checked: the boat key does not work", fix: PROXY_FIX });
    }
  }

  // 3. No local credential forwarding.
  add(
    env.T3BOAT_FORWARD_ENV !== undefined
      ? {
          name: "forwardEnvUnset",
          status: "fail",
          detail: "T3BOAT_FORWARD_ENV is set (it is ignored: t3boat never forwards local env vars or credentials)",
          fix: "Unset T3BOAT_FORWARD_ENV. Agents get AI credentials from boat's AI credentials proxy or the boat environment.",
        }
      : { name: "forwardEnvUnset", status: "ok", detail: "T3BOAT_FORWARD_ENV is not set" },
  );

  // 4. Local T3 Code: CLI, version, linked environments.
  const skipLink = env.T3BOAT_SKIP_LINK === "1";
  try {
    const v = await deps.t3.version();
    add({ name: "t3Cli", status: "ok", detail: `t3 ${v} at ${deps.t3.cli}` });
  } catch (e) {
    add({
      name: "t3Cli",
      status: skipLink ? "info" : "fail",
      detail: `t3 CLI not usable at ${deps.t3.cli} (it is missing or \`t3 --version\` failed)`,
      fix: "Install T3 Code (https://t3.codes) or set T3BOAT_T3_CLI to its `t3` binary.",
    });
  }
  const linked = deps.t3.linkedEnvironmentsEnabled();
  add(
    linked
      ? { name: "linkedEnvironments", status: "ok", detail: `linked environments are on in ${deps.t3.home}` }
      : {
          name: "linkedEnvironments",
          status: skipLink ? "info" : "fail",
          detail: `linked environments are off in ${deps.t3.home}/userdata/settings.json${skipLink ? " (T3BOAT_SKIP_LINK=1)" : ""}`,
          fix: 'Turn on the Linked environments beta in T3 Code settings ("linkedEnvironmentsEnabled": true).',
        },
  );
  try {
    const links = await deps.t3.list();
    add({ name: "t3Links", status: "info", detail: `${links.length} linked environment(s)` });
  } catch (e) {
    add({ name: "t3Links", status: "info", detail: "could not list linked environments (`t3 environment list` failed)" });
  }

  // 5. Effective limits & owner allowlist.
  const owners = allowedOwners(env);
  add(
    owners.length > 0
      ? { name: "allowedOwners", status: "ok", detail: `T3BOAT_ALLOWED_OWNERS allows: ${owners.join(", ")}` }
      : {
          name: "allowedOwners",
          status: "fail",
          detail: "T3BOAT_ALLOWED_OWNERS is not set (no repository can be cloned until you allowlist your GitHub owner)",
          fix: "Export T3BOAT_ALLOWED_OWNERS=<your-github-username> (comma-separated for multiple owners).",
        },
  );
  let size = "small";
  try {
    size = maxSize(env);
  } catch {
        add({ name: "maxSize", status: "fail", detail: "T3BOAT_MAX_SIZE is not one of small, medium, large", fix: "Set T3BOAT_MAX_SIZE to small, medium or large." });
  }
  const settings = {
    allowedOwners: owners,
    allowSshRepos: sshReposAllowed(env),
    maxSize: size,
    ttlCeilingMinutes: envNumber(env.T3BOAT_TTL_HARD_CEILING_MINUTES, DEFAULT_TTL_CEILING_MINUTES),
    ttlDefaultMinutes: envNumber(env.T3BOAT_TTL_MINUTES, DEFAULT_TTL_MINUTES),
    unknownCeilingMinutes: envNumber(env.T3BOAT_TTL_UNKNOWN_CEILING_MINUTES, DEFAULT_UNKNOWN_CEILING_MINUTES),
    parkedGcHours: envNumber(env.T3BOAT_PARKED_GC_HOURS, DEFAULT_PARKED_GC_HOURS),
    gcIntervalMinutes: envNumber(env.T3BOAT_GC_INTERVAL_MINUTES, DEFAULT_GC_INTERVAL_MINUTES),
    startLimits: startLimitsFromEnv(env),
    snapshots: snapshotSettings(env),
  };

  const strict = deps.strict ?? env.T3BOAT_DOCTOR_STRICT === "1";
  const unknown = checks.filter((c) => c.status === "unknown").map((c) => c.name);
  const failed = checks.some((c) => c.status === "fail");
  return { ok: !failed && (!strict || unknown.length === 0), strict, warnings: strict ? [] : unknown, checks, settings };
}

/** Short human summary: one line per check, fixes for the failing ones. */
export function formatDoctor(r: DoctorReport): string {
  const label = (c: DoctorCheck) => (c.status === "unknown" ? (r.strict ? "UNKNOWN (strict: failure)" : "UNKNOWN (warning)") : c.status.toUpperCase());
  const lines = r.checks.map((c) => `${label(c).padEnd(7)} ${c.name}: ${c.detail}${c.fix && c.status !== "ok" && c.status !== "info" ? `\n        fix: ${c.fix}` : ""}`);
  const st = r.settings;
  const sshMode = st.allowSshRepos ? "https + ssh (T3BOAT_ALLOW_SSH_REPOS=1, weaker: ssh follows transfers)" : "https only";
  lines.push(
    `settings: allowed owners ${st.allowedOwners.length ? st.allowedOwners.join(", ") : "(none)"} (${sshMode}); max size ${st.maxSize}; TTL default ${st.ttlDefaultMinutes} min; ` +
      `TTL ceiling ${st.ttlCeilingMinutes} min; UNKNOWN ceiling ${st.unknownCeilingMinutes} min; parked GC grace ${st.parkedGcHours} h ` +
      `(GC every ${st.gcIntervalMinutes} min); start pacing ${st.startLimits.perMinute}/min, ${st.startLimits.perHour}/h, ${st.startLimits.perDay}/day; ` +
      `snapshots stale after ${st.snapshots.maxAgeDays} days (${st.snapshots.staleMode}), ${st.snapshots.keep} kept per key`,
  );
  lines.push(
    !r.ok
      ? "doctor: problems found (see fix lines)"
      : r.warnings.length
        ? `doctor: ok with warnings (${r.warnings.join(", ")} could not be verified; T3BOAT_DOCTOR_STRICT=1 or --strict makes this a failure)`
        : "doctor: ok",
  );
  return lines.join("\n");
}

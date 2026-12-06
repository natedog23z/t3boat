// `t3boat doctor` / `boat_doctor`: checks the setup without printing secrets. Every value in the report
// is a yes/no, a status, a setting or a count; the report also goes through the redactor on output.

import { type AiProxySettings, BoatError } from "./boat.ts";
import { allowedOwners, maxSize } from "./guards.ts";
import { errorMessage } from "./redact.ts";
import { DEFAULT_TTL_CEILING_MINUTES } from "./sandboxes.ts";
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
  /** True only when no check failed or is unknown. */
  ok: boolean;
  checks: DoctorCheck[];
  settings: {
    allowedOwners: string[];
    maxSize: string;
    ttlCeilingMinutes: number;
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
        detail: status === 401 ? "boat rejected the key (401)" : `could not check the key: ${errorMessage(e)}`,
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
              ? "cannot read the AI credentials proxy switch: GET /ai-proxy needs a key with account.admin (403)"
              : `cannot read the AI credentials proxy switch: ${errorMessage(e)}`,
          fix: `Check it yourself with \`boat ai proxy\` (or the dashboard's Agents & Proxying page). ${PROXY_FIX}`,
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
      detail: `t3 CLI not usable at ${deps.t3.cli}: ${errorMessage(e)}`,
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
    add({ name: "t3Links", status: "info", detail: `could not list linked environments: ${errorMessage(e)}` });
  }

  // 5. Effective limits.
  let size = "small";
  try {
    size = maxSize(env);
  } catch (e) {
    add({ name: "maxSize", status: "fail", detail: errorMessage(e), fix: "Set T3BOAT_MAX_SIZE to small, medium or large." });
  }
  const ceilingRaw = Number(env.T3BOAT_TTL_HARD_CEILING_MINUTES);
  const settings = {
    allowedOwners: allowedOwners(env),
    maxSize: size,
    ttlCeilingMinutes: Number.isFinite(ceilingRaw) && ceilingRaw > 0 ? ceilingRaw : DEFAULT_TTL_CEILING_MINUTES,
  };

  return { ok: checks.every((c) => c.status === "ok" || c.status === "info"), checks, settings };
}

/** Short human summary: one line per check, fixes for the failing ones. */
export function formatDoctor(r: DoctorReport): string {
  const lines = r.checks.map((c) => `${c.status.toUpperCase().padEnd(7)} ${c.name}: ${c.detail}${c.fix && c.status !== "ok" && c.status !== "info" ? `\n        fix: ${c.fix}` : ""}`);
  lines.push(
    `settings: allowed owners ${r.settings.allowedOwners.join(", ")}; max size ${r.settings.maxSize}; TTL ceiling ${r.settings.ttlCeilingMinutes} min`,
  );
  lines.push(r.ok ? "doctor: ok" : "doctor: problems found (see fix lines)");
  return lines.join("\n");
}

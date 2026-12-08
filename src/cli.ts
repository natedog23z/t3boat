// t3boat CLI: the same operations as the MCP tools, for testing and cron.
//   t3boat create [--repo <url|none>] [--ref <ref>] [--expected-sha <sha>] [--size <size>] [--idle <min>] [--ttl <min>]
//                 [--max-ttl <min>] [--access <mode>]   (--idle is deprecated: accepted, no effect)
//                 [--no-snapshot]   (boot cold even when a matching baked snapshot exists)
//   t3boat bake [--repo <url|none>] [--ref <ref>] [--expected-sha <sha>] [--size <size>]
//   t3boat resume <id> | park <id> | snapshots
//   t3boat list | destroy <id> [--force] | exec <id> <command> | reap | gc | doctor [--strict]
// `reap` runs one TTL/park tick and then the GC (which skips itself when it ran within its interval);
// `gc` runs the GC now, ignoring the interval (still one at a time under its lock).
import { parseArgs } from "node:util";
import { BoatClient } from "./boat.ts";
import type { Size } from "./guards.ts";
import { formatDoctor, runDoctor } from "./doctor.ts";
import { errorMessage, redact, redactedText } from "./redact.ts";
import { SandboxManager, validateMinutes } from "./sandboxes.ts";
import { LocalT3 } from "./t3local.ts";

/** A plain number of minutes ("30", "90.5"); anything else ("30m", "", "1e3") is rejected. */
function parseMinutes(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+(\.\d+)?$/.test(value.trim())) throw new Error(`invalid --${flag} ${JSON.stringify(redact(value))}: give a number of minutes, e.g. 120`);
  return Number(value);
}

// Node prints uncaught errors raw (message and stack can echo arguments): report them redacted instead.
const die = (e: unknown) => {
  process.stderr.write(`[t3boat] error: ${errorMessage(e)}\n`);
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

const USAGE = "t3boat create [--no-snapshot]|bake|resume <id>|park <id>|snapshots|list|destroy <id> [--force]|exec <id> <cmd>|reap|gc|doctor [--strict]";

/** parseArgs, with its errors (which quote the offending argument) redacted. */
function parseCli() {
  try {
    return parseArgs(cliOptions);
  } catch (e) {
    process.stderr.write(`[t3boat] ${errorMessage(e)}\nusage: ${USAGE}\n`);
    process.exit(2);
  }
}

const cliOptions = {
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    ref: { type: "string" },
    "expected-sha": { type: "string" },
    size: { type: "string" },
    idle: { type: "string" },
    ttl: { type: "string" },
    "max-ttl": { type: "string" },
    access: { type: "string" },
    "keep-alive": { type: "boolean" },
    strict: { type: "boolean" },
    force: { type: "boolean" },
    "no-snapshot": { type: "boolean" },
  },
} as const;
const { positionals, values } = parseCli();
const [cmd, ...rest] = positionals;
// Everything printed goes through the redactor.
const log = (m: string) => process.stderr.write(`[t3boat] ${redact(m)}\n`);
const print = (v: unknown) => console.log(redactedText(v));

const apiKey = process.env.BOAT_API_KEY;
if (cmd === "doctor") {
  // Runs without a key too, and never builds a SandboxManager (no state migration, no warnings twice).
  try {
    const report = await runDoctor({
      boat: apiKey ? new BoatClient(apiKey, process.env.BOAT_API_BASE) : undefined,
      t3: new LocalT3(),
      env: process.env,
      strict: values.strict === true || process.env.T3BOAT_DOCTOR_STRICT === "1",
    });
    print(report);
    process.stderr.write(`${redact(formatDoctor(report))}\n`);
    process.exit(report.ok ? 0 : 1);
  } catch (e) {
    log(`doctor failed: ${errorMessage(e)}`);
    process.exit(1);
  }
}
if (!apiKey) {
  log("BOAT_API_KEY is not set");
  process.exit(1);
}
const m = new SandboxManager(new BoatClient(apiKey, process.env.BOAT_API_BASE));

try {
  switch (cmd) {
    case "create": {
      // Parsed and range-checked before any VM is created.
      const minutes = {
        idleMinutes: parseMinutes("idle", values.idle),
        ttlMinutes: parseMinutes("ttl", values.ttl),
        maxTtlMinutes: parseMinutes("max-ttl", values["max-ttl"]),
      };
      validateMinutes(minutes);
      print(
        await m.create(
          {
            repo: values.repo === "none" ? undefined : values.repo,
            ref: values.ref,
            expectedSha: values["expected-sha"],
            size: values.size as Size | undefined,
            ...minutes,
            access: values.access as any,
            keepAlive: values["keep-alive"],
            ...(values["no-snapshot"] ? { snapshot: false } : {}),
          },
          log,
        ),
      );
      break;
    }
    case "bake":
      print(
        await m.bake(
          {
            repo: values.repo === "none" ? undefined : values.repo,
            ref: values.ref,
            expectedSha: values["expected-sha"],
            size: values.size as Size | undefined,
          },
          log,
        ),
      );
      break;
    case "resume":
      if (!rest[0]) throw new Error("usage: t3boat resume <id>");
      print(await m.resume(rest[0], log));
      break;
    case "park":
      if (!rest[0]) throw new Error("usage: t3boat park <id>");
      print(await m.park(rest[0], log));
      break;
    case "snapshots":
      print({ snapshots: m.snapshotList() });
      break;
    case "list":
      await Promise.all(m.list().filter((s) => s.phase === "ready" && !s.bake).map((s) => m.refresh(s).catch(() => {})));
      print({ sandboxes: m.list(), untracked: await m.orphans().catch(() => []) });
      break;
    case "destroy":
      print(await m.destroy(rest[0]!, { force: values.force === true }));
      break;
    case "exec":
      print(await m.exec(rest[0]!, rest.slice(1).join(" "), 600));
      break;
    case "reap":
      await m.reap(log);
      await m.gc(log);
      break;
    case "gc": {
      const deleted = await m.gc(log, { force: true });
      log(deleted === undefined ? "GC is running in another process; skipped" : `GC deleted ${deleted} sandbox(es)`);
      break;
    }
    default:
      log(`usage: ${USAGE}`);
      process.exit(2);
  }
} catch (e) {
  log(`error: ${errorMessage(e)}`);
  process.exit(1);
}

# t3boat skill spec

t3boat ships one skill for the agent that uses it: an orchestrator thread in T3 Code that
delegates work to boat.dev sandboxes. Maintainer-facing setup (API keys, MCP config) lives
in the README, not in skills.

## Coverage and batch history

- **0.1.0, batch 1.** Registered `orchestrate-boat-sandboxes` in `.` (domain
  `orchestration`). Developer tasks: boot a sandbox and delegate a task to it; run several
  tasks in parallel on one sandbox; clean up a sandbox when the work is done.

- **0.1.0, update (slice clone-guard, issue #13).** Boot step and a new HIGH mistake:
  Boat owns the authenticated clone (`boat env add-repo <env> <owner>/<repo>`, pass
  `boatEnvironment`); a missing private repo fails with `repo-not-on-boat-env`. Same
  three tasks; no new skill. The skill's other stale lines (idle deletion, `idleMinutes`)
  stay tracked in issue #2.

- **0.1.0, update (issue #2, after the epic's slices).** Rewrote the skill from the code
  at `main` f179dc0 (commit guard, owner allowlist, size cap, credential-free env,
  TTL reaper and parking, GC, start pacing, golden boot and resume, doctor). Removed the
  stale idle-deletion guidance (`idleMinutes` is deprecated and does nothing; idle
  sandboxes park at their TTL and are deleted by the GC after 24 h). New tasks: boot at
  an exact commit, keep a sandbox up while waiting on the user, resume a parked sandbox,
  bake a snapshot. Same single skill. Added `src/guards.ts`, `src/golden.ts` and
  `src/pacing.ts` to its sources. Added `test/skill-doc.test.ts`: it checks that the
  tools the skill names exist and that the defaults it states match the source; it
  passes on the new skill and fails 3 of 5 checks on the old one.

## Decisions

- **One skill.** The tool surface is five MCP tools with one lifecycle; splitting it would
  repeat the same constraints across files.
- **The skill and the MCP `instructions` field say the same things.** The MCP field
  reaches every client without installing anything; the skill is the longer form for
  agents that load Intent skills. Change both together (`src/index.ts`).
- **Untrusted remote output is CRITICAL.** Sandbox agents run arbitrary code with the
  boat account's credentials, and their results flow into the local orchestrator.

- **Boat owns the authenticated clone (slice clone-guard).** t3boat's git runs with
  global/system config and credential prompts off and never forwards credentials (issue
  #13's credential-forwarding fallback was rejected because it would loosen that
  isolation). The skill tells the agent to preflight the repo on the Boat environment.

- **Operator setup stays out of the skill (issue #2).** `boat_doctor`, the CLI
  (`src/cli.ts`), redaction (`src/redact.ts`), state files (`src/state.ts`), local T3
  linking (`src/t3local.ts`) and boat HTTP calls (`src/boat.ts`) are for whoever installs
  t3boat; they are documented in the README. The skill names `boat_doctor` only as a
  diagnostic step.
- **Review ignore list (issue #2).** `LICENSE`, `NOTICE`, `tsconfig.json` and the CI
  workflow change no agent-facing behavior, so `skill_tree.yaml` ignores them for review.
  Tests stay reviewable: they are evidence of behavior changes.
- **Size cap and allowlist are user settings.** The skill tells the agent to report an
  owner or size refusal, not work around it.

## Source evidence

- Lifecycle, TTL renewal, parking, the UNKNOWN ceiling, GC grace and their defaults,
  `projectId` capture, resume: `src/sandboxes.ts`.
- Owner allowlist, ssh rejection, size cap and boat machine names, commit-guard errors:
  `src/guards.ts`. Start pacing: `src/pacing.ts`. Snapshots and keep count: `src/golden.ts`.
- Tool names, parameters and descriptions: `src/index.ts`.
- Repo checkout, origin spellings and the `repo-not-on-boat-env` guard:
  `projectSetupCommand` in `src/bootstrap.ts`, `githubOriginForms` and
  `repoNotOnBoatEnvMessage` in `src/guards.ts`, `checkout` in `src/sandboxes.ts`.
- Busy statuses (`running`, `waiting`, …) and the server log path: `src/bootstrap.ts`.
- `isolation: "worktree"` rejection, project matching by repository and `target.projectId`:
  T3 Code `apps/server/src/peer/RemoteDelegation.ts` and `docs/user/remote-access.md`
  (pingdotgg/t3code, 0.1.7).

## Remaining work

- Executable task checks: needs a boat account and a T3 Code with linked environments in CI.
- Sleep/resume and lifetime extension shipped (golden boot, park/GC slices) and are now
  covered.
- Decide whether to cover accounts without boat's AI credentials proxy (the `env`
  description and `boat_doctor` assume the proxy is on).
- Discovery checks for the revised description were not run (no isolated consumer
  session with Intent setup available here).

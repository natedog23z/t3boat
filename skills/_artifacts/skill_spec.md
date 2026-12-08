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

- **0.1.0, update (slice B1, epic 2026-12-improvements).** Boat limits fail fast with a
  retry time, and park on demand. Behavior change from `main` 483b470: a create or resume
  refused by a full Boat start-rate (`rate_limited`) or concurrency (`limit_reached`,
  `member_limit_reached`) limit no longer retries up to 8 times (the 3-minute hang); it waits
  once when `nextStartAt` is at most 60 s away, else fails at once with a `start limit:`
  error naming `nextStartAt` and the limit kind. The start pacer waits at most 60 s, then
  fails with the next free time (it used to queue for up to a day). New tool
  `boat_sandbox_park` (CLI `t3boat park <id>`). Skill: new sections "Park now to free a
  slot" and "When Boat's limits are full", a rewritten start-pacing limit, a HIGH mistake
  (retrying a `start limit:` error in a loop), and the description names both tasks.
  Same single skill; `src/boat.ts` added to its sources. Task check:
  `test/skill-doc.test.ts` gained a case for the 60 s cap, `nextStartAt`, the limit kinds,
  park and the MCP short form; behavior is covered by `test/limits-park.test.ts`.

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
- **`src/boat.ts` is a skill source (slice B1).** Which Boat answers count as a full
  limit (and so fail fast with `nextStartAt` instead of being retried) is decided in
  `src/boat.ts` (`parseBoatLimit`), and the agent acts on that error. This narrows the
  issue #2 decision above: boat HTTP plumbing stays operator detail, but the limit
  classification is agent-facing.
- **Fail fast, never queue a long wait (slice B1).** One wait of at most 60 s, then an
  error with the retry time; the orchestrator reports `retry-at` and ends its turn. Park
  never forces a stop (a forced stop discards unsaved work).
- **Review ignore list (issue #2).** `LICENSE`, `NOTICE`, `tsconfig.json` and the CI
  workflow change no agent-facing behavior, so `skill_tree.yaml` ignores them for review.
  Tests stay reviewable: they are evidence of behavior changes.
- **Size cap and allowlist are user settings.** The skill tells the agent to report an
  owner or size refusal, not work around it.

## Source evidence

- Lifecycle, TTL renewal, parking, the UNKNOWN ceiling, GC grace and their defaults,
  `projectId` capture, resume: `src/sandboxes.ts`.
- Owner allowlist, ssh rejection, size cap and boat machine names, commit-guard errors:
  `src/guards.ts`. Start pacing and its 60 s cap (`LIMIT_WAIT_MAX_MS`, `StartLimitError`):
  `src/pacing.ts`. Boat's limit answers (`parseBoatLimit`) and stop call: `src/boat.ts`;
  the single wait and retry (`startWithLimits`) and `park`: `src/sandboxes.ts`. Boat's
  limit and stop shapes: docs.boat.dev `limits.md` and the stop-sandbox API reference.
  Snapshots and keep count: `src/golden.ts`.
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
- Boat's 429 body shape (top-level vs `error.details`) and the stop operation are read
  from Boat's public docs; both placements are parsed. A live check needs a Boat account
  (not available to the B1 builder).
- Discovery checks for the revised description were not run (no isolated consumer
  session with Intent setup available here).

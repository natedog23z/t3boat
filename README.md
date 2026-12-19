# t3boat

[`t3code-boat` on npm](https://www.npmjs.com/package/t3code-boat)

MCP server that lets a [T3 Code](https://github.com/pingdotgg/t3code) orchestrator thread boot a
[boat.dev](https://boat.dev) sandbox, use it as a linked T3 Code **environment** for subagents, and let it park
(stop) when the work is done, then delete it after a grace period. Built on T3 Code's peer links (the *Linked
environments* beta).

```
orchestrator thread ──boat_sandbox_create──▶ t3boat ──boat API──▶ VM: t3.codes/install.sh (same version) + claude/codex
                                                    │                 t3 serve :3773 → public HTTPS (boat host)
                                                    │                 reuse Boat's pre-clone (else git clone) + t3 project add
                                                    └─local t3 CLI──▶ t3 environment link <url> --pairing-code …
orchestrator ──delegate_task(target.environmentId)──▶ thread runs on the VM, wakes the parent when done
t3boat tick (every 60 s) ──t3 thread list on VM──▶ busy / waiting / unknown → PATCH ttlSeconds (extendOnly, ≤ ceiling)
                                                    idle → nothing (boat's auto-stop parks it at the deadline)
t3boat GC (every 15 min, one owner) ──────────────▶ parked > 24 h → boat DELETE, then t3 environment unlink
```

The link is one-way: your machine holds a token for the sandbox, the sandbox gets nothing for your machine.

## Quick start

Requires Node ≥ 23.6 (for running TypeScript source directly from a git checkout) and T3 Code 0.1.7 or later.

1. **Check T3 peer links.** On T3 Code 0.1.16 and later, run `t3 policy show` and
   `t3 environment list --json` on the host. The running server must have loaded the installed policy,
   which must allow peer links. An empty list is fine. If policy verification fails, check the
   selected T3 home and CLI version. On older versions enable *Settings → Labs → Linked environments*.
   t3boat handles that legacy flag on older sandbox peers.
2. **Get a boat API key**: `boat api-key create t3boat --preset ci`, or create one in the boat dashboard.
   Sandbox creation needs a paid boat plan or the free trial.
3. **Set `T3BOAT_ALLOWED_OWNERS` and register the MCP server.** Always export `T3BOAT_ALLOWED_OWNERS=<your-github-username>`
   (comma-separated for multiple owners); `t3boat` refuses to clone any repo when it is unset.
   In T3 Code v0.1.14+, register `t3boat` **once** centrally in **Settings → Tools** (or from inside a T3 thread
   with `t3_mcp_server_update`) so Claude, Codex, Antigravity, Grok Build and OpenCode sessions all receive it.
   (For running outside T3 Code, or on older T3 versions, register with your provider's own config:)

   ```bash
   # Claude Code
   claude mcp add t3boat --scope user -e BOAT_API_KEY=boat_… -e T3BOAT_ALLOWED_OWNERS=<owner> -- npx -y t3code-boat
   # Codex
   codex mcp add t3boat --env BOAT_API_KEY=boat_… --env T3BOAT_ALLOWED_OWNERS=<owner> -- npx -y t3code-boat
   ```

   Or in an MCP JSON config (`.mcp.json`, `~/.claude.json`, …):

   ```json
   {
     "mcpServers": {
       "t3boat": {
         "command": "npx",
         "args": ["-y", "t3code-boat"],
         "env": { "BOAT_API_KEY": "boat_…", "T3BOAT_ALLOWED_OWNERS": "<owner>" }
       }
     }
   }
   ```

   New threads pick it up. In a thread that is already running, use **Restart agent session** from the command
   palette. A Claude instance with its own config directory (*Settings → Providers*, `CLAUDE_CONFIG_DIR`) reads its
   own MCP config: run `CLAUDE_CONFIG_DIR=<that dir> claude mcp add …` for it.

4. **Check the setup**: `BOAT_API_KEY=boat_… npx t3code-boat doctor` (or the `boat_doctor` tool) checks, without
   printing secrets: the boat key is set and accepted, boat's AI credentials proxy is on, `T3BOAT_FORWARD_ENV` is not
   set, your `t3` CLI and version, whether linked environments are on, and the effective owner allowlist, size cap and
   TTL ceiling. It exits non-zero (the tool returns an error) when anything fails, with a `fix:` hint per problem.
   A proxy state the key cannot read is a warning unless you pass `--strict`. See *Doctor* below.
5. **Ask an orchestrator thread** to run something on a sandbox, e.g. *"Boot a boat sandbox and delegate the test
   fixes to it."* The server's instructions tell the agent the flow.

### Repo preflight

Boat owns the authenticated clone; t3boat's own git never has credentials. Before an epic or swarm run, add each
repo to the Boat environment the sandboxes use (idempotent, safe to run every time):

```bash
boat env add-repo <env> <owner>/<repo>
```

Boat then clones it into `/home/user/<repo>` with an `https://github.com/<owner>/<repo>.git` origin and its own
credential helper. t3boat reuses that checkout (`https://github.com/<owner>/<repo>`, with or without `.git` or a
trailing slash, names the same repo), verifies the origin and checks out and verifies the exact commit
(`expectedSha`). Pass the environment as `boatEnvironment`. Error messages show it only when it is a plain name
(a letter or digit, then up to 99 of `[A-Za-z0-9._-]`); any other name is shown as `<env>`. The checkout dir is `/home/user/<repo name>` taken from the URL you pass
(`.git` and a trailing slash dropped): the path is case-sensitive, so spell the repo name in its real case.

- **Private repos need Boat's clone.** t3boat runs git with global/system config off and credential prompts off,
  so it cannot clone a private repo or fetch a commit Boat's checkout lacks. When the checkout is missing (or lacks
  the ref/commit, or a restored snapshot checkout can't be refreshed) and t3boat's own clone/fetch
  fails, create fails with the commit-guard code `repo-not-on-boat-env` and the fix: run
  `boat env add-repo <env> <owner>/<repo>`, then retry (the message names your environment when you passed
  `boatEnvironment`). The sandbox is deleted, as for every commit-guard failure.
- **Public repos may fall back** to t3boat's unauthenticated clone (same hardened git: no redirects, no
  global/system config, origin and exact-commit checks), so they work without the preflight. That fallback is
  not given credentials by t3boat. Adding them to the
  environment is still faster and preferred.

t3boat does not forward credentials (for example a `credential.helper` from your global git config) into its git:
that would undo the isolation that keeps ambient `insteadOf` rewrites out of the clone.

### Credentials on the sandbox

t3boat never sends credentials from your machine to a sandbox. A sandbox gets what your boat account and environment
hold: the Claude/ChatGPT sign-ins and API keys from boat's *Agents & Proxying* page, and your GitHub connection for
cloning private repos.

**Turn on boat's AI credentials proxy** (dashboard: *Agents & Proxying* → *Proxying*, or `boat ai proxy on`;
`boat --org <org> ai proxy on` for an organization wallet). With it on, a sandbox only gets placeholder keys and
the proxy URL; boat swaps in the real key per request, so nothing an agent on the VM can read is worth stealing.
Without it the VM holds your real keys and sign-ins. `t3boat doctor` checks the switch.

- `T3BOAT_FORWARD_ENV` is **removed**. If it is set, t3boat ignores it and logs one warning (the variable's name
  only, never values); `doctor` fails until you unset it.
- A create request's `env` (`boat_sandbox_create`'s `env` input: plain `NAME: value` strings for the sandbox's T3
  server) may not carry credentials, checked by name **and** by value:
  - names (one rule, `isCredentialName` in `src/redact.ts`, shared with the redactor): `CLAUDE_CODE_OAUTH_TOKEN`,
    `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `GITHUB_TOKEN`, `GH_TOKEN`, `BOAT_API_KEY`; any
    `CODEX_*`/`ANTHROPIC_*`/`OPENAI_*` name; any name ending in `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` or `_KEY`;
    and any name containing `AUTH`, `CREDENTIAL`, `COOKIE`, `SESSION`, `PRIVATE`, `CERT` or `PASS`
    (case-insensitive);
  - values, under any name: any value starting with an HTTP auth scheme (`Basic`, `Bearer`, `Digest`, `Token`,
    `Negotiate`, any case), and anything the redactor recognises as a secret (boat, Anthropic, OpenAI or GitHub
    token, pairing credential, URL credentials, a credential `NAME=value`).

  Names must also be shell identifiers and values strings. Such a request is rejected, with an error that names
  the keys and never the values, before any boat call (no pacing slot, no create). The boat create payload and the
  env file written to the VM are filtered again on names and values as a backstop. `CLAUDE_CODE_OAUTH_TOKEN` reaches
  the VM by no path.
- Need a non-AI secret on the sandbox? Put it in the boat environment's secrets (`boat env set-var`), and pick that
  environment with `boatEnvironment`.

### Doctor

| Check | Fails when |
| - | - |
| `boatKeySet` / `boatKeyAccepted` | `BOAT_API_KEY` is missing, or boat rejects it (`GET /sandboxes?limit=1` answers 401) |
| `aiProxy` | `GET /ai-proxy` reports `enabled: false` (**fail**, always). If it cannot be read (**unknown**: that endpoint needs a key with `account.admin`, so a scoped `--preset ci` key gets 403) it is a **warning**: exit 0, a non-error `boat_doctor` result, and the hint to check with `boat ai proxy` or use an admin key. **Strict mode** (`t3boat doctor --strict`, `T3BOAT_DOCTOR_STRICT=1`, or `boat_doctor` with `strict: true`) makes unknown a failure |
| `forwardEnvUnset` | `T3BOAT_FORWARD_ENV` is set |
| `allowedOwners` | `T3BOAT_ALLOWED_OWNERS` is unset or empty (no repo can be cloned until allowlisted) |
| `t3Cli` / `linkedEnvironments` | the local `t3` CLI, policy or peer-link check failed (informational with `T3BOAT_SKIP_LINK=1`) |

It also prints the number of linked environments and the effective settings, as values rather than checks: allowed
owners (and whether ssh repo URLs are allowed), max size, TTL default and ceiling, UNKNOWN ceiling, parked GC grace
and GC interval, and the start-pacing limits. The proxy check reads the switch of the account in scope (your active wallet, the same one sandbox creates
bill to). boat also proxies a sandbox when the *other* relevant switch is on (the owner of its credential profile or
the paying organization), so an "off" here can be a false alarm for an organization setup; turning on the switch
`doctor` reads is always enough.

Doctor reports status codes and fixed messages only (for example `boat answered HTTP 403 api_key_action_forbidden`),
never upstream response bodies or subprocess output, which can carry account details. The MCP server starts without
`BOAT_API_KEY`, so `boat_doctor` can report the missing key; every other tool then answers "BOAT_API_KEY is not set",
and no reaper or GC runs.

## Tools

| Tool | What it does |
| - | - |
| `boat_sandbox_create` | Boots and links a sandbox, from the newest matching baked snapshot when there is one (see *Golden boot*). Returns `environmentId` and `projectId` for `delegate_task`'s `target`, plus `bootPath` (`snapshot` or `cold`), `snapshot` / `coldReason` and per-phase `boot.timing`. `snapshot: false` always boots cold. 1–4 min cold. A full Boat limit fails fast with the retry time (see *Boat limits*). Reuses Boat's pre-clone of the repo (see *Repo preflight*); pass `boatEnvironment` for an environment that has it. |
| `boat_bake` | Bakes a golden snapshot (T3 at the local version, Claude Code and Codex CLIs, optionally a repo's dependencies) on a protected sandbox, verifies `t3`, `claude` and `codex`, then deletes that sandbox once the snapshot is ready. |
| `boat_sandbox_resume` | Resumes a parked sandbox and re-inits T3 in it (restarts `t3 serve`, new pairing, re-link; a new `environmentId` may be returned). A full Boat limit fails fast with the retry time (see *Boat limits*). |
| `boat_sandbox_park` | Parks a sandbox now: Boat's stop (never forced), waits until Boat reports it stopped, records the park. The disk is kept and it no longer counts toward Boat's concurrency limit; the T3 link stays and `boat_sandbox_resume` brings it back. A stop Boat refuses is an error with Boat's reason (see *Park*). |
| `boat_sandbox_list` | Managed sandboxes, their remote threads and statuses, and the snapshot catalogue. |
| `boat_sandbox_destroy` | Unlink + permanently delete now (running or parked). A protected sandbox needs `force: true`. |
| `boat_sandbox_configure` | Change `keepAlive`. (`idleMinutes` is accepted but deprecated: no effect.) |
| `boat_sandbox_exec` | Run a shell command on the VM (debugging). |
| `boat_doctor` | Setup check (see *Doctor*); returns an error result when something fails. An AI proxy state the key cannot read is a warning by default and an error with `strict: true` (or `T3BOAT_DOCTOR_STRICT=1`). Works without `BOAT_API_KEY`. |

## Agent skill

The package ships an [Agent Skill](skills/orchestrate-boat-sandboxes/SKILL.md) for the orchestrator, published with
[TanStack Intent](https://tanstack.com/intent/latest). The MCP server already sends a short form of it to every
client. To also load the full skill in a project, install the package there and let Intent wire it up:

```bash
npm i -D t3code-boat
npx @tanstack/intent@latest install
```

## Lifecycle: running → parked → deleted

```
            busy / waiting on the user / UNKNOWN: TTL renewed (extendOnly, capped)
               ┌────┐
               ▼    │
create ──▶ ready (running) ──idle: not renewed; boat's TTL expires──▶ parked (stopped, disk kept)
               ▲  └──boat_sandbox_park: stop now──────────────────────▶│        │
               └── boat_sandbox_resume (or boat resume by hand) ───────┘        │
                                                                                ▼
            explicit destroy (any time): unlink, then DELETE              GC: parked > grace: DELETE, then unlink
```

- **Idle means stop renewing, never delete.** There is no idle DELETE. Every tick (`T3BOAT_REAP_INTERVAL_SECONDS`)
  scans each running sandbox's threads. If one is busy, waits on the user, or the scan is incomplete
  (UNKNOWN), the TTL is renewed. An idle sandbox simply isn't renewed: boat's own auto-stop stops it at its
  deadline (default `ttlMinutes` 30, `T3BOAT_TTL_MINUTES`). A stopped sandbox costs no compute, keeps its disk
  (boat keeps it for 14+ days) and does not count toward boat's concurrency limit.
- **Parked.** When boat reports the sandbox `archiving` or `archived` (the API's name for stopped; the CLI shows
  `stopped`), the record turns `phase: "parked"` with a fresh `parkedAt`: when the park was first observed.
  `parkedAt` belongs to the current park only, and a park is identified by boat's exact `stoppedAt`, pinned on
  the record (`parkStoppedAt`) when boat first reports it `archived`. The reaper and the GC share one rule, in
  every phase (`destroying` included): a new park starts (`parkedAt` = now, pin replaced) whenever boat reports
  the sandbox stopped and the previous observation was not of this same park: live, another state, nothing
  recorded yet, `archiving` after `archived` (a new stop), or an `archived` answer whose `stoppedAt` differs from
  the pin (earlier or later: a resume + repark nobody saw). Live clears `parkedAt` and the pin, and voids a
  pending `destroying` decision (explicit or automatic): the record goes back to `ready` (or `failed`). A waiting thread that reaches the lifetime
  ceiling is parked too, never deleted. A sandbox boat no longer knows (404) is unlinked and its record cleared,
  without a DELETE.
- **GC (the only automatic delete).** A slow pass, at most once per `T3BOAT_GC_INTERVAL_MINUTES` (default 15)
  across every server on the state dir, and only by the one process holding `<stateDir>/gc.lock` (a pass that
  finds it held skips). The lock has live-owner semantics: it is taken over only when its holder's pid is dead
  (same host) or it has not been refreshed for 6 hours; the holder refreshes it before every sandbox and again
  immediately before each DELETE (checking both its token on disk and that the 6-hour stale window has not elapsed),
  and re-checks after the boat reads, the DELETE, and the post-DELETE unlink so a holder that detects it lost or
  expired its lock stops without forgetting, logging or counting the deletion. **Known residual risk:** two narrow file-lock races remain, and both only matter
  after a 6-hour stall: (1) a pause between `refresh()` and sending `DELETE` can let a replacement take over before
  `DELETE` lands, and (2) `refresh()`'s check-then-rename can race a concurrent takeover right at the 6-hour boundary.
  Both are accepted residual risk because the sandbox was already eligible and `DELETE` is idempotent. It decides
  from boat's state and the record's age only (no thread scan), and **only ever DELETEs a sandbox boat reports
  `archived` at that moment**:
  - `parked` for longer than `T3BOAT_PARKED_GC_HOURS` (default 24): DELETE only when boat's `stoppedAt` on
    **both** GC reads equals the pinned one, at least the grace has passed since `parkedAt` (this manager's first
    sight of the park) **and** since `stoppedAt`. A pass that has to record anything (a new park, a pin) never
    deletes; every such write is a compare-and-swap on the record version it read. So a park first seen late
    (e.g. a 48 h-old one) is pinned on one pass and deleted a full grace later. If boat omits `stoppedAt` or it is
    not evidence, the GC keeps the sandbox and logs why (an explicit destroy still deletes it).
    `stoppedAt` is evidence only as a strict ISO 8601 date-time string naming a real instant (e.g.
    `2026-12-06T10:00:00Z`; no rollover dates such as Feb 30, no `24:00`, offsets within ±23:59), after the
    epoch, no earlier than the record's `createdAt` (less a minute) and no more than a minute in the future;
    numbers, arrays, objects, empty or other strings are no evidence.
  - `destroying` records carry the origin of the decision (`destroyOrigin`). `explicit` (your destroy whose DELETE
    or unlink failed): retried once boat reports it archived, with no grace. `automatic` (a GC decision whose
    DELETE failed, a failed create whose DELETE failed, and every record migrated from an older version): held
    to the same rule as `parked`, archived now **and** parked for the full grace of the current park. Only an
    explicit destroy ever skips the grace.
  - One delete predicate decides every delete: a well-formed boat answer, `archived`, not protected (record
    marker or label; only a forced explicit destroy skips this), and for an automatic decision the current
    park at least the grace old. Order: decide (one boat read, predicate), commit (compare-and-swap below), read
    boat again immediately before the DELETE and run the same predicate on that answer (labels included), then
    DELETE, then unlink. A new park seen on either read restarts the grace instead. A failed unlink keeps the record `destroying`; the next pass sees boat's 404,
    unlinks and clears it. A resume that lands in the single request gap between that last read and the DELETE
    cannot be excluded: boat's DELETE has no state precondition.
  - Boat reports it live (`ready`/`idle`/`running`, e.g. resumed by hand): never deleted. Its park and any destroy
    intent are cleared and it goes back to normal management (`ready`, or `failed` for a failed create, which is
    never renewed, so it parks and is GC'd later). Exception: a bake sandbox's decided delete (its retirement or
    failed-bake cleanup) stays decided; it is never renewed, so it parks and the GC then deletes it. A 404 clears
    the record. `archiving`, `error`, any other state,
    or no answer: nothing this pass.
  - Every delete goes through a compare-and-swap on the record version (and `parkedAt`) the decision was made
    on, snapshotted before the boat GET, so two passes can never both act on the same record version, and a
    resume + repark seen meanwhile voids the decision.
  - **Protected** sandboxes are never deleted by the GC: `protected: true` on the record, or the boat label
    `t3boatProtected=1` (set at create with `protected`; the golden-boot slice sets it on bake sandboxes). A **bake
    sandbox's protection is bounded** (see *Bake protection is bounded*): past `T3BOAT_BAKE_MAX_MINUTES` or once its
    snapshot is catalogued, its marker and label no longer protect it. Fail closed: every lifecycle decision (reaper park/unpark, GC
    decision, GC final read, destroy's protection check, gone handling) reads boat through one strict parser.
    An answer counts only if it is a plain object with the requested id, a `state` boat reports
    (`provisioning`, `provisioned`, `starting`, `cloning`, `ready`, `idle`, `running`, `archiving`, `archived`,
    `error`) and a plain-object `labels` map. Anything else (an error, an empty body, another id, an unknown
    state, labels missing, null or an array) changes nothing: no park, no unpark, no clear, no delete, and it
    counts as protected. Only an actual HTTP 404 means gone; a 200 that says `state: "gone"` is malformed. An explicit destroy of one, or of one whose protection can't be verified, needs `force`
    (`boat_sandbox_destroy` `force: true`, `t3boat destroy <id> --force`).
- **Explicit destroy** unlinks and DELETEs in the foreground at once, running or parked. Without `force`, boat
  is read again after the unlink, immediately before the DELETE, and the same predicate runs on it: protected
  or no well-formed answer means no DELETE (the sandbox is left unlinked, the record `destroying`). If that fails, the
  record stays `destroying`; the GC retries only once boat reports the sandbox archived (or you destroy again).
- **Park and resume.** A parked sandbox is stopped: its processes (including `t3 serve`) are dead and its
  environment link stays but can't be reached. `boat_sandbox_park` parks one on demand instead of waiting for its
  TTL (see *Park*). `boat_sandbox_resume` (or `t3boat resume <id>`) brings it back and re-inits T3 in it (see
  *Resume*); nothing resumes it automatically. `boat resume <id>` by hand brings the VM back (t3boat then treats it
  as `ready` again), but only a t3boat resume restarts T3 on it.
- **`keepAlive`** renews the TTL even while idle, up to the ceiling; then the sandbox parks like any other.
  **`idleMinutes`** is deprecated: still accepted (MCP, CLI `--idle`, configure) and stored, with no effect.
- **Start pacing.** Creates, bakes and resumes go through a client-side limiter matching boat's start limits,
  by default the $20 plan's 12 per minute, 60 per hour and 200 per day (`T3BOAT_STARTS_PER_MINUTE`,
  `_PER_HOUR`, `_PER_DAY`). A start over the limit waits (and reports the wait as progress) for **at most 60 s**
  in total; when the next free slot is further out, it fails at once with that time (see *Boat limits*). The log
  of starts is `<stateDir>/starts.json`, under a lock, so every t3boat process on this machine sharing the state
  dir draws from one budget. Fail closed: if that log can't be locked, read (a corrupt file counts) or written,
  the create is refused with a clear error before any VM exists; fix or remove the file. There is no local cap
  on how many sandboxes run at once: Boat's concurrency limit is handled from Boat's answers.
- **Idleness needs a complete scan.** `t3 thread list` is per project (T3 has no VM-wide listing and no
  `project list` command), so the scan first collects the projects:
  - **T3's own project registry**, the primary source: every live (not deleted) project in T3's database
    (`~/.t3/userdata/statev2.sqlite`, table `projection_projects`, T3 0.1.13), read read-only on the VM with
    Node's built-in `node:sqlite` and listed by project id. This covers every project T3 knows, wherever it is
    and whether or not it is a Git checkout (a folder added with `t3 project add`).
  - The checkout t3boat made (from the record), and every Git checkout under `$HOME` at any depth (`.git` as a
    directory or a file, so worktrees count; dot-directories and `node_modules` are skipped), found with
    `find -print0` (paths with spaces stay whole).

  All projects are listed at the same time (one background listing each, then `wait`) and each listing is a
  full set of rows. A project reached twice (by registry id and by path) is listed twice: identical rows
  collapse to one, but if two rows for the same thread differ in any field, both are kept and the scan
  counts as busy (the busiest row is recorded). Listing order never picks between them. If any part of the scan
  fails or is incomplete, the scan is UNKNOWN and the sandbox is treated as busy: its TTL is renewed, but only up
  to the shorter UNKNOWN ceiling (below), with a loud (redacted) `WARNING` each time. That covers: the registry can't be read (no database, not a
  database, unexpected schema, a project id that is NULL, empty, not a string or not a plain id); the exec fails or times out; output doesn't parse
  or lacks the final project count; `find` fails; a
  project's `t3 thread list` fails for a reason other than "not a T3 project"; no project is found on a sandbox
  that has a checkout or ever had threads; a question check fails, returns no row for a thread, or finds the
  thread changed since the list (status, latest or active run, `updatedAt`); or more than 100 completed threads
  need a question check. A thread that changed counts as busy.
- **Busy** means a run status of `preparing/queued/starting/running/waiting` (T3's run statuses; T3 reports
  `waiting` while a run has a pending user-input request or approval, or holds for awaited subagents).
- **A question is not idle**: a thread that waits on the user keeps the sandbox running and counts as busy for TTL
  renewal. That covers a pending question/user-input/approval request (`waiting`), a turn that *ended* with a
  plain-text question (T3 lists it as `completed`; the tick runs `t3 thread show --json --messages 1` on every
  unsettled completed thread and checks, with jq on the VM, whether the last message is an assistant message
  ending in `?`, so message text never leaves the VM), and `pendingRequestCount > 0`. Other spellings some T3
  versions might use are matched defensively (statuses such as `awaiting-input`, `needs-input`, `input-required`,
  `pending-approval`; booleans such as `hasPendingQuestion`, `pendingApproval`, `pendingUserInput`). A settled
  thread is never waiting. Such a sandbox stays up until the question is answered, the thread is settled, the
  sandbox is destroyed, or the lifetime ceiling is reached (then it parks; it is not deleted).
- **TTL renewal**: boat auto-stops (parks) a sandbox at its deadline even if t3boat is gone (initial `ttlMinutes`,
  default 30, `T3BOAT_TTL_MINUTES`). The lifetime ceiling is `maxTtlMinutes` from creation:
  `T3BOAT_TTL_HARD_CEILING_MINUTES` (default 480), or a lower per-sandbox `maxTtlMinutes` (a higher one is capped).
  The initial TTL is clamped to the ceiling too, and creation time is taken just before the create call. While a
  sandbox must stay up and less than `T3BOAT_TTL_EXTEND_MARGIN_MINUTES` is left, the tick sends
  `PATCH /sandboxes/{id}` with `{"ttlSeconds": n, "extendOnly": true}`; boat sets the deadline to now + n, and
  `extendOnly` means it only ever moves later (several servers renewing one sandbox can't shorten it). n is
  `T3BOAT_TTL_EXTEND_STEP_MINUTES`, or the time left to the cap, whichever is less. The cap is **best effort**:
  boat applies the relative TTL a little after we send it, so the deadline may overshoot the ceiling by that
  delay; nothing pulls it back. At the ceiling the tick stops renewing and logs it once; boat then parks the
  sandbox even mid-task. A failed PATCH is logged (redacted) and retried on the next tick. The deadline is read
  from boat's `archiveAfter` each tick and kept in the record as `expiresAt`. Idle sandboxes are never renewed.
- **UNKNOWN gets a shorter ceiling.** When the scan is UNKNOWN (and nothing recent shows the sandbox busy), the
  renewal is capped at `T3BOAT_TTL_UNKNOWN_CEILING_MINUTES` (default 90) after the last complete scan
  (`scanKnownAt`, else creation), and every UNKNOWN-driven renewal, and every refusal at that cap, logs a
  `WARNING`. A VM whose scans keep failing therefore parks after about 90 minutes instead of running to the
  full ceiling.
- **Ticks never wait on one sandbox.** Every tick handles all sandboxes at once (no cap). Per sandbox it first
  runs a fast TTL step that never waits on a thread scan: read boat's state and deadline (parking or clearing the
  record if boat stopped or forgot the sandbox), and renew it if the sandbox was last known busy (activity
  recorded or the last scan busy within the margin), is `keepAlive`, or is UNKNOWN (its last scan was incomplete
  or is still running). Then it starts that sandbox's scan, unless the scan from an earlier tick is still running
  (one in-flight scan per sandbox). A scan that takes minutes therefore never delays another sandbox's TTL.
- **Input checks**: `ttlMinutes` (5–1440), `maxTtlMinutes` (5–1440) and `idleMinutes` (1–240) are validated
  before any VM is created. The CLI accepts plain numbers of minutes only (`--ttl 30`, not `--ttl 30m`). Any failure
  after the VM exists goes through the delete-first cleanup.
- **Crash-safe**: state survives restarts (see *State* below); a restarted server keeps renewing, parking and
  GC'ing. A record left mid-setup by a crashed server is never renewed, so it parks at its TTL and the GC deletes it. Sandboxes carry the
  boat label `t3boat=1`; `boat_sandbox_list` reports labelled sandboxes it doesn't track.
- Order: an explicit destroy unlinks first, then (after a fresh protection read) deletes, so T3's remote-delegation
  follower stops instead of retrying a dead peer. The GC deletes first and unlinks after, so nothing is awaited
  between its last boat read and the DELETE; a failed unlink is retried on the next pass (boat's 404).

## Golden boot: bake, snapshot boot, resume

A cold create installs T3 Code, node and the provider CLIs on a fresh VM (1–4 min). A **bake** does that once and
saves the result as a boat [saved snapshot](https://docs.boat.dev/snapshots/templates.md); later creates start
from it and only check out the commit, start `t3 serve` and link. The target (under ~40 s from create to linked)
is measured in the live pilot, not in tests.

### Bake

`boat_bake` / `t3boat bake [--repo <url|none>] [--ref <ref>] [--expected-sha <40-hex>] [--size small]`:

1. Boots a sandbox (counts against start pacing, kind `bake`) carrying the **protected** marker (record field and
   boat label `t3boatProtected=1`) and the label `t3boatBake=1`, so the GC never deletes it while the bake can
   still be in progress (see *Bake protection is bounded*). Its TTL is `T3BOAT_BAKE_MAX_MINUTES` (default 60), so
   boat stops it by itself when that bound runs out. The reaper never renews or scans it (it is never
   idle-for-deletion), and it cannot be resumed.
2. Installs the **local** T3 version (`T3BOAT_T3_VERSION`, else `t3 --version`: the version the server links to),
   node, and the Claude Code and Codex CLIs (the same `install.sh` as a cold boot).
3. With `repo` (default: none, a *base* snapshot): clones it through the slice-1 guarded checkout (owner
   allowlist, ref validation, `expectedSha` checked against `headSha`, no redirects), hashes its lockfile
   (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock(b)` or `package-lock.json`, sha256) and installs the dependencies
   from it (`pnpm install --frozen-lockfile`, `yarn install --immutable`, `bun install --frozen-lockfile`,
   `npm ci`). A failed install fails the bake.
   Then it **verifies the tools**: `t3 --version` must be exactly the expected version, and `claude` and `codex`
   must be on the `PATH` and run (`--version`). A missing or wrong tool fails the bake; no snapshot is saved.
4. Scrubs per-machine T3 state (stops `t3 serve`; removes `~/.t3/userdata` except `settings.json`, the env file,
   logs and shell history), so sandboxes started from the snapshot never share a T3 identity, pairing or project
   registry. Installed binaries, settings, `serve.sh` and the checkout stay.
5. Saves the snapshot under a name unique to this bake (`t3b-<repo hash>-<yyyymmddhhmmss>-<12 random hex>`; a
   name the catalogue already holds, as an entry, a pending delete or a save in flight, is never taken; the name
   is picked and reserved in one catalogue write). Before asking boat to save, it durably records a **save intent** (`saving` in `snapshots.json`: the name, the bake
   sandbox id and a timestamp), so a crash anywhere after that point leaves a record the prune reconciles
   (below), never an untracked snapshot on boat. It waits until boat reports the snapshot `ready` (30 min max),
   then, in one write, drops the save intent and catalogues it in `<stateDir>/snapshots.json` with its T3 version, repo (`owner/name` and a
   hash of the exact clone URL, never the URL), lockfile and its hash, commit and date. boat's saved snapshots
   carry only a name, so this catalogue is where the labels live; it is written under a lock and redacted.
6. **Deletes the bake sandbox**, only after its snapshot is confirmed `ready` and catalogued, and forgets its
   record, so repeated bakes leave no protected VMs behind. Publishing the snapshot also records the retirement
   (a forced, explicit destroy on the record), so a crash before the DELETE leaves a delete the GC finishes. A saved snapshot does not depend on its source sandbox
   (see *Live-pilot assumptions*), so this never deletes the snapshot. If that DELETE fails, the bake still
   succeeds (`bakeSandboxDeleted: false`): the sandbox loses its protection (the `t3boatProtected` label is
   removed with `PATCH /sandboxes/{id}` `{ labels }`, and the record marker is dropped), its TTL is shortened to
   5 min so boat parks it soon, and its record carries a forced, explicit destroy that the GC finishes once boat
   reports it archived. Unlike other decided deletes, a bake sandbox's is **not** voided when boat reports it
   live: it is never renewed, so it parks at its TTL and the GC then deletes it. `boat_bake` returns
   `bakeSandboxDeleted` (`true`, or `false` when this fallback took over).
7. **Prunes** (below).

A failed bake goes through the slice-1 delete-first cleanup (boat DELETE first; a commit-guard failure always
deletes, even with `T3BOAT_KEEP_FAILED=1`; a failed DELETE leaves a *forced* destroy the GC finishes, and the
sandbox's protected label is dropped). A failed bake kept with `T3BOAT_KEEP_FAILED=1` first **loses its
protection** (label and record marker), so it parks at its TTL and the normal GC deletes it after the grace. If
the label can't be dropped, it is deleted instead of kept. It never
deletes or replaces an existing snapshot: every bake saves under a new name, and only that name, when the
catalogue does not hold it as a snapshot, is queued for deletion at the next prune if its save failed or timed out.

### Bake protection is bounded

None of the cleanup above has to succeed for a bake sandbox to be reclaimed. Its protection is decided by the
reaper and the GC from durable facts alone, on every pass and by any manager (also a fresh one after a crash):
a sandbox that is a bake (record field `bake`, or boat's `t3boatBake` label) is protected only while its bake
can still be in progress, that is, both

- it was created less than `T3BOAT_BAKE_MAX_MINUTES` (default **60**) ago (the earlier of the record's
  `createdAt` and boat's `createdAt`; with neither readable, the protection has already run out), and
- no catalogued snapshot names it as its source (`sourceSandboxId`).

Once either is false, the GC treats it like any other parked sandbox (archived, the pinned park past the grace)
even if `protected: true` or `t3boatProtected=1` is still set (an outage can stop t3boat from removing them). A
bake still within the bound is never deleted. Protection of a sandbox that is not a bake (`protected` at create)
is unchanged.

### Create from a snapshot

`boat_sandbox_create` (and `t3boat create`) looks up the catalogue:

- the newest snapshot with **the same T3 version**, first among those baked for this repo at the same clone URL,
  else among base snapshots;
- it is leased (so no prune removes it while this create runs) and checked on boat (`GET /saved-snapshots/{name}`
  must say `ready`);
- the sandbox is created with `from: <name>` (start pacing, kind `create`); no install runs;
- the shared post-boot T3 init runs: start `t3 serve`, then the guarded checkout **with a fetch first** (a restored
  checkout is as old as the bake, so branches and tags are fetched and `ref` resolves to today's tip; the exact
  commit is checked out and `expectedSha`/`headSha` are enforced as in slice 1, delete on mismatch). With no
  `ref` and no `expectedSha`, the remote's **default branch** is resolved after the fetch
  (`git remote set-head origin --auto`) and its tip is checked out on that branch, so the create never runs on the
  baked commit. `headSha` reports the resolved tip; if the default branch can't be resolved, the create fails.
  If the refresh fetch itself fails (for example a private repo t3boat's git cannot reach), the create fails with
  `repo-not-on-boat-env` (see *Repo preflight*), and the sandbox is deleted.
  Then the dependency step, then expose, pair and link;
- dependencies are reinstalled **only when the lockfile hash changed** since the bake (or a lockfile appeared). A
  base snapshot has no baked dependencies, so a repo create on it installs none, as on a cold boot. A failed
  refresh **fails the create** (delete-first cleanup): the installer (`npm ci` removes `node_modules` first, for
  example) may already have erased the baked dependencies, so the sandbox is not handed out. The snapshot itself
  is untouched.

The result says which path was used: `bootPath: "snapshot"` with `snapshot` (and `boot.snapshotId`), or
`bootPath: "cold"` with `coldReason`.

### Fallback to a cold boot

Cold (today's path, unchanged) when: there is no snapshot (`no base snapshot`, `no snapshot for <repo> or a base
snapshot`); only snapshots of another T3 version exist (`T3 version mismatch: … has t3 X, local t3 is Y`); the
catalogue is unreadable; boat no longer has the snapshot (it is dropped from the catalogue) or does not report it
ready; it was pruned meanwhile; or the create passed `snapshot: false` (`--no-snapshot`). The reason is in the
result (`coldReason`) and the log.

### Staleness

A snapshot older than `T3BOAT_SNAPSHOT_MAX_AGE_DAYS` (default **7**: T3 Code and dependencies move weekly or faster,
and an older snapshot mostly reinstalls anyway) is stale. `T3BOAT_SNAPSHOT_STALE` decides:

- `warn` (default): boot cold, with a `WARNING:` in the log and in `boot.warnings`;
- `rebake`: bake a fresh snapshot for the same key first (same repo, ref and `expectedSha`), then boot from it
  (`boot.rebaked: true`). If the rebake fails, boot cold with a warning.

### Pruning

After a **successful** bake only, t3boat keeps the `T3BOAT_SNAPSHOT_KEEP` (default **2**) newest snapshots per key
and deletes the older ones on boat. The key is the repo at its clone URL, or "base": a bake for a new T3 version or
a changed lockfile supersedes older ones of the same repo. A snapshot is never pruned while a running create uses
it: a live lease (its process is alive; a lease that can't be read counts as live) or a sandbox record still in
setup that booted from it. If any sandbox record is unreadable, nothing is pruned (it can't tell).

Pruning is ordered so an interruption never orphans a snapshot on boat:

1. under the catalogue lock, the names to delete are added to `pendingDeletes` in `snapshots.json` (durable). They
   stay catalogued, but a pending name is never picked or leased again;
2. `DELETE /saved-snapshots/{name}` on boat;
3. only when that succeeds (a 404 counts as success) is the name removed from the catalogue and from
   `pendingDeletes`.

A failed or interrupted delete stays pending and is retried by the next prune (after the next successful bake,
and on every GC pass). Pruning never goes below the retention limit: a pending name that is one of its key's
`T3BOAT_SNAPSHOT_KEEP` newest catalogued snapshots is not deleted, and its intent is dropped.

**One prune at a time, all slots every GC pass.** All pruning (the post-bake prune, pending-delete retries and the
reconcile below) is one pass over **every** key, run under the GC lock (`<stateDir>/gc.lock`: one owner, the same
takeover rules as the GC). Every GC pass runs it; a bake runs it eagerly as a best-effort trigger, and if the lock
is busy the bake skips it and the next GC pass catches up (no new bake needed). After taking the lock the prune
re-reads the catalogue, the leases and the sandbox records; it first drops pending names within the retention
limit, then marks every key's snapshots past `T3BOAT_SNAPSHOT_KEEP` (not in use) for deletion. Right before each
DELETE it checks again that the name is still pending, not leased, not booted from by a sandbox in setup, and
outside the retention limit, and that every sandbox record is still readable (an unreadable one stops the prune).
On equal creation times the snapshot catalogued last counts as the newest.

`T3BOAT_SNAPSHOT_KEEP` is read from each process's own environment. If processes sharing a state dir set
different values, the GC lock owner's value wins for that pass (an owner with `KEEP=2` trims only to 2).

**Save intents (reconcile).** A save intent is never leased or picked for a create. If a bake ended without
recording the outcome (it crashed between boat's save and the catalogue write), its intent stays. Once it is older
than `T3BOAT_BAKE_MAX_MINUTES` + 45 min (the bake sandbox stops at the bound, and a save is awaited at most 30
min, plus a margin), the bake can no longer be running: the prune moves the name to `pendingDeletes`, so boat's
copy is deleted (a 404 means boat never stored it, and the name is simply dropped). Younger intents are never
touched: their bake may still be saving.

### Timing

Every create (and resume and bake) records `boot.timing` in its state record and result: `startedAt`, `totalMs`
(create start, before any pacing wait, to linked) and `phases` in ms: `pacing`, `snapshotRestore` or `coldCreate`
(boat create until ready) or `resume`, `install` (cold and bake), `t3Serve`, `checkout`, `deps`, `link` (expose,
pairing, link) and `snapshotSave` (bake). Like every record field it is written through the redactor.

### Resume

`boat_sandbox_resume` / `t3boat resume <id>` brings a parked sandbox back:

1. Reads boat (404, malformed answers and `archiving` are refused) and claims the record with a compare-and-swap
   to `starting`: if the GC decided a delete (`destroying`) or changed the record meanwhile, the resume is refused;
   once claimed, a GC decision made on the old version is stale and the GC does not delete.
2. Waits for a start slot (start pacing, kind `resume`). The wait can be long, so right after it the record is
   **claimed again** with a compare-and-swap: if anything changed it meanwhile (the TTL tick, a GC decision), the
   resume aborts without calling boat and writes nothing. Then `POST /sandboxes/{id}/resume` with the sandbox's
   TTL, and it waits until ready. A sandbox boat already reports running (resumed outside t3boat) skips this step.
   (Create and bake pace before any record exists, so they hold no claim during the wait.)
3. Runs the **same post-boot T3 init** as a snapshot boot: restart `t3 serve`, expose the port again, create a
   fresh pairing code, drop the old link and link again (the `environmentId` may change).
4. Marks it `ready` and live (park fields cleared, `lastBoatState: "live"`), so the TTL tick and the GC treat it
   like any running sandbox. Its lifetime ceiling and UNKNOWN ceiling count from `resumedAt`. While a resume is in
   progress the TTL tick leaves the record alone even if boat still reports it archived.

Every state write after the claim (including the T3 init's) is a compare-and-swap on that claim: if a concurrent
destroy (`destroying`) or another manager took the record, the write is refused, the resume stops and writes
nothing, so a destroy is never overwritten back to `ready`.

A failed resume never deletes the sandbox: the error is recorded and it goes back to normal management (it parks
again at its TTL when idle). If boat had already started it, its old park evidence is cleared, so a later park
starts its own grace.

### Park

`boat_sandbox_park` / `t3boat park <id>` stops a sandbox now instead of waiting for its TTL (for example once a
builder's push is verified, to free a concurrency slot):

1. Refuses an unknown sandbox, a bake sandbox (it parks at its own TTL), one being destroyed or still being set
   up, and one Boat no longer has (404) or answers for with a malformed body. A sandbox Boat already reports
   `archived` is only recorded as parked (no second stop).
2. `POST /sandboxes/{id}/stop` (never `force`: a forced stop discards work written since the last snapshot). Boat
   saves the disk first, then stops it.
3. Reads Boat every 2 s until the sandbox is `archived` (up to 10 minutes). A stop Boat refuses fails the park
   with Boat's reason: an error answer to the stop call, or a stop operation (`operation` on the answer, `stop`
   on the sandbox) that is `failing` (the disk save fails; Boat retries for up to 5 minutes), `failed` or
   `superseded` (a resume ended it). The sandbox then keeps running with its data and stays under normal
   management. A stop still running after 10 minutes is reported too; the TTL tick marks it parked when Boat
   finishes.
4. Records `phase: "parked"` with the same park bookkeeping as the TTL tick (`parkedAt` now, Boat's `stoppedAt`
   pinned), so the GC grace (`T3BOAT_PARKED_GC_HOURS`) runs from this park. A concurrent destroy owns the record
   and is never overwritten. Nothing is deleted and the T3 link stays.

A stopped sandbox keeps its disk and does not count toward Boat's concurrency limit. `boat_sandbox_resume` brings
it back with its T3 link restored (see *Resume*; use the `environmentId` it returns).

### Boat limits: fail fast with the retry time

Boat never queues a start: a create, bake or resume over a limit is refused with `429` and nothing runs. Boat
answers `rate_limited` for a full start window (minute, hour or day; the body names `window`, `limit`, `cause` and
`nextStartAt`) and `limit_reached` / `member_limit_reached` for its concurrency cap (only `Retry-After`, 30 s).
t3boat handles both the same way:

- The boat client never retries these answers (other retryable answers, such as `503` or the per-IP request limit,
  keep their retry). The old loop made up to 8 attempts with pauses up to 30 s: the 3-minute hang.
- When the retry time (`nextStartAt`, else now + `Retry-After`) is at most 60 s away, the create or resume waits
  for it **once** (reported as progress) and tries **once** more (a create with a fresh idempotency key).
- Otherwise, or when that retry is refused too, it fails at once with a `start limit:` error that names Boat's
  `nextStartAt` (ISO time), the limit kind (`start-rate` or `concurrency`) and Boat's code, window, limit and
  cause. Nothing was started: retry after that time (for a concurrency limit, parking or destroying a sandbox
  frees a slot sooner). A resume refused this way leaves the sandbox parked.
- The client-side start pacer follows the same rule: it waits at most 60 s in total, then fails with the next free
  time (`limit kind start-rate`, from t3boat's start pacing).

An orchestrator should report that time (for example a blocked status with `retry-at <nextStartAt>`) and end its
turn instead of retrying in a loop.

### Live-pilot assumptions

No boat account was used to build this; the client follows boat's public API reference, and these shapes are
assumed until the live pilot confirms them:

- `POST /saved-snapshots` `{ sandboxId, name }` answers `202` with `{ snapshot: { name, status: "saving" } }`;
  `GET /saved-snapshots/{name}` returns `{ snapshot: { name, status: "saving" | "ready" | "failed", snapshotId?,
  error? } }`, `404 snapshot_not_found` when missing; `DELETE /saved-snapshots/{name}` deletes it (404 = gone).
  Names match `^[a-z0-9][a-z0-9-]{0,62}$`. Saved snapshots have no labels, hence the local catalogue.
- `POST /sandboxes` accepts `from: <saved snapshot name>` together with an explicit `type`, `labels`, `env`,
  `ttlSeconds` and `environment`, and the new sandbox is independent of the bake sandbox.
- `POST /sandboxes/{id}/resume` `{ ttlSeconds }` answers `202` (`{ sandbox: { state: "provisioning" } }`), counts
  as a start, and the sandbox reaches `ready`/`idle`/`running` (polled with `GET`). `409` codes such as
  `sandbox_stopping` are reported, not retried (only boat's retryable answers are).
- A full start or concurrency limit answers `429` with `code` `rate_limited` (with `window`, `limit`, `cause`,
  `nextStartAt` and `retryAfterSeconds` at the top level of the body or in `error.details`; both are read) or
  `limit_reached` / `member_limit_reached` (`Retry-After` only), per boat's limits page.
- `POST /sandboxes/{id}/stop` `{}` answers `202` (or `200` when already stopped) with `operation: { status,
  error }`; `GET /sandboxes/{id}` carries the same operation as `stop` and reports `archiving`, then `archived`.
- A saved snapshot of a sandbox restores its home directory (installed tools under `~/.local`, `~/.t3boat`,
  `~/.t3/userdata/settings.json`, the checkout and `node_modules`), and a restore is a reboot: no process survives,
  so `t3 serve` is always started by the T3 init.
- A saved snapshot is independent of its source sandbox: boat's snapshot docs say the sandbox "can change, stop,
  or be deleted and the saved snapshot still deploys". t3boat therefore deletes the bake sandbox (`DELETE
  /sandboxes/{id}`) once the snapshot is `ready`; that DELETE removes the sandbox's own snapshots, not saved
  snapshots taken from it. The live pilot should confirm a create `from` the name still works after the delete.
- `PATCH /sandboxes/{id}` `{ ttlSeconds }` without `extendOnly` sets the auto-stop to now + ttlSeconds, and
  `PATCH /sandboxes/{id}` `{ labels }` replaces the sandbox's labels (both used only when a bake sandbox's DELETE
  failed: drop its protected label and park it early).

## State

Every MCP server (T3 starts one per thread that uses it) and the CLI share one state dir, `T3BOAT_STATE_DIR`
(default `~/.t3boat`). Each sandbox has its own record, `<stateDir>/sandboxes/<sandboxId>.json`, so servers see and
manage each other's sandboxes without overwriting each other's records:

- **Versioned compare-and-swap.** Each record has a `version` that every write bumps. A write takes the record's
  lock, reads the current record, applies only its own change (patch) to it, and writes (unique temp file, then
  rename) only if the version on disk is still the one it read; the check is repeated right before the rename. A
  writer that lost its lock therefore fails instead of overwriting a newer record. A server's in-memory copy
  never leaks into a write, and a reload replaces it whole (fields removed on disk are dropped), so a stale copy
  cannot restore what another server removed.
- **Tombstones.** Deleting a record writes `<id>.deleted` first and then removes the record. Nothing writes a
  tombstoned id again: not a late update, not a retry after a failed write, not a legacy migration. A failed
  write never queues a retry, except the very first write of a sandbox this process just created (kept in
  memory so this process still cleans it up).
- **Locks.** `<id>.json.lock` is created with `O_EXCL` and holds `{pid, token, at}`. It is taken over only when its
  holder process no longer exists (the state dir is assumed to be local to one machine), or after 10 minutes
  (critical sections are synchronous and take microseconds; only a stopped process holds a lock that long, and
  compare-and-swap stops its late write). A takeover moves the lock aside atomically and checks it moved the
  lock it judged; a process only removes a lock that still holds its own token.
- **Phases.** `creating → installing → starting → linking → ready`, then `parked`, and `destroying` once a delete
  is decided (the GC retries it; that is safe because deletes are idempotent: boat's 404 counts as already gone,
  and an unknown link counts as already unlinked). Records from the older claim-based reaper are migrated on
  load: `claimed` goes back to `ready` (a claim never sent anything to boat) and claim fields are dropped;
  `destroying` stays decided.
- **GC lock and stamps.** `<stateDir>/gc.lock` (one GC pass at a time; taken without waiting; refreshed by its
  holder before every sandbox and immediately before each DELETE, taken over only from a dead pid or after 6 h
  without a refresh; a holder that detects its token was replaced or aged past 6 h stops without forgetting or
  counting — see *Known residual risk* above), `gc.json` (when the last pass ran), `starts.json` + `starts.lock`
  (the shared start-pacing log).
- **Legacy migration.** A `state.json` from an older version is migrated once: one process claims it with an
  atomic rename, writes each record (sanitized, see *Redaction*) unless the id already has a record or a
  tombstone, and removes the legacy file. If a write fails, only the rows not yet written are put back for a
  later retry. A claim left by a crashed migration is picked up after a minute. An older t3boat still running
  against the same dir would keep writing `state.json`; restart it.

## Configuration

| Env var | Default |
| - | - |
| `BOAT_API_KEY` | required (without it the MCP server only answers `boat_doctor`) |
| `BOAT_API_BASE` | `https://boat.dev/api/v1` |
| `T3BOAT_T3_VERSION` | local `t3 --version`, so both ends match (installed with `t3.codes/install.sh`) |
| `T3BOAT_T3_CLI` / `T3BOAT_T3_HOME` | `t3` on PATH, else `~/.t3/bin/t3` (desktop app shim) / the CLI's default `~/.t3` (`T3CODE_HOME`) |
| `T3BOAT_FORWARD_ENV` | **removed**: ignored with a warning (see *Credentials on the sandbox*) |
| `T3BOAT_REAP_INTERVAL_SECONDS` | `60`; the TTL/scan tick |
| `T3BOAT_TTL_MINUTES` | `30`; default initial TTL: an idle sandbox parks about this long after its last renewal |
| `T3BOAT_TTL_EXTEND_MARGIN_MINUTES` | `max(10, 2 × reap interval)`; renew a busy sandbox's TTL when less than this is left |
| `T3BOAT_TTL_EXTEND_STEP_MINUTES` | `30`; each renewal sets the deadline this far from now (at least margin + 1) |
| `T3BOAT_TTL_HARD_CEILING_MINUTES` | `480`; no renewal goes past `createdAt` + this, best effort (per-sandbox `maxTtlMinutes` may lower it) |
| `T3BOAT_TTL_UNKNOWN_CEILING_MINUTES` | `90`; UNKNOWN-driven renewals stop this long after the last complete scan |
| `T3BOAT_PARKED_GC_HOURS` | `24`; the GC deletes a sandbox parked longer than this |
| `T3BOAT_GC_INTERVAL_MINUTES` | `15`; at most one GC pass per this interval across all servers on the state dir |
| `T3BOAT_STARTS_PER_MINUTE` / `_PER_HOUR` / `_PER_DAY` | `12` / `60` / `200` (boat's $20 plan); a start waits at most 60 s beyond these, then fails with the next free time |
| `T3BOAT_STATE_DIR` | `~/.t3boat` |
| `T3BOAT_SKIP_LINK` | `1` = provision + pair the VM but don't link it locally (testing) |
| `T3BOAT_KEEP_FAILED` | `1` = keep a sandbox whose setup failed, for debugging (never renewed: it parks, then the GC deletes it; a failed bake loses its protection first) |
| `T3BOAT_ALLOWED_OWNERS` | **required** (no default); comma-separated GitHub owners whose repos may be cloned (case-insensitive) |
| `T3BOAT_ALLOW_SSH_REPOS` | unset (https only); `1` = opt in to GitHub ssh URLs (`git@github.com:...`, `ssh://git@github.com/...`) — **weaker**: GitHub follows repository transfers server-side over ssh past the owner allowlist |
| `T3BOAT_MAX_SIZE` | `small`; largest `size` (`small` < `medium` < `large`) a create may request. `medium` is sent to boat as its `default` type (4 vCPU, 8 GB); boat's `large` needs a paid plan (not the trial) |
| `T3BOAT_DOCTOR_STRICT` | `1` = `doctor` / `boat_doctor` treat an unverifiable AI proxy state as a failure |
| `T3BOAT_SNAPSHOT_MAX_AGE_DAYS` | `7`; a snapshot older than this is stale (see *Golden boot*) |
| `T3BOAT_SNAPSHOT_STALE` | `warn`; what a create does with a stale snapshot: `warn` (boot cold with a warning) or `rebake` (bake a fresh one first) |
| `T3BOAT_SNAPSHOT_KEEP` | `2`; snapshots kept per key after a successful bake (older ones are pruned, never one in use) |
| `T3BOAT_BAKE_MAX_MINUTES` | `60`; a bake sandbox's TTL and the bound on its protection: past it (or once its snapshot is catalogued) the GC reclaims it like any parked sandbox (see *Bake protection is bounded*) |

## Safety guards

The allowlist, ref rules and size cap run before any VM is created, so a rejected request creates nothing.
The commit guard runs on the VM after the clone and checkout; when it fails the sandbox is always deleted.

- **Repo owner allowlist (https only by default)**: only credential-free GitHub https repos
  (`https://github.com/<owner>/<repo>[.git]`) whose owner is in `T3BOAT_ALLOWED_OWNERS` can be cloned by default.
  Other hosts, local paths, unparseable URLs and URLs carrying credentials (`user:pass@`, `token@`, any ssh user
  other than `git`) are rejected. GitHub ssh URLs (`git@github.com:<owner>/<repo>.git`,
  `ssh://git@github.com/...`) are **rejected by default** because GitHub follows repository renames and ownership
  transfers server-side over ssh, which would bypass the owner allowlist. Set `T3BOAT_ALLOW_SSH_REPOS=1` only if
  you explicitly accept that weaker guarantee. This also applies to the default (the current project's origin).
  Stored and displayed repos are `owner/repo`.
- **No redirects**: clone and every fetch in the setup step run with `-c http.followRedirects=false` (clone also
  stores it in the checkout's config). GitHub redirects transferred or renamed repos, so over https such a redirect
  fails the setup (a guard failure: the sandbox is deleted) instead of cloning a repo now owned by someone else.
  Because ssh cannot be controlled client-side, ssh URLs are disabled unless `T3BOAT_ALLOW_SSH_REPOS=1` is set.
- **Redaction**: one redactor (`src/redact.ts`) runs on every string that leaves the process or is saved:
  stderr log lines, progress messages (also MCP progress notifications), errors, every MCP tool result (one
  `redactedText` chokepoint, including `boat_sandbox_exec`, `boat_sandbox_list` and `boat_doctor`), the error results
  the MCP SDK builds itself (input-validation errors, which quote the bad value; unknown tools; uncaught handler
  errors), CLI output and CLI argument-parse errors, uncaught process errors, errors from local `t3` subprocesses,
  and every state record. It strips userinfo from any `scheme://user[:pass]@host`
  in the text (whatever characters the password has) and masks:
  - `user:secret@host` scp forms and GitHub tokens (`ghp_`/`gho_`/`ghs_`/`ghu_`/`ghr_`, `github_pat_`, `x-access-token:`);
  - boat API keys (`boat_…`, older `box_…`) and `Authorization: <scheme> …` values (spaces/tabs only, never
    across a line break, so an empty `Authorization:` line leaves the next line alone);
  - Anthropic keys and Claude OAuth tokens (`sk-ant-…`, the shape of `CLAUDE_CODE_OAUTH_TOKEN`) and OpenAI keys
    (`sk-…`, `sk-proj-…`);
  - credential assignments: for any name the env guard treats as a credential (same rule, any case), everything
    after a label with `=` or `:` (`NAME=`, `"name": `, `password: `, `Secret = `; any case, anywhere in the line,
    e.g. after a log prefix such as `2026-12-06 INFO`) is masked **to the end of the line**, never past a line
    break. A credential label always masks, even when its value starts with `//`. The value is not parsed, so quotes, apostrophes, spaces, backslashes and comments can't leave a suffix
    visible; the rest of that line is over-masked on purpose. An empty value (`DB_PASSWORD=`) is left as is, and
    only a value that is exactly `***` counts as already masked;
  - PEM private keys: from `-----BEGIN … PRIVATE KEY-----` through the matching `END` line, body included (an
    unterminated block is masked to the end of the text);
  - HTTP auth schemes with their credential: `Basic …`, `Bearer …`, `Token …`, `Negotiate …` (when the credential
    looks like one, so prose such as "token expired" stays) and `Digest k=v, …` to the end of the line;
  - T3 pairing credentials: `"credential"`/`"pairingCode"`/`"token"`-style JSON fields (the output of
    `t3 auth pairing create --json`), `--pairing-code` arguments, `code=`/`token=` URL parameters, and the literal
    pairing code in any error from a local `t3` subprocess;
  - email addresses (account identities in upstream errors); `git@host` and `user@host:path` ssh remotes are kept;
  - in structured values (tool JSON, state), the whole value of any credential-named key. Structured results
    (such as `exec` output) are redacted string by string **before** they are serialised, so masking can never
    swallow an escaped newline or a closing quote and the printed JSON always parses.

  Every pattern runs in linear time (bounded quantifiers, run-start anchors): 256 KiB of base64, hex or random
  text redacts in milliseconds (tested). Records written by an older version (a legacy `state.json` or a per-sandbox file) are
  cleaned on load and rewritten; the legacy file is removed after migration.
- **Cleanup**: when setup fails, the boat delete is the first thing that runs, before any state write, progress
  callback or unlink. Progress callbacks can't throw into create, state writes in cleanup are best effort, and a
  failing delete is appended to the original error instead of replacing it (the record is kept as `destroying`
  so the GC retries).
- **Ref rules**: `ref` must be a 40-hex SHA or a name of `[A-Za-z0-9._/-]`, 1-200 chars, not starting with `-` or
  `/`, without `..`, `//` or `@{`, and not ending with `/`, `.` or `.lock` (`REF_RE` in `src/guards.ts`).
  Values are still shell-quoted on the VM, and the ref is resolved to a commit
  (`git rev-parse --verify --end-of-options <ref>^{commit}`, remote branch first, then tag/SHA, then a fetch)
  before checkout, so a file path can never be taken for a ref.
- **Size cap**: `size` maps to boat's sandbox `type`, which is always sent (`small` when `size` is omitted).
  Requests above `T3BOAT_MAX_SIZE` are rejected. There is no concurrency cap.
- **Commit guard** (after checkout, on the VM): an existing checkout dir (normally Boat's pre-clone of an
  environment repo) is reused only if its `origin` names the requested repo: the effective fetch URL, every fetch
  URL (`--all`) and every push URL (`--push --all`) must each equal one of the requested repo's accepted spellings.
  For an https GitHub repo those are precomputed in TypeScript (`githubOriginForms` in `src/guards.ts`): lower case,
  with and without `.git`, with and without one trailing slash; git's output is lower-cased and compared exactly
  (a shell `case` on quoted literals, no regex in the shell). Spellings that would name another repo are left out
  (for a repo literally named `x.git`, `.../x.git` names `x`). git's output is captured byte for byte (a sentinel
  keeps trailing newlines), so each check must print exactly one URL line. Anything else fails with
  `origin-mismatch`: another owner or repo, credentials in the URL (`user:token@`), a port, a query or fragment, an
  extra path segment, ssh or http, a URL ending in a newline, or a second (even blank) URL. The raw
  `remote.origin.url` / `remote.origin.pushurl` config is checked for empty values too, since some git versions
  (e.g. 2.52) hide an empty `pushurl` from `get-url`. An allowed ssh repo must match exactly. A fresh clone is checked the same way. After the checkout the sandbox reports its real `git rev-parse HEAD`, returned as `headSha` by
  `boat_sandbox_create` / `boat_sandbox_list` (and the CLI). Pass `expectedSha` (full 40-hex SHA,
  `--expected-sha` on the CLI) to pin the checkout: that commit is checked out (after `ref`, if given), and if HEAD
  differs (or cannot be read) the create fails and the sandbox is deleted. The whole clone/checkout/HEAD step is
  guarded this way, pinned or not: if it fails for any reason (unknown ref or SHA, failed fetch, transport error)
  the sandbox is deleted even with `T3BOAT_KEEP_FAILED=1`, which only keeps sandboxes for other setup failures.
- **Repo not on the Boat environment**: when the checkout dir is missing, or the ref/`expectedSha` is not in its
  local objects, or a restored snapshot checkout can't be refreshed, t3boat tries its own clone/fetch (no
  credentials, `GIT_TERMINAL_PROMPT=0`, the same hardening as above). If that fails, the guard code is
  `repo-not-on-boat-env` and the error starts with the fix (`boat env add-repo <env> <owner>/<repo>`, then retry);
  git's own output (such as "could not read Username") only follows as detail. The cause is classed cheaply from
  git's message: credentials needed or repo not found, network, redirect, missing (the remote has no such ref or
  commit: not pushed yet?), or other. t3boat's own clone/fetch never sends credentials (see *Repo preflight*).
  See *Repo preflight*. Without `expectedSha`, `ref` (branch, tag or SHA) is checked
  out and `headSha` tells you what it resolved to, so QA can record it and a merge can be pinned to it.

## CLI

`npx t3code-boat` with no arguments starts the MCP server on stdio (installed globally, the command is also available as `t3boat`). With arguments it is a CLI over the same operations:

```
npx t3code-boat create [--repo <url|none>] [--ref main] [--expected-sha <40-hex>] [--size small] [--ttl 30] [--max-ttl 480] [--access full-access] [--no-snapshot]
npx t3code-boat bake [--repo <url|none>] [--ref main] [--expected-sha <40-hex>] [--size small]
npx t3code-boat resume <id> | park <id> | snapshots
npx t3code-boat doctor [--strict]
npx t3code-boat list | destroy <id> [--force] | exec <id> <cmd> | reap | gc
```

The TTL tick and the GC run inside the MCP server. Sandboxes made with the CLI while no server runs are parked by
boat's TTL; `npx t3code-boat reap` runs one tick plus a GC pass (if none ran within its interval), and
`npx t3code-boat gc` runs a GC pass now (still one at a time, under the lock). `--idle` is accepted but deprecated.

## Known limits

This is a proof of concept.

- The lifetime ceiling (`maxTtlMinutes`, default 480) applies also to a task that is still running or waiting on
  input (it is best effort: boat may park it a little after). TTL renewal needs a running t3boat server (or
  `t3boat reap` runs).
- A create or resume refused by a full Boat limit is not queued: it fails with the retry time (or waits once, at
  most 60 s), and the caller retries after it.
- Idle sandboxes are parked, not resumed automatically: a follow-up sent to a parked sandbox goes nowhere until
  someone runs `boat_sandbox_resume` (or `t3boat resume`) within the grace period (24 h by default), which restarts
  T3 in it and re-links it. A VM resumed by hand with `boat resume` is seen as live again, but its T3 server is
  only restarted by a t3boat resume.
- Snapshot boot reuses only snapshots baked by this machine's state dir (the catalogue is local), and the boot-time
  target (~40 s) is unmeasured until the live pilot.
- "Ended with a question" is a heuristic: the last assistant message ends in `?`. An agent that closes with an
  optional offer ("Want me to also …?") keeps the sandbox up until the thread is settled, the sandbox is destroyed,
  or the ceiling.
- The idle check lists each project's threads, not their child threads.
- Project discovery reads T3's internal database (layout of T3 0.1.13, the version t3boat installs). A T3
  version that moves the registry makes every scan UNKNOWN, so sandboxes are renewed up to the UNKNOWN ceiling
  (90 min after the last complete scan) and then parked, with a warning each tick, until t3boat is updated.
- A thread started on a sandbox in the moments before boat parks it (between the last scan and the deadline) is
  stopped with the VM. Nothing is deleted on that basis: the disk is kept through the grace period.
- `delegate_task` to a remote environment does not support `isolation: "worktree"`; pass `target.model` if the VM
  lacks the provider instance you use locally.
- The T3 server is reachable on a public boat URL. It still needs OAuth (pairing code, 10 min, one-time) for access.
- `t3 environment link` writes your live `~/.t3` database (that's how T3 links without the UI).

## Development

```bash
git clone https://github.com/trevize-dev/t3boat && cd t3boat && npm install
echo 'BOAT_API_KEY=boat_…' > .env   # loaded automatically from a checkout
node bin/t3boat.mjs doctor           # a checkout runs src/ directly (Node ≥ 23.6)
npm run typecheck && npm run build
npm test                             # builds, then node:test (Node ≥ 22.18): fake boat API, local git and 127.0.0.1 only; temp state dirs
npm exec -- intent maintainer check  # validates the agent skill
```

Release: `npm publish` (runs typecheck and build first).

## License

[Apache 2.0](LICENSE)

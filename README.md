# t3boat

[`t3code-boat` on npm](https://www.npmjs.com/package/t3code-boat)

MCP server that lets a [T3 Code](https://github.com/pingdotgg/t3code) orchestrator thread boot a
[boat.dev](https://boat.dev) sandbox, use it as a linked T3 Code **environment** for subagents, and delete it
automatically when the work is done. Built on T3 Code's peer links (the *Linked environments* beta).

```
orchestrator thread ──boat_sandbox_create──▶ t3boat ──boat API──▶ VM: t3.codes/install.sh (same version) + claude/codex
                                                    │                 t3 serve :3773 → public HTTPS (boat host)
                                                    │                 git clone <repo> + t3 project add
                                                    └─local t3 CLI──▶ t3 environment link <url> --pairing-code …
orchestrator ──delegate_task(target.environmentId)──▶ thread runs on the VM, wakes the parent when done
t3boat reaper (every 60 s) ──t3 thread list on VM──▶ busy → PATCH ttlSeconds (up to the ceiling)
                                                    idle ≥ idleMinutes → t3 environment unlink + boat DELETE
```

The link is one-way: your machine holds a token for the sandbox, the sandbox gets nothing for your machine.

## Quick start

Requires Node ≥ 22.16 and T3 Code 0.1.7 or later.

1. **Turn on Linked environments** in T3 Code: *Settings → Labs → Linked environments*. t3boat turns it on in
   each sandbox itself.
2. **Get a boat API key**: `boat api-key create t3boat --preset ci`, or create one in the boat dashboard.
   Sandbox creation needs a paid boat plan or the free trial.
3. **Add the MCP server to your provider's config.** T3 Code has no MCP settings of its own: it gives each agent
   session T3's built-in tools (`delegate_task`, `t3_thread_*`, …) and the provider loads every other MCP server
   from its own config on the machine running the T3 server. So register t3boat with the provider your
   orchestrator threads use:

   ```bash
   # Claude Code
   claude mcp add t3boat --scope user -e BOAT_API_KEY=boat_… -- npx -y t3code-boat
   # Codex
   codex mcp add t3boat --env BOAT_API_KEY=boat_… -- npx -y t3code-boat
   ```

   Or in an MCP JSON config (`.mcp.json`, `~/.claude.json`, …):

   ```json
   {
     "mcpServers": {
       "t3boat": {
         "command": "npx",
         "args": ["-y", "t3code-boat"],
         "env": { "BOAT_API_KEY": "boat_…" }
       }
     }
   }
   ```

   New threads pick it up. In a thread that is already running, use **Restart agent session** from the command
   palette. A Claude instance with its own config directory (*Settings → Providers*, `CLAUDE_CONFIG_DIR`) reads its
   own MCP config: run `CLAUDE_CONFIG_DIR=<that dir> claude mcp add …` for it.

4. **Check the setup**: `BOAT_API_KEY=boat_… npx t3code-boat doctor` reports your `t3` CLI and version, whether linked
   environments are on, and whether the boat key works.
5. **Ask an orchestrator thread** to run something on a sandbox, e.g. *"Boot a boat sandbox and delegate the test
   fixes to it."* The server's instructions tell the agent the flow.

### Credentials on the sandbox

By default a sandbox gets what your boat environment holds: the Claude/ChatGPT logins from boat's
*Agents & Proxying* page, and your GitHub connection for cloning private repos. Agents on the sandbox can use those.
To pass something extra, list local env vars in `T3BOAT_FORWARD_ENV`, for example
`T3BOAT_FORWARD_ENV=CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token` makes a subscription token).

## Tools

| Tool | What it does |
| - | - |
| `boat_sandbox_create` | Boots and links a sandbox. Returns `environmentId` and `projectId` for `delegate_task`'s `target`. 1–4 min. |
| `boat_sandbox_list` | Managed sandboxes, their remote threads and statuses. |
| `boat_sandbox_destroy` | Unlink + permanently delete now. |
| `boat_sandbox_configure` | Change `keepAlive` / `idleMinutes`. |
| `boat_sandbox_exec` | Run a shell command on the VM (debugging). |

## Agent skill

The package ships an [Agent Skill](skills/orchestrate-boat-sandboxes/SKILL.md) for the orchestrator, published with
[TanStack Intent](https://tanstack.com/intent/latest). The MCP server already sends a short form of it to every
client. To also load the full skill in a project, install the package there and let Intent wire it up:

```bash
npm i -D t3code-boat
npx @tanstack/intent@latest install
```

## Cleanup policy

- **Idle reaper**: once a thread has run on the VM and no thread is busy or waiting on the user for `idleMinutes`
  (default 10), the environment is unlinked and the sandbox deleted. A sandbox where no thread ever started is
  reaped after `3 × idleMinutes`. `keepAlive` skips idle cleanup (the TTL and its ceiling still apply).
- **Deleting needs proof of idleness.** `t3 thread list` is per project (T3 has no VM-wide listing and no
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
  counts as busy (the busiest row is recorded). Listing order never picks between them. If any part of the scan fails or is incomplete, the sandbox is treated as busy: never
  deleted on that tick, and its TTL is extended. That covers: the registry can't be read (no database, not a
  database, unexpected schema, a project id that is NULL, empty, not a string or not a plain id); the exec fails or times out; output doesn't parse
  or lacks the final project count; `find` fails; a
  project's `t3 thread list` fails for a reason other than "not a T3 project"; no project is found on a sandbox
  that has a checkout or ever had threads; a question check fails, returns no row for a thread, or finds the
  thread changed since the list (status, latest or active run, `updatedAt`); or more than 100 completed threads
  need a question check. A thread that changed counts as busy.
- **Idle deletes are claimed, re-checked, then committed.**
  1. *Claim* (`phase: "claimed"`): under the record's lock, only if the record is still the version the
     decision was made on (another server may have recorded activity), the policy read from that record
     still calls for the delete (`keepAlive` off, idle for `idleMinutes` since `lastBusyAt`), and nobody else
     holds a fresh claim. A claim is intent only: nothing has been sent to boat. The version the claim wrote
     is kept by the claiming call itself (not taken from the shared in-memory copy, which reloads refresh).
  2. *Final scan*, one exec that brackets itself: list every project, run the question check on that
     listing, then list every project again. It proves idleness only if the first listing does (as above)
     **and** the second listing is identical row by row and field by field (no new or missing thread, no
     change to status, settled, run ids, `updatedAt`, pending counts or any other field, same projects).
     Otherwise the claim is released (back to `ready`) and the sandbox is kept.
  3. *Commit* (`phase: "destroying"`): synchronously, under the record's lock, only if the record's version is
     still the one our claim wrote (nothing but our claim changed it: every write, including `configure`,
     the CLI, recorded activity, TTL bookkeeping and another server's release, bumps the version), the claim
     is ours and has not run out, and the policy re-read from the record still calls for the delete. Then
     the DELETE goes out at once, with no other await between the end of the final scan and the request.
     The unlink follows the DELETE.
- **Claims run out; only their holder deletes.** An idle claim lasts longer than the worst case of the final
  scan's exec with every retry boat's client may make (8 attempts × (600 s command timeout + 90 s transport
  + 30 s retry pause) + 10 min, about 106 min). Another server that finds a `claimed` record whose claim ran
  out only puts it back to `ready` and decides from scratch on a later tick; it never deletes on someone
  else's claim. The holder, if it comes back after its claim ran out (or after the record changed), does not
  delete either. While a claim is fresh, other servers keep scanning the sandbox: activity they see is
  recorded (which makes the holder's commit fail) and a busy sandbox still gets its TTL extended.
- **Busy** means a run status of `preparing/queued/starting/running/waiting` (T3's run statuses; T3 reports
  `waiting` while a run has a pending user-input request or approval, or holds for awaited subagents).
- **A question is not idle**: a thread that waits on the user keeps the sandbox alive and counts as busy for TTL
  extension. That covers a pending question/user-input/approval request (`waiting`), a turn that *ended* with a
  plain-text question (T3 lists it as `completed`; the reaper runs `t3 thread show --json --messages 1` on every
  unsettled completed thread and checks, with jq on the VM, whether the last message is an assistant message
  ending in `?`, so message text never leaves the VM), and `pendingRequestCount > 0`. Other spellings some T3
  versions might use are matched defensively (statuses such as `awaiting-input`, `needs-input`, `input-required`,
  `pending-approval`; booleans such as `hasPendingQuestion`, `pendingApproval`, `pendingUserInput`). A settled
  thread is never waiting. Such a sandbox stays up until the question is answered, the thread is settled, the
  sandbox is destroyed, or the lifetime ceiling is reached.
- **TTL extension**: boat auto-stops a sandbox at its deadline even if t3boat is gone (initial `ttlMinutes`, default
  120). The lifetime ceiling is `maxTtlMinutes` from creation: `T3BOAT_TTL_HARD_CEILING_MINUTES` (default 480), or
  a lower per-sandbox `maxTtlMinutes` (a higher one is capped). The initial TTL is clamped to the ceiling too, and
  creation time is taken just before the create call. While a sandbox is busy and less than
  `T3BOAT_TTL_EXTEND_MARGIN_MINUTES` is left, the reaper sends `PATCH /sandboxes/{id}` with
  `{"ttlSeconds": n, "extendOnly": true}`; boat sets the deadline to now + n, and `extendOnly` means it only ever
  moves later (several servers extending one sandbox can't shorten it). n is computed right before the PATCH:
  `T3BOAT_TTL_EXTEND_STEP_MINUTES`, or the time left to the ceiling minus 60 s (boat applies the relative TTL a
  little after we send it), whichever is less. If boat still reports a deadline past the ceiling, a second PATCH
  (without `extendOnly`) pulls it back. Independently, on every tick and for every live sandbox, busy or not, a
  deadline boat reports past the ceiling is pulled back the same way until boat reports it within bounds
  (failures are logged, redacted, and retried next tick). At the ceiling the reaper stops extending and logs it once; boat then stops
  the sandbox even mid-task. A failed PATCH is logged (redacted) and retried on the next tick. The deadline is read
  from boat's `archiveAfter` each tick and kept in the record as `expiresAt`. Idle sandboxes are never extended.
- **Ticks never wait on one sandbox.** Every tick handles all sandboxes at once (no cap). Per sandbox it first
  runs a fast TTL step that never waits on a thread scan: read boat's deadline, pull it back if it is past the
  ceiling, and extend it if the sandbox was last known busy (its scan or delete from an earlier tick is still
  running, or within the extension margin the last scan was busy or incomplete, or activity was recorded).
  Then it starts that sandbox's scan and cleanup, unless the work from an earlier tick is still running
  (one in-flight job per sandbox). A scan that takes minutes therefore never delays another sandbox's TTL.
- **Input checks**: `ttlMinutes` (5–1440), `maxTtlMinutes` (5–1440) and `idleMinutes` (1–240) are validated
  before any VM is created. The CLI accepts plain numbers of minutes only (`--ttl 30`, not `--ttl 30m`). Any failure
  after the VM exists goes through the delete-first cleanup.
- **Crash-safe**: state survives restarts (see *State* below); a restarted server keeps reaping. Sandboxes carry the
  boat label `t3boat=1`; `boat_sandbox_list` reports labelled sandboxes it doesn't track.
- Order is unlink → delete, so T3's remote-delegation follower stops instead of retrying a dead peer.

## State

Every MCP server (T3 starts one per thread that uses it) and the CLI share one state dir, `T3BOAT_STATE_DIR`
(default `~/.t3boat`). Each sandbox has its own record, `<stateDir>/sandboxes/<sandboxId>.json`, so servers see and
reap each other's sandboxes without overwriting each other's records:

- **Versioned compare-and-swap.** Each record has a `version` that every write bumps. A write takes the record's
  lock, reads the current record, applies only its own change (patch) to it, and writes (unique temp file, then
  rename) only if the version on disk is still the one it read; the check is repeated right before the rename. A
  writer that lost its lock therefore fails instead of overwriting a newer record. A server's in-memory copy
  never leaks into a write, and a reload replaces it whole (fields removed on disk, such as a released claim, are
  dropped), so a stale copy cannot restore what another server removed.
- **Tombstones.** Deleting a record writes `<id>.deleted` first and then removes the record. Nothing writes a
  tombstoned id again: not a late update, not a retry after a failed write, not a legacy migration. A failed
  write never queues a retry, except the very first write of a sandbox this process just created (kept in
  memory so this process still cleans it up).
- **Locks.** `<id>.json.lock` is created with `O_EXCL` and holds `{pid, token, at}`. It is taken over only when its
  holder process no longer exists (the state dir is assumed to be local to one machine), or after 10 minutes
  (critical sections are synchronous and take microseconds; only a stopped process holds a lock that long, and
  compare-and-swap stops its late write). A takeover moves the lock aside atomically and checks it moved the
  lock it judged; a process only removes a lock that still holds its own token.
- **Reap claims.** `reapClaim: {by, at, until}` is written in the same compare-and-swap that re-checks the
  record. `phase: "claimed"` is an idle check in progress (see *Cleanup policy*; an expired one goes back to `ready`).
  `phase: "destroying"` means the delete was decided or already sent (failed, stuck, archived or gone
  sandboxes, or a committed idle delete); another server skips it while the claim is fresh (5 min) and then
  takes over and retries. That is safe because deletes are idempotent: boat's 404 counts as already gone, and
  an unknown link counts as already unlinked.
- **Legacy migration.** A `state.json` from an older version is migrated once: one process claims it with an
  atomic rename, writes each record (sanitized, see *Redaction*) unless the id already has a record or a
  tombstone, and removes the legacy file. If a write fails, only the rows not yet written are put back for a
  later retry. A claim left by a crashed migration is picked up after a minute. An older t3boat still running
  against the same dir would keep writing `state.json`; restart it.

## Configuration

| Env var | Default |
| - | - |
| `BOAT_API_KEY` | required |
| `BOAT_API_BASE` | `https://boat.dev/api/v1` |
| `T3BOAT_T3_VERSION` | local `t3 --version`, so both ends match (installed with `t3.codes/install.sh`) |
| `T3BOAT_T3_CLI` / `T3BOAT_T3_HOME` | `t3` on PATH, else `~/.t3/bin/t3` (desktop app shim) / the CLI's default `~/.t3` (`T3CODE_HOME`) |
| `T3BOAT_FORWARD_ENV` | comma-separated local env vars to inject into each sandbox |
| `T3BOAT_REAP_INTERVAL_SECONDS` | `60` |
| `T3BOAT_TTL_EXTEND_MARGIN_MINUTES` | `max(10, 2 × reap interval)`; extend a busy sandbox's TTL when less than this is left |
| `T3BOAT_TTL_EXTEND_STEP_MINUTES` | `30`; each extension sets the deadline this far from now (at least margin + 1) |
| `T3BOAT_TTL_HARD_CEILING_MINUTES` | `480`; no extension goes past `createdAt` + this (per-sandbox `maxTtlMinutes` may lower it) |
| `T3BOAT_STATE_DIR` | `~/.t3boat` |
| `T3BOAT_SKIP_LINK` | `1` = provision + pair the VM but don't link it locally (testing) |
| `T3BOAT_KEEP_FAILED` | `1` = keep a sandbox whose setup failed, for debugging (the reaper still deletes it) |
| `T3BOAT_ALLOWED_OWNERS` | `natedog23z`; comma-separated GitHub owners whose repos may be cloned (case-insensitive) |
| `T3BOAT_MAX_SIZE` | `small`; largest `size` (`small` < `medium` < `large`) a create may request |

## Safety guards

The allowlist, ref rules and size cap run before any VM is created, so a rejected request creates nothing.
The commit guard runs on the VM after the clone and checkout; when it fails the sandbox is always deleted.

- **Repo owner allowlist**: only GitHub repos (`https://github.com/<owner>/<repo>[.git]`,
  `git@github.com:<owner>/<repo>.git` or `ssh://git@github.com/...`) whose owner is in `T3BOAT_ALLOWED_OWNERS`
  can be cloned. Other hosts, local paths, unparseable URLs and URLs carrying credentials (`user:pass@`,
  `token@`, any ssh user other than `git`) are rejected. This also applies to the default (the current project's
  origin). Stored and displayed repos are `owner/repo`.
- **No redirects**: clone and every fetch in the setup step run with `-c http.followRedirects=false` (clone also
  stores it in the checkout's config). GitHub redirects transferred or renamed repos, so over https such a redirect
  fails the setup (a guard failure: the sandbox is deleted) instead of cloning a repo now owned by someone else.
  ssh can't be controlled client-side: an ssh URL follows GitHub renames/transfers. **https is recommended.**
- **Redaction**: one redactor (`src/redact.ts`) runs on every string that leaves the process or is saved:
  progress and log lines, errors, MCP tool and CLI output, `boat_sandbox_exec` output and every state record. It strips
  userinfo from any `scheme://user[:pass]@host` in the text (whatever characters the password has) and masks
  `user:secret@host` scp forms and GitHub token shapes (`ghp_`/`gho_`/`ghs_`/`ghu_`/`ghr_`, `github_pat_`,
  `x-access-token:`). Records written by an older version (a legacy `state.json` or a per-sandbox file) are
  cleaned on load and rewritten; the legacy file is removed after migration.
- **Cleanup**: when setup fails, the boat delete is the first thing that runs, before any state write, progress
  callback or unlink. Progress callbacks can't throw into create, state writes in cleanup are best effort, and a
  failing delete is appended to the original error instead of replacing it (the record is kept so the reaper
  retries).
- **Ref rules**: `ref` must be a 40-hex SHA or a name of `[A-Za-z0-9._/-]`, 1-200 chars, not starting with `-` or
  `/`, without `..`, `//` or `@{`, and not ending with `/`, `.` or `.lock` (`REF_RE` in `src/guards.ts`).
  Values are still shell-quoted on the VM, and the ref is resolved to a commit
  (`git rev-parse --verify --end-of-options <ref>^{commit}`, remote branch first, then tag/SHA, then a fetch)
  before checkout, so a file path can never be taken for a ref.
- **Size cap**: `size` maps to boat's sandbox `type`, which is always sent (`small` when `size` is omitted).
  Requests above `T3BOAT_MAX_SIZE` are rejected. There is no concurrency cap.
- **Commit guard** (after checkout, on the VM): an existing checkout dir is reused only if its `origin` equals
  the requested repo. After the checkout the sandbox reports its real `git rev-parse HEAD`, returned as `headSha` by
  `boat_sandbox_create` / `boat_sandbox_list` (and the CLI). Pass `expectedSha` (full 40-hex SHA,
  `--expected-sha` on the CLI) to pin the checkout: that commit is checked out (after `ref`, if given), and if HEAD
  differs (or cannot be read) the create fails and the sandbox is deleted. The whole clone/checkout/HEAD step is
  guarded this way, pinned or not: if it fails for any reason (unknown ref or SHA, failed fetch, transport error)
  the sandbox is deleted even with `T3BOAT_KEEP_FAILED=1`, which only keeps sandboxes for other setup failures. Without `expectedSha`, `ref` (branch, tag or SHA) is checked
  out and `headSha` tells you what it resolved to, so QA can record it and a merge can be pinned to it.

## CLI

`npx t3code-boat` with no arguments starts the MCP server on stdio (installed globally, the command is also available as `t3boat`). With arguments it is a CLI over the same operations:

```
npx t3code-boat create [--repo <url|none>] [--ref main] [--expected-sha <40-hex>] [--size small] [--idle 10] [--ttl 120] [--max-ttl 480] [--access full-access]
npx t3code-boat list | destroy <id> | exec <id> <cmd> | reap | doctor
```

The idle reaper runs inside the MCP server. Sandboxes made with the CLI while no server runs are only stopped by
boat's TTL; run `npx t3code-boat reap` (or start the server) to delete them and drop their links.

## Known limits

This is a proof of concept.

- The lifetime ceiling (`maxTtlMinutes`, default 480) is a hard limit, also for a task that is still running or
  waiting on input. TTL extension needs a running t3boat server (or `t3boat reap` runs).
- Idle sandboxes are deleted, not stopped: there is no resume or reuse, so a follow-up sent after cleanup is lost.
- "Ended with a question" is a heuristic: the last assistant message ends in `?`. An agent that closes with an
  optional offer ("Want me to also …?") keeps the sandbox up until the thread is settled, the sandbox is destroyed,
  or the ceiling.
- The idle check lists each project's threads, not their child threads.
- Project discovery reads T3's internal database (layout of T3 0.1.13, the version t3boat installs). A T3
  version that moves the registry makes every scan incomplete, so sandboxes are kept (and only the TTL and its
  ceiling stop them) until t3boat is updated: it fails safe, not open.
- Windows the reaper cannot close, each bounded and leaving the sandbox safe or merely deleted late:
  - A thread that starts (or changes) in a project after that project's last read in the final scan, and
    before boat processes the DELETE, is lost with the sandbox. Any external reaper has this window. T3 has
    no VM-wide thread listing, so the final listing reads all projects at the same time and last; the window
    is the time one `t3 thread list` takes, plus the time from the end of that exec to boat handling the
    DELETE (no other await in between).
  - A server that dies holding an idle claim blocks idle cleanup of that sandbox until the claim runs out
    (about 106 min); the TTL and its ceiling still apply, and other servers keep extending a busy one.
  - A server that dies holding a delete claim delays the retried delete by up to 5 min.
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

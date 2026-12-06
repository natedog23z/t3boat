// Shell scripts that turn a fresh boat sandbox into a T3 Code environment.
// Installs upstream T3 Code with its official installer (https://t3.codes/install.sh)
// under $HOME (boat runs as `user`; sudo is not assumed).

export const T3_PORT = 3773;
export const T3_HOME = "$HOME/.t3";
export const SCRIPT_DIR = "/home/user/.t3boat";

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const installScript = `#!/usr/bin/env bash
# t3boat: install the T3 Code server and provider CLIs. Idempotent.
# $1 = exact T3 Code version (match the local client), or empty for the latest stable.
set -euo pipefail
T3_VERSION="\${1:-}"
export PATH="$HOME/.local/bin:$HOME/.t3boat/node/bin:$PATH"
log() { echo "[t3boat] $*"; }

ver_ge() { [ "$(printf '%s\\n%s\\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }

# 1. T3 Code, via the official installer (checks the release's SHA256SUMS).
have="$(t3 --version 2>/dev/null | sed -n 's/^t3 v//p' || true)"
if [ -z "$have" ] || { [ -n "$T3_VERSION" ] && [ "$have" != "$T3_VERSION" ]; }; then
  log "installing t3 \${T3_VERSION:-stable}"
  curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION="$T3_VERSION" T3CODE_INSTALL_BIN_DIR="$HOME/.local/bin" sh
fi
t3 --version

# 2. Node (only for the provider CLIs) when missing or too old.
if ! command -v node >/dev/null || ! ver_ge "$(node -v | tr -d v)" "22.16.0"; then
  log "installing node 24"
  nv="v24.11.1"
  mkdir -p "$HOME/.t3boat/node"
  case "$(uname -m)" in aarch64|arm64) na=arm64 ;; *) na=x64 ;; esac
  curl -fsSL "https://nodejs.org/dist/$nv/node-$nv-linux-$na.tar.xz" | tar -xJ -C "$HOME/.t3boat/node" --strip-components=1
fi

npm_install() { npm install -g --prefix "$HOME/.local" --no-fund --no-audit "$@" >/dev/null; }

# 3. Provider CLIs T3 Code drives (boat images usually ship both; install only if missing).
command -v claude >/dev/null || { log "installing claude"; npm_install @anthropic-ai/claude-code; }
command -v codex >/dev/null || { log "installing codex"; npm_install @openai/codex || log "codex install failed (continuing)"; }

# 4. Server settings: peer links must be enabled on this side too.
mkdir -p "${T3_HOME}/userdata"
settings="${T3_HOME}/userdata/settings.json"
if [ -s "$settings" ] && command -v jq >/dev/null; then
  jq '.linkedEnvironmentsEnabled = true' "$settings" > "$settings.tmp" && mv "$settings.tmp" "$settings"
else
  echo '{"linkedEnvironmentsEnabled":true}' > "$settings"
fi

# 5. Supervisor: restarts t3 serve if it exits; credentials come from the boat env.
cat > "$HOME/.t3boat/serve.sh" <<'SERVE'
#!/usr/bin/env bash
# One supervisor per VM: a second start exits at once.
exec 9>"$HOME/.t3boat/serve.lock"
flock -n 9 || exit 0
export PATH="$HOME/.local/bin:$HOME/.t3boat/node/bin:$PATH"
[ -f "$HOME/.t3boat/env" ] && set -a && . "$HOME/.t3boat/env" && set +a
while true; do
  t3 serve --host 0.0.0.0 --port ${T3_PORT} --base-dir "$HOME/.t3" --no-browser >> "$HOME/.t3boat/serve.log" 2>&1
  echo "[t3boat] t3 serve exited with $?, restarting" >> "$HOME/.t3boat/serve.log"
  sleep 2
done
SERVE
chmod +x "$HOME/.t3boat/serve.sh"
log "install done"
`;

/** Run as a boat *detached* command: boat keeps it alive (sync commands reap their children). */
export const startServerCommand = `bash "$HOME/.t3boat/serve.sh"`;

export const healthCommand = `curl -fsS -m 5 http://127.0.0.1:${T3_PORT}/.well-known/t3/environment`;

/** Marker line `projectSetupCommand` prints with the resolved commit. */
export const HEAD_MARKER = "T3BOAT_HEAD=";
/** Marker line printed when an integrity check in the clone step fails (e.g. a reused dir with another origin). */
export const GUARD_MARKER = "T3BOAT_GUARD=";

const SHA40 = /^[0-9a-fA-F]{40}$/;

/** git config that makes https clone/fetch fail on a redirect (clone's `-c` also persists it in the repo). */
export const NO_REDIRECTS = "http.followRedirects=false";

/**
 * Clones the repo (with the same origin URL as locally, so T3 matches the project by repository identity),
 * checks out `ref` and/or `expectedSha`, prints `T3BOAT_HEAD=<sha>` with the real HEAD, and registers the project.
 *
 * - An existing checkout at `dir` is reused only if its `origin` URL equals `repo`; otherwise the step fails
 *   with `T3BOAT_GUARD=origin-mismatch`.
 * - `ref` is resolved to a commit with `rev-parse --verify --end-of-options <ref>^{commit}` (remote branch first,
 *   then any local ref/tag/sha, then a fetch), and only that resolved commit is checked out, so a ref can never
 *   be read as a pathspec.
 * Callers validate ref/sha first (see guards.ts); quoting here is defence in depth.
 */
export function projectSetupCommand(
  repo: string,
  ref: string | undefined,
  dir: string,
  expectedSha?: string,
): string {
  const git = `git -C ${sh(dir)}`;
  // Never follow HTTP redirects: GitHub redirects transferred/renamed repos, which would let an
  // allowlisted URL clone a repo now owned by someone else. A redirect fails the step instead.
  const fetch = `git -c ${NO_REDIRECTS} -C ${sh(dir)} fetch --quiet`;
  const verify = (rev: string) => `${git} rev-parse --verify --quiet --end-of-options ${sh(`${rev}^{commit}`)}`;
  const steps = [
    `export PATH="$HOME/.local/bin:$PATH"`,
    `{ if [ -e ${sh(dir)} ]; then` +
      ` [ -d ${sh(dir)}/.git ] && [ "$(${git} remote get-url origin 2>/dev/null)" = ${sh(repo)} ] ||` +
      ` { echo "${GUARD_MARKER}origin-mismatch"; echo "t3boat: checkout dir exists and its origin is not the requested repo" >&2; false; };` +
      ` else git -c ${NO_REDIRECTS} clone --quiet -c ${NO_REDIRECTS} -- ${sh(repo)} ${sh(dir)}; fi; }`,
  ];
  if (ref) {
    // A branch name gets a local branch at the remote tip; anything else is checked out detached.
    const branchy = !SHA40.test(ref) && ref !== "HEAD";
    steps.push(
      `{ t3b_branch=; if ${branchy ? `t3b_c=$(${verify(`refs/remotes/origin/${ref}`)}); then t3b_branch=1; elif ` : ""}` +
        `t3b_c=$(${verify(ref)}); then :;` +
        ` elif ${fetch} origin ${sh(ref)} && t3b_c=$(${verify("FETCH_HEAD")}); then :;` +
        ` else echo "t3boat: ref not found: "${sh(ref)} >&2; false; fi; }`,
      `{ if [ -n "$t3b_branch" ]; then ${git} checkout --quiet -B ${sh(ref)} "$t3b_c" &&` +
        ` { ${git} branch --quiet --set-upstream-to=${sh(`origin/${ref}`)} ${sh(ref)} 2>/dev/null || true; };` +
        ` else ${git} checkout --quiet --detach "$t3b_c"; fi; }`,
    );
  }
  if (expectedSha) {
    steps.push(
      `{ ${git} cat-file -e ${sh(`${expectedSha}^{commit}`)} 2>/dev/null || ${fetch} origin ${sh(expectedSha)}; }`,
      `${git} checkout --quiet --detach ${sh(expectedSha)}`,
    );
  }
  steps.push(
    `echo "${HEAD_MARKER}$(${git} rev-parse HEAD)"`,
    // Prints "Added project <id> (<title>) at <path>."; an already-added path is not an error.
    `{ t3 project add ${sh(dir)} --base-dir "$HOME/.t3" 2>&1 || true; }`,
  );
  return steps.join(" && ");
}

/** The commit `projectSetupCommand` reported, or undefined. */
export function parseHeadSha(stdout: string): string | undefined {
  return stdout.match(/^T3BOAT_HEAD=([0-9a-f]{40})\s*$/m)?.[1];
}

/** The integrity failure `projectSetupCommand` reported, or undefined. */
export function parseGuardFailure(stdout: string): string | undefined {
  return stdout.match(/^T3BOAT_GUARD=([a-z-]+)\s*$/m)?.[1];
}

export function pairingCommand(label: string): string {
  return `export PATH="$HOME/.local/bin:$PATH" && t3 auth pairing create --base-dir "$HOME/.t3" --json --ttl 10m --label ${sh(label)}`;
}

/** Row `threadListCommand` emits when listing a project failed: the scan is then incomplete. */
export const THREAD_LIST_ERROR = "t3boatListError";

/** Row `threadListCommand` emits last: how many directories were listed as T3 projects. */
export const PROJECTS_SCANNED = "t3boatProjectsScanned";

/** T3's project registry inside its data dir (`--base-dir "$HOME/.t3"`), as of T3 0.1.13. */
export const T3_REGISTRY_DB = "$HOME/.t3/userdata/statev2.sqlite";

/**
 * Prints the id of every live (not deleted) project in T3's registry, NUL-terminated, reading T3's own
 * database read-only with Node's built-in `node:sqlite` (the VM has Node >= 22.16, see `installScript`).
 * Exits non-zero if the database can't be opened or queried, or an id is not a plain non-empty string
 * (NULL, empty, numeric or odd ids are never skipped silently: the scan is then incomplete).
 */
export const REGISTRY_SCRIPT = [
  'const { DatabaseSync } = require("node:sqlite");',
  "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
  'const rows = db.prepare("SELECT project_id FROM projection_projects WHERE deleted_at IS NULL").all();',
  "let out = '';",
  "for (const r of rows) {",
  "  const id = r.project_id;",
  "  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) process.exit(3);",
  "  out += id + '\\0';",
  "}",
  "process.stdout.write(out);",
].join(" ");

/**
 * Thread statuses on the VM; busy ones keep the sandbox alive.
 * `t3 thread list` is per project (T3 has no VM-wide listing). Projects to list come from:
 * - T3's own project registry (`REGISTRY_SCRIPT`), listed by project id. This is the primary source: it
 *   covers every project T3 knows, wherever it lives and whether or not it is a Git checkout. If the
 *   registry can't be read, the output carries an error row (the scan is incomplete, so not idle).
 * - `knownDirs` (the checkout t3boat made), and every Git checkout under $HOME at any depth (`.git` as a
 *   directory or as a file, so worktrees count; dot-directories and node_modules are skipped), found with
 *   `find -print0` so paths with spaces or newlines stay whole.
 * All are listed at the same time (one background `t3 thread list` each, then `wait`), so the listing is
 * as close to one VM-wide snapshot as the CLI allows and no project's rows are older than the time one
 * listing takes.
 * - A directory that is not a T3 project is skipped (T3 says "No T3 Code project matches").
 * - Any other listing failure, a failing `find` and an unreadable registry add a
 *   `{"t3boatListError": true}` row.
 * - The last row is `{"t3boatProjectsScanned": n}`; without it the output is incomplete.
 * The command exits non-zero if a temp file can't be made or jq fails. Rows are merged (`MERGE_ROWS_JQ`):
 * a project reached both by id and by path is listed twice, so identical rows are deduplicated, but rows
 * for one threadId that differ in any field are all kept (the reader treats that as a conflict, i.e.
 * busy). Marker rows (no threadId) are kept as they are. Rows are full `t3 thread list` rows.
 */
/**
 * Merges the per-project listings: identical rows (same project listed twice) collapse to one; rows for
 * the same threadId that disagree in any field are ALL kept, never chosen by order. The reader
 * (`readListing`) treats a threadId seen twice as a conflict, which counts as busy.
 */
export const MERGE_ROWS_JQ =
  "add | (map(select(.threadId != null)) | group_by(.threadId) | map(unique) | add // []) + map(select(.threadId == null))";

export function threadListCommand(knownDirs: string[] = []): string {
  const known = knownDirs.filter((d) => d && !d.includes("\0")).map(sh).join(" ");
  return [
    `export PATH="$HOME/.local/bin:$HOME/.t3boat/node/bin:$PATH";`,
    `t3b_tmp=$(mktemp -d) || exit 1;`,
    `t3b_regfail=; node --no-warnings -e ${sh(REGISTRY_SCRIPT)} "${T3_REGISTRY_DB}" >"$t3b_tmp/registry" 2>/dev/null || t3b_regfail=1;`,
    `t3b_findfail=; find "$HOME" \\( -name node_modules -o \\( -name '.?*' ! -name .git \\) \\) -prune -o -name .git \\( -type d -o -type f \\) -prune -print0 >"$t3b_tmp/found" 2>/dev/null || t3b_findfail=1;`,
    `{ cat "$t3b_tmp/registry"; for d in ${known}; do printf '%s\\0' "$d"; done;`,
    `while IFS= read -r -d '' g; do printf '%s\\0' "\${g%/.git}"; done <"$t3b_tmp/found"; } | sort -zu >"$t3b_tmp/dirs" || t3b_findfail=1;`,
    `t3b_i=0;`,
    `while IFS= read -r -d '' d; do t3b_i=$((t3b_i+1));`,
    `{ t3 thread list --json --project "$d" --base-dir "$HOME/.t3" </dev/null >"$t3b_tmp/$t3b_i.out" 2>"$t3b_tmp/$t3b_i.err"; echo $? >"$t3b_tmp/$t3b_i.rc"; } &`,
    `done <"$t3b_tmp/dirs"; wait;`,
    `t3b_n=0;`,
    `{ if [ -n "$t3b_findfail" ] || [ -n "$t3b_regfail" ]; then echo '[{"${THREAD_LIST_ERROR}":true}]'; fi;`,
    `t3b_j=1; while [ "$t3b_j" -le "$t3b_i" ]; do`,
    `if [ "$(cat "$t3b_tmp/$t3b_j.rc" 2>/dev/null)" = 0 ]; then cat "$t3b_tmp/$t3b_j.out"; echo; t3b_n=$((t3b_n+1));`,
    `elif grep -q "No T3 Code project matches" "$t3b_tmp/$t3b_j.err" 2>/dev/null; then :;`,
    `else echo '[{"${THREAD_LIST_ERROR}":true}]'; fi; t3b_j=$((t3b_j+1)); done;`,
    `echo "[{\\"${PROJECTS_SCANNED}\\":$t3b_n}]"; }`,
    `| jq -s ${sh(MERGE_ROWS_JQ)};`,
    `t3b_rc=$?; rm -rf "$t3b_tmp"; exit $t3b_rc`,
  ].join(" ");
}

/**
 * Run statuses that keep a sandbox alive. These are T3 Code's run statuses (`OrchestrationV2RunStatus`,
 * T3 0.1.13). T3 reports "waiting" while a run has a pending user-input request (a structured question)
 * or approval request, and while it holds for awaited background work such as subagents.
 */
export const BUSY_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/**
 * Status spellings other T3 versions or providers might use for "blocked on the user". Not seen in
 * T3 0.1.13 (which reports these as "waiting", already in BUSY_STATUSES); matched defensively after
 * normalising `_` to `-`.
 */
const AWAITING_INPUT_STATUSES = new Set([
  "awaiting-input",
  "awaiting-user-input",
  "awaiting-approval",
  "needs-input",
  "needs-approval",
  "input-required",
  "requires-input",
  "requires-action",
  "pending-approval",
  "pending-input",
  "blocked",
]);

/** Boolean-ish fields a thread row might carry for a pending question/approval (defensive). */
const AWAITING_INPUT_FLAGS = [
  "hasPendingQuestion",
  "pendingQuestion",
  "pendingApproval",
  "pendingUserInput",
  "awaitingInput",
  "awaitingUserInput",
  "awaitingApproval",
  "needsInput",
  "needsUserInput",
  "needsApproval",
  "inputRequired",
  "endedWithQuestion",
] as const;

/** Count fields that, when > 0, mean the thread waits on the user. `pendingRequestCount` is real (`t3 thread show`). */
const AWAITING_INPUT_COUNTS = ["pendingRequestCount", "pendingQuestionCount", "pendingApprovalCount", "pendingUserInputCount"] as const;

const normStatus = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/_/g, "-");

/** True when a thread row (from `t3 thread list/show --json`) is running work. */
export function isBusyThread(row: { status?: unknown }): boolean {
  return BUSY_STATUSES.has(normStatus(row.status));
}

/**
 * True when a thread waits on the user: a pending question, user-input or approval request.
 * Such a thread is not idle. Unknown fields are ignored, so this is safe on any T3 version.
 */
export function isAwaitingInput(row: Record<string, unknown>): boolean {
  if (row.settled === true) return false;
  if (AWAITING_INPUT_STATUSES.has(normStatus(row.status))) return true;
  for (const k of AWAITING_INPUT_FLAGS) if (row[k] === true) return true;
  for (const k of AWAITING_INPUT_COUNTS) if (typeof row[k] === "number" && (row[k] as number) > 0) return true;
  if (row.blockedOnThreadWait === true) return true;
  return false;
}

/**
 * A completed, unsettled thread whose turn may have ended with a plain-text question.
 * T3 lists such a thread as "completed"; `threadAttentionCommand` checks its last message.
 */
export function mayEndWithQuestion(row: Record<string, unknown>): boolean {
  return normStatus(row.status) === "completed" && row.settled !== true;
}

/**
 * Most completed threads checked for a trailing question in one tick. With more candidates the scan is
 * incomplete, so the sandbox is treated as busy (never deleted) rather than idle.
 */
export const MAX_ATTENTION_CHECKS = 100;

/** Marker field in an attention row whose `t3 thread show` failed. */
export const ATTENTION_ERROR = "t3boatError";

const THREAD_ID_RE = /^[A-Za-z0-9:%._-]{1,300}$/;

/**
 * For each thread: whether its last message is an assistant message ending in a question mark, and its
 * pending request count. The question test runs in jq on the VM, so message text never leaves it.
 * Also re-reads the thread's current status, run ids and updatedAt, so the caller can tell whether the
 * thread changed since the list snapshot.
 * Prints one JSON object per line: {threadId, status, settled, latestRunId, activeRunId, updatedAt,
 * pendingRequestCount, endedWithQuestion}, or
 * {threadId, t3boatError: true} when that thread could not be read. Ids that fail validation get no line
 * (the caller treats a missing line as an incomplete scan).
 */
export const ATTENTION_JQ =
  '(.messages // [] | last) as $m | {threadId: .thread.threadId, status: .thread.status, settled: .thread.settled,' +
  ' latestRunId: .thread.latestRunId, activeRunId: .thread.activeRunId, updatedAt: .thread.updatedAt,' +
  ' pendingRequestCount: (.thread.pendingRequestCount // 0),' +
  ' endedWithQuestion: (($m.role // "") == "assistant" and (($m.text // "") | test("[?？][\\\\s*_`\\"\')\\\\]]*$")))}';

export function threadAttentionCommand(threadIds: string[]): string {
  const ids = threadIds.filter((id) => THREAD_ID_RE.test(id));
  return [
    `export PATH="$HOME/.local/bin:$PATH";`,
    `for t in ${ids.map(sh).join(" ")}; do`,
    `if t3b_o=$(t3 thread show "$t" --json --messages 1 --base-dir "$HOME/.t3" 2>/dev/null)`,
    `&& t3b_r=$(printf '%s' "$t3b_o" | jq -c ${sh(ATTENTION_JQ)} 2>/dev/null) && [ -n "$t3b_r" ];`,
    `then printf '%s\\n' "$t3b_r"; else printf '{"threadId":"%s","${ATTENTION_ERROR}":true}\\n' "$t"; fi; done; true`,
  ].join(" ");
}

/** Line prefixes of `finalScanCommand` output. */
export const FINAL_SCAN = { first: "T3BOAT_L1 ", attention: "T3BOAT_A ", second: "T3BOAT_L2 " } as const;

/** Thread ids the final scan checks for a trailing question (as `mayEndWithQuestion`: completed, unsettled). */
const FINAL_SCAN_CANDIDATES_JQ =
  '.[] | select(.threadId != null and ((.status // "") | tostring | ascii_downcase | gsub("^\\\\s+|\\\\s+$"; "") | gsub("_"; "-")) == "completed" and .settled != true) | .threadId';

/** Upper bound (seconds) for the final scan's single exec; boat's maximum command timeout. */
export const FINAL_SCAN_TIMEOUT_SECONDS = 600;

/**
 * The last check before an idle delete, as ONE command so it brackets itself: list threads (as
 * `threadListCommand`), run the question check on every completed unsettled thread of that listing, then
 * list again. Prints `T3BOAT_L1 <list json>`, one `T3BOAT_A <row>` per checked thread (as
 * `threadAttentionCommand`), and `T3BOAT_L2 <list json>`. The caller deletes only if the first listing
 * proves idleness and the second listing is identical. Exits non-zero if a listing fails outright.
 */
export function finalScanCommand(knownDirs: string[] = []): string {
  const list = threadListCommand(knownDirs);
  return [
    `export PATH="$HOME/.local/bin:$PATH";`,
    `t3b_l1=$(${list}) && t3b_c1=$(printf '%s' "$t3b_l1" | jq -c .) || exit 1;`,
    `printf '${FINAL_SCAN.first}%s\\n' "$t3b_c1";`,
    `t3b_ids=$(printf '%s' "$t3b_c1" | jq -r ${sh(FINAL_SCAN_CANDIDATES_JQ)}`,
    `| head -n ${MAX_ATTENTION_CHECKS + 1}) || exit 1;`,
    `for t in $t3b_ids; do case "$t" in *[!A-Za-z0-9:%._-]*) continue ;; esac;`,
    `if t3b_o=$(t3 thread show "$t" --json --messages 1 --base-dir "$HOME/.t3" 2>/dev/null)`,
    `&& t3b_r=$(printf '%s' "$t3b_o" | jq -c ${sh(ATTENTION_JQ)} 2>/dev/null) && [ -n "$t3b_r" ];`,
    `then printf '${FINAL_SCAN.attention}%s\\n' "$t3b_r"; else printf '${FINAL_SCAN.attention}{"threadId":"%s","${ATTENTION_ERROR}":true}\\n' "$t"; fi; done;`,
    `t3b_l2=$(${list}) && t3b_c2=$(printf '%s' "$t3b_l2" | jq -c .) || exit 1;`,
    `printf '${FINAL_SCAN.second}%s\\n' "$t3b_c2"`,
  ].join(" ");
}

export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${sh(v)}`)
    .join("\n") + "\n";
}

export function shellQuote(s: string): string {
  return sh(s);
}

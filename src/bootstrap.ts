import { REPO_NOT_ON_BOAT_ENV, githubOriginForms } from "./guards.ts";

export { REPO_NOT_ON_BOAT_ENV };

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

/** Marker line with the failed git step and a coarse cause: `T3BOAT_GITFAIL=<step>:<cause>`. */
export const GITFAIL_MARKER = "T3BOAT_GITFAIL=";

export type GitFailureStep = "clone" | "fetch" | "refresh";
export type GitFailureCause = "auth" | "network" | "redirect" | "missing" | "other";
export interface GitFailure {
  step: GitFailureStep;
  cause: GitFailureCause;
}

/**
 * Shell helpers: `t3b_origin_ok <dir>` is true when `<dir>` is a git checkout whose effective origin fetch URL,
 * every fetch URL (`--all`) and every push URL (`--push --all`) each equal one accepted spelling of `repo`.
 * For an https GitHub repo the accepted spellings are precomputed here (`githubOriginForms`: lower case,
 * with/without `.git`, with/without a trailing slash) and git's output is lower-cased before an exact `case`
 * match against single-quoted literals; anything else (a credential, port, query, extra path, ssh URL, a
 * second URL) matches nothing. Any other repo (an allowed ssh URL, a local path in tests) matches exactly.
 * git's output is captured byte for byte: a `.` sentinel follows it, so command substitution cannot drop
 * trailing newlines, and each accepted value is `<spelling>\n.` (exactly one URL line, nothing after it). A URL
 * value ending in a newline or an extra blank URL therefore matches nothing, and the raw `remote.origin.url` /
 * `remote.origin.pushurl` config may hold no empty value (which some git versions hide from `get-url`).
 */
function originCheckFunctions(repo: string): string {
  const forms = githubOriginForms(repo);
  const fold = forms ? ` | LC_ALL=C tr '[:upper:]' '[:lower:]'` : "";
  return (
    `t3b_nl=$(printf '\\nx') && t3b_nl=\${t3b_nl%x} &&` +
    ` t3b_isorigin() { case "$1" in ${(forms ?? [repo]).map((f) => `${sh(f)}"$t3b_nl."`).join("|")}) return 0;; esac; return 1; } &&` +
    ` t3b_url() { { git -C "$1" remote get-url $2 origin 2>/dev/null && printf .; }${fold}; } &&` +
    ` t3b_origin_ok() { [ -d "$1/.git" ] && t3b_isorigin "$(t3b_url "$1")" && t3b_isorigin "$(t3b_url "$1" --all)" &&` +
    ` t3b_isorigin "$(t3b_url "$1" '--push --all')" && t3b_noblank "$1" remote.origin.url && t3b_noblank "$1" remote.origin.pushurl; } &&` +
    // The raw config, too: some git versions skip an empty url/pushurl value in get-url, so an empty (or
    // multi-line) configured value fails here instead of passing as the fetch URL.
    ` t3b_noblank() { ! git -C "$1" config --get-all "$2" 2>/dev/null | grep -q '^$'; }`
  );
}

/**
 * Shell helper `t3b_gitfail <step> <git stderr>`: a credential-free clone/fetch failed after local resolution
 * did not find the code. Prints the `repo-not-on-boat-env` guard and `T3BOAT_GITFAIL=<step>:<cause>` markers
 * (cause: auth, network, redirect, missing = the remote has no such ref/commit, other) and git's last lines on
 * stderr. Always returns 0.
 */
const GITFAIL_FUNCTION =
  `t3b_gitfail() { case "$2" in` +
  ` *"couldn't find remote ref"*|*"not our ref"*|*"unadvertised object"*|*"no such remote ref"*) t3b_cause=missing;` +
  ` echo "t3boat: ref or commit not found (not local, and the remote has no such ref or commit)" >&2;;` +
  ` *"could not read Username"*|*"could not read Password"*|*"Authentication failed"*|*"terminal prompts disabled"*|*"not found"*|*"returned error: 401"*|*"returned error: 403"*|*"returned error: 404"*|*"Permission denied"*) t3b_cause=auth;;` +
  ` *"returned error: 30"[0-9]*|*"redirect"*) t3b_cause=redirect;;` +
  ` *"Could not resolve"*|*"Failed to connect"*|*"timed out"*|*"Connection refused"*|*"Connection reset"*|*"Network is unreachable"*|*"proxy"*|*"SSL"*|*"TLS"*) t3b_cause=network;;` +
  ` *) t3b_cause=other;; esac;` +
  ` echo "${GUARD_MARKER}${REPO_NOT_ON_BOAT_ENV}"; echo "${GITFAIL_MARKER}$1:$t3b_cause";` +
  ` [ -z "$2" ] || printf '%s\\n' "$2" | tail -n 5 | sed 's/^/t3boat: git said: /' >&2; return 0; }`;

/**
 * git `-c` options for every clone/fetch t3boat runs itself, after `http.followRedirects=false`: no credential
 * helper (an empty value resets the list, including a helper in Boat's repo-local config), no askpass program
 * and no extra HTTP headers (e.g. a repo-local `Authorization` extraheader), so t3boat's fallback never sends
 * credentials, whatever the sandbox has configured.
 */
export const NO_CREDENTIALS = "-c credential.helper= -c core.askPass= -c http.extraHeader=";

/**
 * Clones the repo (with the same origin URL as locally, so T3 matches the project by repository identity),
 * checks out `ref` and/or `expectedSha`, prints `T3BOAT_HEAD=<sha>` with the real HEAD, and registers the project.
 *
 * - Runs git with system, global and env git config disabled (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
 *   with an empty `HOME`/`XDG_CONFIG_HOME` fallback for git < 2.32) so ambient `url.*.insteadOf`, `pushInsteadOf`,
 *   `includeIf` or `init.templateDir` cannot rewrite or hijack clone/fetch. Credential prompts are off
 *   (`GIT_TERMINAL_PROMPT=0`): t3boat's git never authenticates, so only public repos clone or fetch here.
 * - Fetches into an existing checkout (Boat's pre-clone) run from a pristine scratch git dir with the checkout's
 *   object store, so the checkout's repo-local config (URL-scoped http settings, credential helpers, remotes)
 *   never applies to t3boat's network access.
 * - Both reused checkouts (Boat's pre-clone of an environment repo) and fresh clones verify that the checkout's
 *   effective `origin` fetch and push URLs name `repo` (`originCheckFunctions`: `.git` suffix, trailing slash and
 *   letter case aside); any mismatch fails closed with `T3BOAT_GUARD=origin-mismatch`.
 * - When the dir is missing, or lacks the ref/commit, or a restored checkout can't be refreshed, and the
 *   credential-free clone/fetch fails, it fails with `T3BOAT_GUARD=repo-not-on-boat-env` plus a
 *   `T3BOAT_GITFAIL=<step>:<cause>` line (see `t3b_gitfail`).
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
  opts: { refresh?: boolean } = {},
): string {
  const git = `git -C ${sh(dir)}`;
  // For https, network git also runs with HOME pointing nowhere, so curl reads no ~/.netrc. (Git config is
  // isolated separately; an allowed ssh repo keeps HOME for its known_hosts and keys.)
  const netHome = /^https?:\/\//i.test(repo.trim()) ? `HOME=/nonexistent/t3boat ` : "";
  // Every fetch into an existing checkout runs in a pristine scratch git dir (`t3b_scratch`): GIT_DIR is the
  // scratch dir, so none of the checkout's repo-local config applies (URL-scoped http.<url>.extraHeader or
  // followRedirects, credential helpers, remote.origin.*, includes), while GIT_OBJECT_DIRECTORY writes the
  // fetched objects straight into the checkout. The repo URL is passed explicitly, never the remote name.
  const objects = sh(`${dir}/.git/objects`);
  const netEnv = `${netHome}GIT_DIR="$t3b_net" GIT_OBJECT_DIRECTORY=${objects}`;
  const scratchGit = `GIT_DIR="$t3b_net" GIT_OBJECT_DIRECTORY=${objects} git`;
  // Never follow HTTP redirects: GitHub redirects transferred/renamed repos, which would let an
  // allowlisted URL clone a repo now owned by someone else. A redirect fails the step instead.
  const fetch = `${netEnv} git -c ${NO_REDIRECTS} ${NO_CREDENTIALS} fetch --quiet`;
  // Prepares the scratch dir once: an empty bare repo holding copies of the checkout's branches and
  // remote-tracking branches (so the fetch negotiates with what the checkout already has; symrefs skipped)
  // and its shallow file. Tags are not seeded: the refresh only adds missing tags and never moves one.
  const scratchFunction =
    `t3b_scratch() { [ -z "$t3b_net" ] || return 0; t3b_net=$(mktemp -d) &&` +
    ` git init --quiet --bare "$t3b_net" >/dev/null &&` +
    ` { [ ! -f ${sh(`${dir}/.git/shallow`)} ] || cp ${sh(`${dir}/.git/shallow`)} "$t3b_net/shallow"; } &&` +
    ` ${git} for-each-ref --format='%(refname) %(objectname) %(symref)' refs/remotes/origin refs/heads |` +
    ` awk '$3 == "" { print "create " $1 " " $2 }' | ${scratchGit} update-ref --stdin; }`;
  // Copies the refresh into the checkout in ONE atomic `update-ref --no-deref --stdin` transaction (all or
  // nothing; symbolic refs are never followed): remote-tracking branches are updated (reflogs kept) and those
  // gone upstream deleted; tags are only created when missing, never moved or deleted; symbolic refs
  // (origin/HEAD, any alias) are left alone. On any failure the checkout's refs are untouched.
  const syncRefs =
    `{ ${git} for-each-ref --format='%(refname) %(symref)' refs/remotes/origin refs/tags >"$t3b_net/t3b-old" &&` +
    ` ${scratchGit} for-each-ref --format='%(refname) %(objectname)' refs/remotes/origin refs/tags >"$t3b_net/t3b-new" &&` +
    ` awk 'FILENAME == ARGV[1] { have[$1] = 1; if ($2 != "") sym[$1] = 1; next }` +
    ` { seen[$1] = 1; if (sym[$1] || $1 == "refs/remotes/origin/HEAD") next;` +
    ` if (index($1, "refs/tags/") == 1) { if (!have[$1]) print "create " $1 " " $2; next } print "update " $1 " " $2 }` +
    ` END { for (r in have) if (index(r, "refs/remotes/origin/") == 1 && !sym[r] && !seen[r] && r != "refs/remotes/origin/HEAD") print "delete " r }'` +
    ` "$t3b_net/t3b-old" "$t3b_net/t3b-new" | ${git} update-ref --no-deref --stdin ||` +
    ` { echo "t3boat: could not update the checkout's refs after the refresh (left unchanged)" >&2; false; }; }`;
  const verify = (rev: string) => `${git} rev-parse --verify --quiet --end-of-options ${sh(`${rev}^{commit}`)}`;
  // Switch off system, global and env git config so user/system url.*.insteadOf, pushInsteadOf,
  // conditional includeIf or init.templateDir cannot load during clone or fetch. For git < 2.32
  // (before GIT_CONFIG_GLOBAL existed), point HOME and XDG_CONFIG_HOME at an empty temp dir until
  // `t3 project add` runs. Never prompt for credentials.
  const noGitConfig =
    `{ unset GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_TEMPLATE_DIR GIT_ASKPASS SSH_ASKPASS;` +
    ` export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0;` +
    ` t3b_home="$HOME"; t3b_empty=; t3b_net=; trap 'rm -rf "$t3b_empty" "$t3b_net"' EXIT;` +
    ` t3b_gv=$(git --version 2>/dev/null | sed -n 's/^git version \\([0-9]*\\.[0-9]*\\).*/\\1/p');` +
    ` t3b_gma=\${t3b_gv%%.*}; t3b_gmi=\${t3b_gv#*.}; t3b_gmi=\${t3b_gmi%%.*};` +
    ` if ! { [ "\${t3b_gma:-0}" -gt 2 ] || { [ "\${t3b_gma:-0}" -eq 2 ] && [ "\${t3b_gmi:-0}" -ge 32 ]; }; }; then` +
    ` t3b_empty=$(mktemp -d) || exit 1;` +
    ` export HOME="$t3b_empty" XDG_CONFIG_HOME="$t3b_empty"; fi; }`;
  const postCloneCheck =
    `{ t3b_origin_ok ${sh(dir)} ||` +
    ` { echo "${GUARD_MARKER}origin-mismatch"; echo "t3boat: cloned checkout origin does not match the requested repo" >&2; false; }; }`;
  // A checkout restored from a snapshot is as old as the bake: fetch every branch and tag first, so a
  // branch ref resolves to today's remote tip (not the baked one) and a newer pinned commit is present.
  const refreshStep = opts.refresh
    ? ` && { t3b_scratch && t3b_e=$(${fetch} --prune --tags ${sh(repo)} '+refs/heads/*:refs/remotes/origin/*' 2>&1) ||` +
      ` { t3b_gitfail refresh "$t3b_e"; false; }; } && ${syncRefs}`
    : "";
  const steps = [
    `export PATH="$HOME/.local/bin:$PATH"`,
    noGitConfig,
    originCheckFunctions(repo),
    GITFAIL_FUNCTION,
    scratchFunction,
    `{ if [ -e ${sh(dir)} ]; then` +
      ` { t3b_origin_ok ${sh(dir)} ||` +
      ` { echo "${GUARD_MARKER}origin-mismatch"; echo "t3boat: checkout dir exists and its origin is not the requested repo" >&2; false; }; }` +
      `${refreshStep};` +
      ` elif t3b_e=$(${netHome}git -c ${NO_REDIRECTS} ${NO_CREDENTIALS} clone --quiet -c ${NO_REDIRECTS} -- ${sh(repo)} ${sh(dir)} 2>&1); then` +
      ` { [ -z "$t3b_e" ] || printf '%s\\n' "$t3b_e" >&2; } && ${postCloneCheck};` +
      ` else t3b_gitfail clone "$t3b_e"; false; fi; }`,
  ];
  if (ref) {
    // A branch name gets a local branch at the remote tip; anything else is checked out detached.
    const branchy = !SHA40.test(ref) && ref !== "HEAD";
    steps.push(
      `{ t3b_branch=; t3b_e=; if ${branchy ? `t3b_c=$(${verify(`refs/remotes/origin/${ref}`)}); then t3b_branch=1; elif ` : ""}` +
        `t3b_c=$(${verify(ref)}); then :;` +
        ` elif t3b_scratch && t3b_e=$(${fetch} ${sh(repo)} ${sh(ref)} 2>&1); then` +
        ` t3b_c=$(${scratchGit} rev-parse --verify --quiet --end-of-options 'FETCH_HEAD^{commit}') || { echo "t3boat: ref not found: "${sh(ref)} >&2; false; };` +
        ` else t3b_gitfail fetch "$t3b_e"; false; fi; }`,
      `{ if [ -n "$t3b_branch" ]; then ${git} checkout --quiet -B ${sh(ref)} "$t3b_c" &&` +
        ` { ${git} branch --quiet --set-upstream-to=${sh(`origin/${ref}`)} ${sh(ref)} 2>/dev/null || true; };` +
        ` else ${git} checkout --quiet --detach "$t3b_c"; fi; }`,
    );
  }
  if (opts.refresh && !ref && !expectedSha) {
    // A restored checkout sits on the baked commit: with no ref or sha, move it to the remote default
    // branch's current tip (where a fresh clone would be), as a local branch tracking it.
    // The default branch comes from `ls-remote --symref` in the scratch dir (same isolation as the fetch).
    const def =
      `t3b_scratch && t3b_def=$(${netEnv} git -c ${NO_REDIRECTS} ${NO_CREDENTIALS} ls-remote --symref ${sh(repo)} HEAD 2>/dev/null |` +
      ` while read -r t3b_a t3b_b t3b_r; do if [ "$t3b_a" = "ref:" ] && [ "$t3b_r" = HEAD ]; then` +
      ` case "$t3b_b" in (refs/heads/?*) printf '%s' "\${t3b_b#refs/heads/}";; esac; fi; done)`;
    steps.push(
      // Any valid branch name (even one starting with refs/, e.g. refs/heads/refs/release) is accepted.
      `{ ${def} && case "$t3b_def" in ""|-*) false;; esac && git check-ref-format "refs/heads/$t3b_def" &&` +
        ` ${git} symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$t3b_def" &&` +
        ` t3b_c=$(${verify("refs/remotes/origin/HEAD")}) &&` +
        ` ${git} checkout --quiet -B "$t3b_def" "$t3b_c" &&` +
        ` { ${git} branch --quiet --set-upstream-to="origin/$t3b_def" "$t3b_def" 2>/dev/null || true; } ||` +
        ` { echo "t3boat: could not resolve the remote default branch" >&2; false; }; }`,
    );
  }
  if (expectedSha) {
    steps.push(
      `{ ${git} cat-file -e ${sh(`${expectedSha}^{commit}`)} 2>/dev/null ||` +
        ` { t3b_e=; if t3b_scratch && t3b_e=$(${fetch} ${sh(repo)} ${sh(expectedSha)} 2>&1); then :;` +
        ` else t3b_gitfail fetch "$t3b_e"; false; fi; }; }`,
      `${git} checkout --quiet --detach ${sh(expectedSha)}`,
    );
  }
  steps.push(
    `{ HOME="$t3b_home"; echo "${HEAD_MARKER}$(${git} rev-parse HEAD)"; }`,
    // Prints "Added project <id> (<title>) at <path>."; an already-added path is not an error.
    `{ t3 project add ${sh(dir)} --base-dir "$HOME/.t3" 2>&1 || true; }`,
  );
  return steps.join(" && ");
}

/** Marker line `toolCheckCommand` prints when every required tool is present. */
export const TOOLS_MARKER = "T3BOAT_TOOLS=ok";

/**
 * Checks a bake sandbox before its snapshot is saved: t3 (at exactly `t3Version`, when given), claude and
 * codex must all be installed and answer `--version`. install.sh tolerates a failed codex install (a cold
 * boot can still run Claude); a golden snapshot may not. Exits non-zero naming the missing tool.
 */
export function toolCheckCommand(t3Version: string): string {
  return [
    `export PATH="$HOME/.local/bin:$HOME/.t3boat/node/bin:$PATH";`,
    `t3b_v=$(t3 --version 2>/dev/null | sed -n 's/^t3 v//p');`,
    `[ -n "$t3b_v" ] || { echo "t3boat: t3 is not installed" >&2; exit 1; };`,
    ...(t3Version ? [`[ "$t3b_v" = ${sh(t3Version)} ] || { echo "t3boat: t3 is $t3b_v, expected "${sh(t3Version)} >&2; exit 1; };`] : []),
    `for t3b_t in claude codex; do command -v "$t3b_t" >/dev/null && "$t3b_t" --version >/dev/null 2>&1 ||`,
    `{ echo "t3boat: $t3b_t is not installed or does not run" >&2; exit 1; }; done;`,
    `echo "${TOOLS_MARKER}"`,
  ].join(" ");
}

/** Marker line `lockfileCommand` prints: `T3BOAT_LOCK=<file>:<sha256>` or `T3BOAT_LOCK=none`. */
export const LOCK_MARKER = "T3BOAT_LOCK=";

/** Lockfiles t3boat knows, in the order they are looked for, with the command that installs from each. */
export const LOCKFILES: Record<string, string> = {
  "pnpm-lock.yaml": `{ command -v pnpm >/dev/null || corepack enable --install-directory "$HOME/.local/bin" pnpm; } && pnpm install --frozen-lockfile`,
  "yarn.lock": `{ command -v yarn >/dev/null || corepack enable --install-directory "$HOME/.local/bin" yarn; } && { yarn install --immutable || yarn install --frozen-lockfile; }`,
  "bun.lock": "bun install --frozen-lockfile",
  "bun.lockb": "bun install --frozen-lockfile",
  "package-lock.json": "npm ci --no-fund --no-audit",
};

/** Prints the lockfile in `dir` and its sha256 (`LOCK_MARKER` line). Exits non-zero only if hashing fails. */
export function lockfileCommand(dir: string): string {
  const files = Object.keys(LOCKFILES).map(sh).join(" ");
  return (
    `cd ${sh(dir)} && for f in ${files}; do if [ -f "$f" ]; then` +
    ` h=$(sha256sum -- "$f" | cut -d' ' -f1) && [ -n "$h" ] && echo "${LOCK_MARKER}$f:$h" && exit 0; exit 1; fi; done;` +
    ` echo "${LOCK_MARKER}none"`
  );
}

/** The lockfile `lockfileCommand` reported: undefined when unparseable, null when the repo has none. */
export function parseLockfile(stdout: string): { lockfile: string; hash: string } | null | undefined {
  if (/^T3BOAT_LOCK=none\s*$/m.test(stdout)) return null;
  const m = stdout.match(/^T3BOAT_LOCK=([A-Za-z0-9._-]+):([0-9a-f]{64})\s*$/m);
  if (!m || !(m[1]! in LOCKFILES)) return undefined;
  return { lockfile: m[1]!, hash: m[2]! };
}

/** Installs the repo's dependencies from `lockfile` (one of LOCKFILES), with the VM's node on PATH. */
export function depsInstallCommand(dir: string, lockfile: string): string {
  const install = LOCKFILES[lockfile];
  if (!install) throw new Error(`unknown lockfile ${JSON.stringify(lockfile)}`);
  return `export PATH="$HOME/.local/bin:$HOME/.t3boat/node/bin:$PATH" && cd ${sh(dir)} && ${install} 2>&1 | tail -40; exit \${PIPESTATUS[0]}`;
}

/**
 * Run on a bake sandbox right before its snapshot is saved: stops any T3 server and removes per-machine
 * state, so sandboxes started from the snapshot never share a T3 identity, pairing state, project registry,
 * logs or env file. Keeps the installed binaries, provider CLIs, settings.json, serve.sh and the checkout.
 */
export const bakeScrubCommand = [
  // Bracketed patterns, so pkill never matches the shell running this very command line.
  `pkill -f '[.]t3boat/serve[.]sh' 2>/dev/null || true;`,
  `pkill -f '[t]3 serve' 2>/dev/null || true;`,
  `find "$HOME/.t3/userdata" -mindepth 1 -maxdepth 1 ! -name settings.json -exec rm -rf {} + 2>/dev/null || true;`,
  `rm -rf "$HOME/.t3boat/env" "$HOME/.t3boat/serve.log" "$HOME/.t3boat/serve.lock" "$HOME/.bash_history" 2>/dev/null || true;`,
  `echo "[t3boat] scrubbed"`,
].join(" ");

/** The commit `projectSetupCommand` reported, or undefined. */
export function parseHeadSha(stdout: string): string | undefined {
  return stdout.match(/^T3BOAT_HEAD=([0-9a-f]{40})\s*$/m)?.[1];
}

/** The integrity failure `projectSetupCommand` reported, or undefined. */
export function parseGuardFailure(stdout: string): string | undefined {
  return stdout.match(/^T3BOAT_GUARD=([a-z-]+)\s*$/m)?.[1];
}

/** The failed git step and cause `projectSetupCommand` reported with `repo-not-on-boat-env`, or undefined. */
export function parseGitFailure(stdout: string): GitFailure | undefined {
  const m = stdout.match(/^T3BOAT_GITFAIL=(clone|fetch|refresh):(auth|network|redirect|missing|other)\s*$/m);
  return m ? { step: m[1] as GitFailureStep, cause: m[2] as GitFailureCause } : undefined;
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
 * incomplete (UNKNOWN), so the sandbox is kept up (renewed up to the UNKNOWN ceiling) rather than idle.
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

export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${sh(v)}`)
    .join("\n") + "\n";
}

export function shellQuote(s: string): string {
  return sh(s);
}

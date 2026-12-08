import { CREDENTIAL_NAMES, isCredentialName, looksLikeSecret, redact } from "./redact.ts";

// Input guards for sandbox creation. Everything here runs before a VM is created,
// so a rejected request costs nothing and leaks nothing.

/** A full 40-hex commit id (either case; callers normalise to lower case). */
export const SHA_RE = /^[0-9a-fA-F]{40}$/;

/**
 * Branch, tag or commit names we pass to git: chars [A-Za-z0-9._/-], 1-200 long,
 * not starting with "-" or "/", no "..", "//" or "@{", not ending with "/", "." or ".lock".
 * A 40-hex SHA matches too. Stricter than git's own rules on purpose.
 */
export const REF_RE = /^(?![-/])(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*[/.]$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;

export const isValidRef = (ref: string): boolean => REF_RE.test(ref);
export const isValidSha = (sha: string): boolean => SHA_RE.test(sha);

/** `T3BOAT_ALLOWED_OWNERS` (comma-separated, case-insensitive). Empty when unset (no silent owner default). */
export function allowedOwners(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.T3BOAT_ALLOWED_OWNERS?.trim();
  if (!raw) return [];
  const list = raw
    .split(",")
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(list)];
}

const OWNER = "([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))";
const NAME = "([A-Za-z0-9._-]+?)";
const HTTPS_GITHUB_URL_RE = new RegExp(`^https://github\\.com/${OWNER}/${NAME}(?:\\.git)?/?$`, "i");
const SSH_GITHUB_URL_RES = [
  // git@github.com:owner/repo(.git)
  new RegExp(`^git@github\\.com:${OWNER}/${NAME}(?:\\.git)?$`, "i"),
  // ssh://git@github.com/owner/repo(.git)
  new RegExp(`^ssh://git@github\\.com(?::22)?/${OWNER}/${NAME}(?:\\.git)?/?$`, "i"),
];

/**
 * Whether ssh GitHub URLs are allowed (`T3BOAT_ALLOW_SSH_REPOS=1`). Off by default because GitHub follows
 * repository renames and ownership transfers server-side over ssh, past the owner allowlist; https clones
 * and fetches run with `-c http.followRedirects=false` and fail on transfers.
 */
export function sshReposAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.T3BOAT_ALLOW_SSH_REPOS === "1";
}

function parseGitHubUrl(url: string): { owner: string; name: string; transport: "https" | "ssh" } | undefined {
  const trimmed = url.trim();
  const https = trimmed.match(HTTPS_GITHUB_URL_RE);
  if (https && https[2] !== "." && https[2] !== "..") {
    return { owner: https[1]!, name: https[2]!, transport: "https" };
  }
  for (const re of SSH_GITHUB_URL_RES) {
    const m = trimmed.match(re);
    if (m && m[2] !== "." && m[2] !== "..") return { owner: m[1]!, name: m[2]!, transport: "ssh" };
  }
  return undefined;
}

/** True when `url` is a credential-free GitHub ssh URL (`git@github.com:...` or `ssh://git@github.com/...`). */
export function isGitHubSshUrl(url: string): boolean {
  return parseGitHubUrl(url)?.transport === "ssh";
}

/**
 * GitHub owner and repo name from an https or ssh clone URL; undefined for anything else,
 * including URLs carrying credentials (only the literal `git@` ssh user is accepted).
 */
export function parseGitHubRepo(url: string): { owner: string; name: string } | undefined {
  const p = parseGitHubUrl(url);
  return p ? { owner: p.owner, name: p.name } : undefined;
}

/** Strict https GitHub URL: no surrounding whitespace, credentials, port, query, fragment or extra path. */
const STRICT_HTTPS_GITHUB_URL_RE = new RegExp(`^https://github\\.com/${OWNER}/${NAME}(?:\\.git)?/?$`, "i");

/**
 * The canonical identity of an https GitHub repo URL: `https://github.com/<owner>/<name>` in lower case,
 * with any `.git` suffix and trailing slash dropped. GitHub treats owner and name case-insensitively, like
 * the owner allowlist. Undefined for anything else: ssh and http URLs, URLs with credentials (`user:token@`),
 * a port, a query or fragment, extra path segments or surrounding whitespace.
 */
export function normalizeGitHubHttpsUrl(url: string): string | undefined {
  const m = url.match(STRICT_HTTPS_GITHUB_URL_RE);
  if (!m || m[2] === "." || m[2] === "..") return undefined;
  return `https://github.com/${m[1]}/${m[2]}`.toLowerCase();
}

/**
 * The origin URL spellings that name the same https GitHub repo as `repo`, in lower case: with and without
 * `.git`, with and without a trailing slash. Boat pre-clones with a `.git` origin, while callers often pass
 * the URL without it. Undefined when `repo` is not a strict https GitHub URL (then only the exact string matches).
 */
export function githubOriginForms(repo: string): string[] | undefined {
  const c = normalizeGitHubHttpsUrl(repo);
  // Keep only spellings that normalize back to this repo: for a repo named `r.git`, `.../r.git` names `r`.
  return c ? [c, `${c}.git`, `${c}/`, `${c}.git/`].filter((f) => normalizeGitHubHttpsUrl(f) === c) : undefined;
}

/** True when both URLs are strict https GitHub URLs naming the same repo (see `normalizeGitHubHttpsUrl`). */
export function sameGitHubRepo(a: string, b: string): boolean {
  const na = normalizeGitHubHttpsUrl(a);
  return na !== undefined && na === normalizeGitHubHttpsUrl(b);
}

/** `owner/name` for display and state; never the raw URL. */
export function repoLabel(repo: string): string {
  const p = parseGitHubRepo(repo);
  return p ? `${p.owner}/${p.name}` : "<repo>";
}

/**
 * Display form for a stored repo: `owner/name` for GitHub URLs (credentials dropped), an existing `owner/name`
 * unchanged, any other value passed through `redact`.
 */
export function displayRepo(repo: string): string {
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) return repo;
  const direct = parseGitHubRepo(repo);
  if (direct) return `${direct.owner}/${direct.name}`;
  const stripped = redact(repo);
  // Re-add the ssh user the GitHub parser expects, so a stripped ssh URL still maps to owner/name.
  const parsed = parseGitHubRepo(
    stripped.replace(/^[^\s/@]+@(github\.com:)/i, "git@$1").replace(/^ssh:\/\/(github\.com[:/])/i, "ssh://git@$1"),
  );
  return parsed ? `${parsed.owner}/${parsed.name}` : stripped;
}

/** Replaces the raw repo URL in `text` with its owner/name label, then applies the general `redact`. */
export function redactRepo(text: string, repo: string | undefined): string {
  return redact(repo ? text.split(repo).join(repoLabel(repo)) : text);
}

/** A failed commit/checkout integrity check. The sandbox is always deleted, even with T3BOAT_KEEP_FAILED=1. */
export class CommitGuardError extends Error {
  constructor(message: string) {
    super(`commit guard: ${message}`);
    this.name = "CommitGuardError";
  }
}

/**
 * Commit-guard code for "Boat did not provide the code": the checkout is missing or lacks the requested
 * ref/commit and t3boat's credential-free clone/fetch failed. Boat owns the authenticated clone.
 */
export const REPO_NOT_ON_BOAT_ENV = "repo-not-on-boat-env";

/** Boat environment names shown in messages; anything else is shown as the `<env>` placeholder. */
const BOAT_ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What a `repo-not-on-boat-env` failure reports about the git step that failed. */
export interface RepoNotOnBoatEnvInput {
  repo: string;
  dir: string;
  boatEnvironment?: string;
  /** The failed step and coarse cause (from the `T3BOAT_GITFAIL=` marker), when known. */
  failure?: { step: "clone" | "fetch" | "refresh"; cause: "auth" | "network" | "redirect" | "missing" | "other" };
  ref?: string;
  expectedSha?: string;
}

/**
 * The message for the `repo-not-on-boat-env` commit-guard failure: Boat did not provide the code and t3boat's
 * credential-free git could not fetch it. Names the fix (`boat env add-repo <env> <owner>/<repo>`), with the
 * actual Boat environment when one was given (and is a plain name), else the `<env>` placeholder.
 */
export function repoNotOnBoatEnvMessage(input: RepoNotOnBoatEnvInput): string {
  const label = repoLabel(input.repo);
  const env = input.boatEnvironment && BOAT_ENV_NAME_RE.test(input.boatEnvironment) ? input.boatEnvironment : "<env>";
  const want = [
    ...(input.ref ? [`ref ${input.ref}`] : []),
    ...(input.expectedSha ? [`commit ${input.expectedSha}`] : []),
  ].join(" / ");
  const where = {
    clone: `there is no checkout at ${input.dir} (Boat did not pre-clone it)`,
    fetch: `the checkout at ${input.dir} does not contain ${want || "the requested commit"}`,
    refresh: `the snapshot checkout at ${input.dir} could not be refreshed from GitHub`,
  }[input.failure?.step ?? "clone"];
  const cause = {
    auth: "git needed credentials or GitHub reported the repository as not found (a private or inaccessible repo)",
    network: "git could not reach GitHub (network or proxy error)",
    redirect: "GitHub answered with a redirect (repo renamed or transferred?), and redirects are refused",
    missing: "the remote has no such ref or commit (not pushed yet?)",
    other: "the credential-free clone/fetch failed",
  }[input.failure?.cause ?? "other"];
  return (
    `${REPO_NOT_ON_BOAT_ENV}: ${label} is not available from the Boat environment: ${where}, ` +
    `and t3boat cannot fetch it itself (its git runs without credentials; Boat owns the authenticated clone). ` +
    `Add the repo to the Boat environment with \`boat env add-repo ${env} ${label}\`, then retry` +
    `${input.failure?.step === "clone" ? "" : " (if it is already there, make sure the commit is pushed)"}. ` +
    `Cause: ${cause}.`
  );
}

/**
 * Throws unless `repo` is a credential-free GitHub URL whose owner is allowlisted, using https
 * (or ssh only when `T3BOAT_ALLOW_SSH_REPOS=1` is set).
 */
export function assertRepoAllowed(repo: string, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = parseGitHubUrl(repo);
  const allowed = allowedOwners(env);
  const allowSsh = sshReposAllowed(env);
  if (!parsed) {
    // Never echo the URL itself: it may carry credentials.
    const forms = allowSsh
      ? "https or ssh URL (https://github.com/<owner>/<repo>, git@github.com:<owner>/<repo>.git)"
      : "https URL (https://github.com/<owner>/<repo>.git)";
    const who = allowed.length > 0 ? `; only GitHub repos owned by ${allowed.join(", ")} may be cloned` : "";
    throw new Error(`repo is not a credential-free GitHub ${forms}${who}`);
  }
  if (allowed.length === 0) {
    throw new Error(
      "T3BOAT_ALLOWED_OWNERS is not set; set it to a comma-separated list of GitHub owners whose repos may be cloned (for example T3BOAT_ALLOWED_OWNERS=<your-github-username>)",
    );
  }
  if (!allowed.includes(parsed.owner.toLowerCase())) {
    throw new Error(
      `repo owner ${parsed.owner} is not allowed; allowed owners: ${allowed.join(", ")} (set T3BOAT_ALLOWED_OWNERS to change)`,
    );
  }
  if (parsed.transport === "ssh" && !allowSsh) {
    throw new Error(
      `ssh GitHub URLs are rejected by default because GitHub follows repository transfers server-side past the owner allowlist; ` +
        `use https://github.com/${parsed.owner}/${parsed.name}.git instead (or set T3BOAT_ALLOW_SSH_REPOS=1 to opt in; weaker: transfers are not blocked over ssh)`,
    );
  }
}

/** boat machine sizes, smallest first. Sent to boat as the sandbox `type`. */
export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];
export const DEFAULT_MAX_SIZE: Size = "small";
/** Sent when the caller names no size, so the cap never depends on boat's own default. */
export const DEFAULT_SIZE: Size = SIZES[0];

/**
 * boat's own name for each size. boat calls the 4 vCPU / 8 GB machine `default`, not `medium`
 * (`--type` accepts small | default | large | xlarge), so `medium` must be translated.
 */
const BOAT_TYPE: Record<Size, string> = { small: "small", medium: "default", large: "large" };

/** The `type` value boat's API expects for a t3boat size. */
export function boatType(size: Size): string {
  return BOAT_TYPE[size];
}

/** `T3BOAT_MAX_SIZE` (small | medium | large), else small. */
export function maxSize(env: NodeJS.ProcessEnv = process.env): Size {
  const raw = env.T3BOAT_MAX_SIZE?.trim().toLowerCase();
  if (!raw) return DEFAULT_MAX_SIZE;
  if (!(SIZES as readonly string[]).includes(raw)) {
    throw new Error(`T3BOAT_MAX_SIZE must be one of ${SIZES.join(", ")}, got ${JSON.stringify(env.T3BOAT_MAX_SIZE)}`);
  }
  return raw as Size;
}

/** Throws when `size` is unknown or above the cap. No size means DEFAULT_SIZE (also checked). */
export function assertSizeAllowed(size: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  const cap = maxSize(env);
  size ??= DEFAULT_SIZE;
  const i = (SIZES as readonly string[]).indexOf(size);
  if (i < 0) throw new Error(`size must be one of ${SIZES.join(", ")}, got ${JSON.stringify(size)}`);
  if (i > SIZES.indexOf(cap)) {
    throw new Error(`size ${size} exceeds the cap ${cap} (set T3BOAT_MAX_SIZE to allow larger sandboxes)`);
  }
}

export interface GuardedInput {
  repo?: string;
  ref?: string;
  expectedSha?: string;
  size?: string;
  env?: Record<string, unknown>;
}

/** All pre-VM checks for a create request. Throws on the first problem. */
export function validateCreateInput(input: GuardedInput, env: NodeJS.ProcessEnv = process.env): void {
  if (input.ref !== undefined && !isValidRef(input.ref)) {
    throw new Error(
      `invalid ref ${JSON.stringify(input.ref)}: use a 40-hex SHA or a name of [A-Za-z0-9._/-] (1-200 chars, not starting with - or /, no .., //, @{, not ending with /, . or .lock)`,
    );
  }
  if (input.expectedSha !== undefined && !isValidSha(input.expectedSha)) {
    throw new Error(`invalid expectedSha ${JSON.stringify(input.expectedSha)}: must be a full 40-hex commit id`);
  }
  if ((input.ref !== undefined || input.expectedSha !== undefined) && input.repo === undefined) {
    throw new Error("ref and expectedSha need a repo to clone");
  }
  if (input.repo !== undefined) assertRepoAllowed(input.repo, env);
  assertSizeAllowed(input.size, env);
  assertNoCredentialEnv(input.env);
}

/**
 * Env names that hold local credentials. None of them may reach a sandbox by any path: AI credentials
 * come from boat's AI credentials proxy (placeholders) or the boat environment, never from this machine.
 */
export const CREDENTIAL_ENV_NAMES = CREDENTIAL_NAMES;

/**
 * True when an env var name looks like it carries a credential: the shared rule in `isCredentialName` (exact
 * provider names; endings TOKEN, SECRET, PASSWORD, API_KEY, _KEY; AUTH, CREDENTIAL, COOKIE, SESSION, PRIVATE,
 * CERT or PASS anywhere; CODEX_/ANTHROPIC_/OPENAI_ prefixes).
 */
export const isCredentialEnvKey = (name: string): boolean => isCredentialName(name);

/** A POSIX shell identifier: the only env names written to the VM's env file. */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** True when an env entry must never reach a sandbox: a credential-like name or a secret-shaped value. */
export function isCredentialEnvEntry(name: string, value: unknown): boolean {
  return isCredentialEnvKey(name) || (typeof value === "string" && looksLikeSecret(value));
}

/**
 * Throws, naming the keys and never their values, when `env` holds a credential-like key, a value shaped like
 * a secret (boat, Anthropic, OpenAI or GitHub token, Bearer value, pairing credential, URL credentials) under
 * any name, an invalid name, or a non-string value.
 */
export function assertNoCredentialEnv(env: Record<string, unknown> | undefined): void {
  if (env === undefined) return;
  if (env === null || typeof env !== "object" || Array.isArray(env)) throw new Error("env must be an object of NAME: value strings");
  const safeName = (k: string) => (ENV_NAME_RE.test(k) ? redact(k) : "<invalid name>");
  const badName = Object.keys(env).filter((k) => !ENV_NAME_RE.test(k));
  if (badName.length) {
    throw new Error(`env names must be shell identifiers ([A-Za-z_][A-Za-z0-9_]*); ${badName.length} name(s) are not`);
  }
  const notString = Object.entries(env).filter(([, v]) => typeof v !== "string").map(([k]) => safeName(k));
  if (notString.length) throw new Error(`env values must be strings (${notString.join(", ")})`);
  const byName = Object.keys(env).filter(isCredentialEnvKey);
  const byValue = Object.entries(env).filter(([k, v]) => !isCredentialEnvKey(k) && looksLikeSecret(String(v))).map(([k]) => k);
  if (byName.length || byValue.length) {
    const parts = [
      ...(byName.length ? [`credential-like names: ${byName.map(safeName).join(", ")}`] : []),
      ...(byValue.length ? [`secret-shaped values under: ${byValue.map(safeName).join(", ")}`] : []),
    ];
    throw new Error(
      `env must not carry credentials (${parts.join("; ")}): t3boat never sends local credentials to a sandbox. ` +
        "AI credentials come from boat's AI credentials proxy (dashboard: Agents & Proxying; `boat ai proxy on`) or the boat environment's secrets.",
    );
  }
}

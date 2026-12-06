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

export const DEFAULT_ALLOWED_OWNERS = ["natedog23z"];

/** `T3BOAT_ALLOWED_OWNERS` (comma-separated, case-insensitive), else the default. */
export function allowedOwners(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.T3BOAT_ALLOWED_OWNERS?.trim();
  const list = raw
    ? raw.split(",").map((o) => o.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_ALLOWED_OWNERS.map((o) => o.toLowerCase());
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
    throw new Error(
      `repo is not a credential-free GitHub ${forms}; only GitHub repos owned by ${allowed.join(", ")} may be cloned`,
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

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
const GITHUB_URL_RES = [
  // https://github.com/owner/repo(.git)(/)
  new RegExp(`^https://(?:[^@/\\s]+@)?github\\.com/${OWNER}/${NAME}(?:\\.git)?/?$`, "i"),
  // git@github.com:owner/repo(.git)
  new RegExp(`^git@github\\.com:${OWNER}/${NAME}(?:\\.git)?$`, "i"),
  // ssh://git@github.com/owner/repo(.git)
  new RegExp(`^ssh://git@github\\.com(?::22)?/${OWNER}/${NAME}(?:\\.git)?/?$`, "i"),
];

/** GitHub owner and repo name from an https or ssh clone URL; undefined for anything else. */
export function parseGitHubRepo(url: string): { owner: string; name: string } | undefined {
  for (const re of GITHUB_URL_RES) {
    const m = url.trim().match(re);
    if (m && m[2] !== "." && m[2] !== "..") return { owner: m[1]!, name: m[2]! };
  }
  return undefined;
}

/** Throws unless `repo` is a GitHub URL whose owner is allowlisted. */
export function assertRepoAllowed(repo: string, env: NodeJS.ProcessEnv = process.env): void {
  const parsed = parseGitHubRepo(repo);
  const allowed = allowedOwners(env);
  if (!parsed) {
    throw new Error(
      `repo ${JSON.stringify(repo)} is not a GitHub https or ssh URL (https://github.com/<owner>/<repo>, git@github.com:<owner>/<repo>.git); only GitHub repos owned by ${allowed.join(", ")} may be cloned`,
    );
  }
  if (!allowed.includes(parsed.owner.toLowerCase())) {
    throw new Error(
      `repo owner ${parsed.owner} is not allowed; allowed owners: ${allowed.join(", ")} (set T3BOAT_ALLOWED_OWNERS to change)`,
    );
  }
}

/** boat machine sizes, smallest first. Sent to boat as the sandbox `type`. */
export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];
export const DEFAULT_MAX_SIZE: Size = "small";

/** `T3BOAT_MAX_SIZE` (small | medium | large), else small. */
export function maxSize(env: NodeJS.ProcessEnv = process.env): Size {
  const raw = env.T3BOAT_MAX_SIZE?.trim().toLowerCase();
  if (!raw) return DEFAULT_MAX_SIZE;
  if (!(SIZES as readonly string[]).includes(raw)) {
    throw new Error(`T3BOAT_MAX_SIZE must be one of ${SIZES.join(", ")}, got ${JSON.stringify(env.T3BOAT_MAX_SIZE)}`);
  }
  return raw as Size;
}

/** Throws when `size` is unknown or above the cap. No size means boat's default, assumed to be the smallest tier. */
export function assertSizeAllowed(size: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  const cap = maxSize(env);
  if (size === undefined) return;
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
}

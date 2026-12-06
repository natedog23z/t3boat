// One text redactor for everything that leaves the process or is persisted:
// progress/log lines, errors, saved state, tool/CLI output, boat and git output, and output of local
// `t3` subprocesses. It is deliberately blunt: it removes userinfo from any URL and masks token shapes
// and credential-named values wherever they appear, without knowing which secret to look for.

export const MASK = "***";

/**
 * `scheme://userinfo@` → `scheme://`. The userinfo is everything up to the last "@" before the
 * host's terminator (whitespace, "/", "?", "#"), so passwords with quotes, apostrophes, ":" or
 * %-escapes are removed whole. Unencoded whitespace or "/" in a password is not valid URL syntax.
 */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi;

/** scp-style `user:secret@host` (no scheme): keep the user, mask the secret. */
const SCP_SECRET = /(^|[\s'"(<=])([^\s'"/@:]+):[^\s@/]+@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+[:/\s'"]|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$)/g;

/** Token shapes masked anywhere, also outside URLs. */
const TOKENS: RegExp[] = [
  // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  // boat API keys (`boat_…`; older keys `box_…`), see https://docs.boat.dev/api/v1.md
  // (needs a digit or capital, so tool names such as boat_sandbox_configure stay readable)
  /\b(?:boat|box)_(?=[A-Za-z0-9_-]*[0-9A-Z])[A-Za-z0-9_-]{16,}/g,
  // Anthropic (`sk-ant-api03-…`, OAuth tokens `sk-ant-oat01-…` as in CLAUDE_CODE_OAUTH_TOKEN) and
  // OpenAI (`sk-…`, `sk-proj-…`, `sk-svcacct-…`, `sk-admin-…`)
  /\bsk-[A-Za-z0-9_-]{16,}/g,
];

/** `Authorization: <scheme> <credential>` header lines. */
const AUTH_HEADER = /\b(Authorization\s*:\s*)(?:([A-Za-z]+)(\s+)(?=[^\s'",]))?([^\s'",]+)/gi;
/** A bare `Bearer <token>`. */
const BEARER = /\b(Bearer\s+)(?!\*\*\*)[A-Za-z0-9._~+/=-]{8,}/gi;
/** `x-access-token:<token>@` (git credential URLs and helpers). */
const X_ACCESS_TOKEN = /\bx-access-token:[^\s@]*@?/gi;

/** Names that hold credentials, as env vars or as JSON/object keys. */
const CREDENTIAL_NAME = String.raw`[A-Za-z0-9_.-]*?(?:token|secret|password|passwd|credentials?|api[_-]?key|private[_-]?key|access[_-]?key|_key|pairing[_-]?code|authorization)`;
/** Object keys whose (string) values are masked by `redactDeep`. */
export const CREDENTIAL_KEY_RE = new RegExp(`^${CREDENTIAL_NAME}$`, "i");

/** `NAME=value` / `NAME: value` for credential-like env names (upper case, as env vars are). */
const ENV_ASSIGN = /\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_KEY|_KEY|PAIRING_CODE))(\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;\\]+)/g;
/** `"credential": "value"` and the like in JSON or JS-ish text (e.g. `t3 auth pairing create --json`). */
const JSON_ASSIGN = new RegExp(String.raw`(["']?)(${CREDENTIAL_NAME})\1(\s*:\s*)(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*')`, "gi");
/** `--pairing-code X`, `--token=X`, `--password X` style CLI flags. */
const CLI_FLAG = /(--(?:pairing-code|token|password|secret|api-key|credential)(?:=|\s+))(?!\*\*\*)[^\s'"]+/gi;
/** Secret-looking URL query/fragment params, e.g. a pairing URL `…#token=…` or `?code=…`. */
const URL_PARAM = /([?&#](?:code|token|access_token|credential|pairing[_-]?code|secret|key|password)=)[^&#\s"'<>]+/gi;

/** Removes URL credentials and masks token-shaped strings and credential values anywhere in `text`. */
export function redact(text: string): string {
  let out = text.replace(URL_USERINFO, "$1").replace(SCP_SECRET, `$1$2:${MASK}@`);
  out = out.replace(X_ACCESS_TOKEN, (m) => `x-access-token:${MASK}${m.endsWith("@") ? "@" : ""}`);
  for (const re of TOKENS) out = out.replace(re, MASK);
  out = out
    .replace(JSON_ASSIGN, (_m, q: string, name: string, sep: string) => `${q}${name}${q}${sep}"${MASK}"`)
    .replace(ENV_ASSIGN, `$1$2${MASK}`)
    .replace(CLI_FLAG, `$1${MASK}`)
    .replace(URL_PARAM, `$1${MASK}`)
    .replace(AUTH_HEADER, (_m, head: string, scheme = "", gap = "") => `${head}${scheme}${gap}${MASK}`)
    .replace(BEARER, `$1${MASK}`);
  return out;
}

/** `text` with each literal secret replaced by MASK, then `redact`ed. For secrets of unknown shape (pairing codes). */
export function redactWith(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join(MASK);
  return redact(out);
}

/**
 * `redact` applied to every string inside a JSON-like value (returns a copy). String values under
 * credential-named keys (token, secret, credential, apiKey, pairingCode, …) are masked whole.
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, typeof v === "string" && v && CREDENTIAL_KEY_RE.test(k) ? MASK : redactDeep(v)]),
    ) as T;
  }
  return value;
}

/** The single output chokepoint: any value as redacted text (strings as is, others as pretty JSON). */
export function redactedText(value: unknown): string {
  return redact(typeof value === "string" ? value : (JSON.stringify(redactDeep(value), null, 2) ?? String(value)));
}

/** Message of any thrown value, redacted. */
export const errorMessage = (e: unknown): string => redact(e instanceof Error ? e.message : String(e));

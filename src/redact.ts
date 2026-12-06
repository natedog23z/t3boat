// One text redactor for everything that leaves the process or is persisted:
// progress/log lines, errors, saved state, tool/CLI output, boat and git output, and output of local
// `t3` subprocesses. It is deliberately blunt: it removes userinfo from any URL and masks token shapes
// and credential-named values wherever they appear, without knowing which secret to look for.

export const MASK = "***";

// Every pattern below runs in linear time on long unbroken input (base64, hex, minified text): a pattern
// either starts at a literal prefix, or at the start of a run (a lookbehind), and every open-ended part
// is bounded. `test/redact.test.ts` times 256 KiB inputs.

/**
 * `scheme://userinfo@` → `scheme://`. The userinfo is everything up to the last "@" before the
 * host's terminator (whitespace, "/", "?", "#"), so passwords with quotes, apostrophes, ":" or
 * %-escapes are removed whole. Unencoded whitespace or "/" in a password is not valid URL syntax.
 */
const URL_USERINFO = /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]*@/gi;

/** scp-style `user:secret@host` (no scheme): keep the user, mask the secret. */
const SCP_SECRET =
  /(^|[\s'"(<=])([^\s'"/@:=(<]{1,256}):[^\s@/]{1,256}@(?=[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}(?:[:/\s'"]|$))/g;

/** Token shapes masked anywhere, also outside URLs. */
const TOKENS: RegExp[] = [
  // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  // boat API keys (`boat_…`; older keys `box_…`), see https://docs.boat.dev/api/v1.md
  // (needs a digit or capital, so tool names such as boat_sandbox_configure stay readable)
  /\b(?:boat|box)_(?=[a-z_-]{0,512}[0-9A-Z])[A-Za-z0-9_-]{16,}/g,
  // Anthropic (`sk-ant-api03-…`, OAuth tokens `sk-ant-oat01-…` as in CLAUDE_CODE_OAUTH_TOKEN) and
  // OpenAI (`sk-…`, `sk-proj-…`, `sk-svcacct-…`, `sk-admin-…`)
  /\bsk-[A-Za-z0-9_-]{16,}/g,
];

/** `Authorization: <scheme> <credential>` header lines. */
const AUTH_HEADER = /\b(Authorization\s{0,8}:\s{0,8})(?:([A-Za-z]{1,32})(\s{1,8})(?=[^\s'",]))?([^\s'",]+)/gi;
/** A bare `Bearer <token>`. */
const BEARER = /\b(Bearer\s{1,8})(?!\*\*\*)[A-Za-z0-9._~+/=-]{8,}/gi;
/** `x-access-token:<token>@` (git credential URLs and helpers). */
const X_ACCESS_TOKEN = /\bx-access-token:[^\s@]*@?/gi;

const CREDENTIAL_SUFFIX = String.raw`(?:token|secret|password|passwd|credentials?|api[_-]?key|private[_-]?key|access[_-]?key|_key|pairing[_-]?code|authorization)`;
/** Object keys whose (string) values are masked by `redactDeep`. */
export const CREDENTIAL_KEY_RE = new RegExp(String.raw`^[A-Za-z0-9_.-]{0,128}?${CREDENTIAL_SUFFIX}$`, "i");

/**
 * A credential value after `=`/`:`: a complete double- or single-quoted string (escapes included), else an
 * unterminated quote to the end of the line, else an unquoted run where a backslash escapes the next character
 * (so `pa\ss` or `pa\"ss` is masked whole). A value that is already the mask is left alone.
 */
const ASSIGNED_VALUE = String.raw`(?!\*\*\*)(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|["'][^\n]*|(?:[^\s"'\\]|\\[^\n]?)+)`;
/** `NAME=value` / `NAME: value` for credential-like env names (upper case, as env vars are). */
const ENV_ASSIGN = new RegExp(
  String.raw`(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]{0,127}?(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_KEY|_KEY|PAIRING_CODE))(?![A-Za-z0-9_])(\s{0,8}[=:]\s{0,8})${ASSIGNED_VALUE}`,
  "g",
);
/** `"credential": "value"` and the like in JSON or JS-ish text (e.g. `t3 auth pairing create --json`). */
const JSON_ASSIGN = new RegExp(
  String.raw`(["']?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,64}?${CREDENTIAL_SUFFIX})\1(\s{0,8}:\s{0,8})(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|"[^\n]*)`,
  "gi",
);
/** `--pairing-code X`, `--token=X`, `--password X` style CLI flags. */
const CLI_FLAG = /(--(?:pairing-code|token|password|secret|api-key|credential)(?:=|\s{1,8}))(?!\*\*\*)[^\s'"]+/gi;
/** Secret-looking URL query/fragment params, e.g. a pairing URL `…#token=…` or `?code=…`. */
const URL_PARAM = /([?&#](?:code|token|access_token|credential|pairing[_-]?code|secret|key|password)=)[^&#\s"'<>]+/gi;
/**
 * Email addresses (account identities in upstream errors). `git@host` and scp-style `user@host:path`
 * (ssh remotes; a colon followed by a path) are not emails and are kept.
 */
const EMAIL = /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9-]|:[^\s])/g;

/** Every secret pattern (no email masking). */
function redactSecrets(text: string): string {
  let out = text.replace(URL_USERINFO, "$1").replace(SCP_SECRET, `$1$2:${MASK}@`);
  out = out.replace(X_ACCESS_TOKEN, (m) => `x-access-token:${MASK}${m.endsWith("@") ? "@" : ""}`);
  for (const re of TOKENS) out = out.replace(re, MASK);
  return out
    .replace(JSON_ASSIGN, (_m, q: string, name: string, sep: string) => `${q}${name}${q}${sep}"${MASK}"`)
    .replace(ENV_ASSIGN, `$1$2${MASK}`)
    .replace(CLI_FLAG, `$1${MASK}`)
    .replace(URL_PARAM, `$1${MASK}`)
    .replace(AUTH_HEADER, (_m, head: string, scheme = "", gap = "") => `${head}${scheme}${gap}${MASK}`)
    .replace(BEARER, `$1${MASK}`);
}

/** Removes URL credentials and masks token-shaped strings, credential values and email addresses in `text`. */
export function redact(text: string): string {
  return redactSecrets(text).replace(EMAIL, MASK);
}

/**
 * True when `value` contains something shaped like a secret (boat, Anthropic, OpenAI or GitHub token, a
 * Bearer/Authorization value, URL credentials, a credential assignment or a pairing credential).
 */
export function looksLikeSecret(value: string): boolean {
  return redactSecrets(value) !== value;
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

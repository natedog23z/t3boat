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

/** `Authorization: <scheme> <credential>` header lines. Only spaces/tabs between parts: never crosses a line break. */
const AUTH_HEADER = /\b(Authorization[ \t]{0,8}:[ \t]{0,8})(?:([A-Za-z]{1,32})([ \t]{1,8})(?=[^\s'",\\]))?([^\s'",\\]+)/gi;
/**
 * HTTP auth schemes followed by a credential: `Basic dXNlcjpwYXNz`, `Bearer …`, `Token …`, `Negotiate …`. In free
 * text the credential must look like one (a digit, a token68 symbol, or mixed case), so prose such as "token
 * expired" or "Basic authentication" stays readable. `Digest k=v, …` parameters are masked to the end of the line.
 */
const AUTH_SCHEME = /\b(Basic|Bearer|Token|Negotiate)([ \t]{1,8})(?!\*\*\*)([A-Za-z0-9._~+/=-]{8,})/gi;
const DIGEST = /\b(Digest[ \t]{1,8})(?=[A-Za-z]{1,32}=)(?!\*\*\*)[^\n]*/gi;
const credentialLike = (t: string) => /[0-9._~+/=-]/.test(t) || (/[a-z]/.test(t) && /[A-Z]/.test(t));
/** A value that starts with an HTTP auth scheme and a credential (env guard: always a secret). */
const AUTH_SCHEME_VALUE = /^\s*(?:Basic|Bearer|Digest|Token|Negotiate)\s+\S/i;
/** `x-access-token:<token>@` (git credential URLs and helpers). */
const X_ACCESS_TOKEN = /\bx-access-token:[^\s@]*@?/gi;

// ---- credential-like names -----------------------------------------------------------------------
// One rule for env guard names (src/guards.ts), object keys (redactDeep) and `NAME=value` text.

/** Exact names that hold local credentials. */
export const CREDENTIAL_NAMES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "BOAT_API_KEY",
] as const;
/** Name endings that mark a credential. */
const CREDENTIAL_SUFFIX_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|_KEY|PAIRING_?CODE)$/i;
/** Substrings that mark a credential anywhere in a name (AUTH covers OAUTH/AUTHORIZATION, PASS covers PASSWORD). */
const CREDENTIAL_SUBSTRING_RE = /AUTH|CREDENTIAL|COOKIE|SESSION|PRIVATE|CERT|PASS/i;
/** Prefixes reserved for provider logins (Codex auth, Claude Code OAuth) and proxy routing. */
const CREDENTIAL_PREFIX_RE = /^(CODEX_|CLAUDE_CODE_OAUTH|ANTHROPIC_|OPENAI_)/i;

/** True when a name (env var, object key, header, `NAME=` in text) looks like it holds a credential. */
export function isCredentialName(name: string): boolean {
  const k = name.trim().replace(/[-.]/g, "_");
  if (!k || k.length > 128) return false;
  return (
    (CREDENTIAL_NAMES as readonly string[]).includes(k.toUpperCase()) ||
    CREDENTIAL_SUFFIX_RE.test(k) ||
    CREDENTIAL_SUBSTRING_RE.test(k) ||
    CREDENTIAL_PREFIX_RE.test(k)
  );
}

/** Object keys whose (string) values are masked by `redactDeep`. */
export const CREDENTIAL_KEY_RE = { test: (k: string) => isCredentialName(k) };

/**
 * Candidate assignments in text: an optionally quoted name, then `=` or `:`. Names start a run (lookbehind) and
 * are bounded, so the scan is linear. `maskAssignments` decides per match and masks to the end of the line.
 */
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,127})\1([ \t]{0,8})([=:])([ \t]{0,8})/g;

/**
 * Masks everything after a credential label (`NAME=`, `name: `, `"name": `, `Secret = `; any case, anywhere in
 * the line, e.g. after a log prefix) to the end of that line, never across a line break. No value parsing:
 * quotes, apostrophes, spaces, backslashes and comments in the value are all masked (the rest of that line is
 * over-masked on purpose). An empty value is left alone; a value that is exactly the mask is left alone, but one
 * that merely starts with `***` is masked whole.
 */
function maskAssignments(text: string): string {
  let out = "";
  let last = 0;
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m; m = ASSIGNMENT.exec(text)) {
    const [whole, quote, name] = m;
    const end = m.index + whole.length;
    const skip = () => {
      // Continue right after the name, so a later name on the same line is still seen.
      ASSIGNMENT.lastIndex = m!.index + quote!.length + name!.length;
    };
    // Not a label: a non-credential name, `x-access-token:` (its own pattern keeps the `@host`), or a past-tense
    // prose word such as "unauthorized:" / "passed:".
    if (!isCredentialName(name!) || /^x-access-token$/i.test(name!) || /^[A-Za-z][a-z]*ed$/.test(name!)) {
      skip();
      continue;
    }
    // A credential label always masks, even when the value starts with `//`: no credential name is a URL scheme,
    // and URL userinfo / `x-access-token:` forms are handled by their own patterns before this pass.
    // The value runs to the end of the line and never past it (\n or \r).
    let eol = end;
    while (eol < text.length && text[eol] !== "\n" && text[eol] !== "\r") eol++;
    // Nothing to mask (an empty value), or the whole value is already exactly the mask.
    if (eol === end || text.slice(end, eol).trimEnd() === MASK) {
      skip();
      continue;
    }
    out += text.slice(last, end) + MASK;
    last = eol;
    ASSIGNMENT.lastIndex = eol;
  }
  return out + text.slice(last);
}

/** `--pairing-code X`, `--token=X`, `--password X` style CLI flags. */
const CLI_FLAG = /(--(?:pairing-code|token|password|secret|api-key|credential)(?:=|\s{1,8}))(?!\*\*\*)[^\s'"]+/gi;
/** Secret-looking URL query/fragment params, e.g. a pairing URL `…#token=…` or `?code=…`. */
const URL_PARAM = /([?&#](?:code|token|access_token|credential|pairing[_-]?code|secret|key|password)=)[^&#\s"'<>]+/gi;
/**
 * Email addresses (account identities in upstream errors). `git@host` and scp-style `user@host:path`
 * (ssh remotes; a colon followed by a path) are not emails and are kept.
 */
const EMAIL = /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9-]|:[^\s])/g;

const PEM_BEGIN = /-----BEGIN ((?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY)-----/y;

/**
 * PEM private keys: everything from `-----BEGIN … PRIVATE KEY-----` through the matching `-----END … PRIVATE KEY-----`
 * (body lines included) becomes the mask; an unterminated block is masked to the end of the input. Linear: each
 * BEGIN is looked at once and the END search resumes after the block it closes.
 */
function maskPemKeys(text: string): string {
  let out = "";
  let last = 0;
  for (let i = text.indexOf("-----BEGIN ", 0); i >= 0; i = text.indexOf("-----BEGIN ", i + 1)) {
    if (i < last) continue;
    PEM_BEGIN.lastIndex = i;
    const m = PEM_BEGIN.exec(text);
    if (!m) continue;
    const endMarker = `-----END ${m[1]}-----`;
    const j = text.indexOf(endMarker, i + m[0].length);
    const stop = j < 0 ? text.length : j + endMarker.length;
    out += text.slice(last, i) + MASK;
    last = stop;
    if (j < 0) break;
    i = stop - 1;
  }
  return out + text.slice(last);
}

/** Every secret pattern (no email masking). */
function redactSecrets(text: string): string {
  let out = maskPemKeys(text).replace(URL_USERINFO, "$1").replace(SCP_SECRET, `$1$2:${MASK}@`);
  out = out.replace(X_ACCESS_TOKEN, (m) => `x-access-token:${MASK}${m.endsWith("@") ? "@" : ""}`);
  for (const re of TOKENS) out = out.replace(re, MASK);
  out = out
    .replace(CLI_FLAG, `$1${MASK}`)
    .replace(URL_PARAM, `$1${MASK}`)
    .replace(AUTH_HEADER, (_m, head: string, scheme = "", gap = "") => `${head}${scheme}${gap}${MASK}`)
    .replace(DIGEST, `$1${MASK}`)
    .replace(AUTH_SCHEME, (m, scheme: string, gap: string, cred: string) => (credentialLike(cred) ? `${scheme}${gap}${MASK}` : m));
  return maskAssignments(out);
}

/** Removes URL credentials and masks token-shaped strings, credential values and email addresses in `text`. */
export function redact(text: string): string {
  return redactSecrets(text).replace(EMAIL, MASK);
}

/**
 * True when `value` contains something shaped like a secret (boat, Anthropic, OpenAI or GitHub token, a value
 * starting with an HTTP auth scheme such as `Basic …`, URL credentials, a credential assignment or a pairing
 * credential).
 */
export function looksLikeSecret(value: string): boolean {
  return AUTH_SCHEME_VALUE.test(value) || redactSecrets(value) !== value;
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
  if (typeof value === "string") return redact(value);
  // Structured values: every string (and credential-named key's value) is redacted BEFORE serialising, and the
  // JSON text is not redacted again, so line-based masking can never eat an escaped newline or closing quote.
  const json = JSON.stringify(redactDeep(value), null, 2);
  return json === undefined ? redact(String(value)) : json;
}

/** Message of any thrown value, redacted. */
export const errorMessage = (e: unknown): string => redact(e instanceof Error ? e.message : String(e));

// One text redactor for everything that leaves the process or is persisted:
// progress/log lines, errors, saved state, tool/CLI output, boat and git output.
// It is deliberately blunt: it removes userinfo from any URL and masks token shapes
// wherever they appear, without knowing which repo or token to look for.

export const MASK = "***";

/**
 * `scheme://userinfo@` → `scheme://`. The userinfo is everything up to the last "@" before the
 * host's terminator (whitespace, "/", "?", "#"), so passwords with quotes, apostrophes, ":" or
 * %-escapes are removed whole. Unencoded whitespace or "/" in a password is not valid URL syntax.
 */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi;

/** scp-style `user:secret@host` (no scheme): keep the user, mask the secret. */
const SCP_SECRET = /(^|[\s'"(<=])([^\s'"/@:]+):[^\s@/]+@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+[:/\s'"]|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$)/g;

/** Common GitHub token shapes, also outside URLs. */
const TOKENS: RegExp[] = [
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bx-access-token:[^\s@]*@?/gi,
];

/** Removes URL credentials and masks token-shaped strings anywhere in `text`. */
export function redact(text: string): string {
  let out = text.replace(URL_USERINFO, "$1").replace(SCP_SECRET, `$1$2:${MASK}@`);
  for (const re of TOKENS) {
    out = out.replace(re, (m) => (m.toLowerCase().startsWith("x-access-token:") ? `x-access-token:${MASK}${m.endsWith("@") ? "@" : ""}` : MASK));
  }
  return out;
}

/** `redact` applied to every string inside a JSON-like value (returns a copy). */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}

/** Message of any thrown value, redacted. */
export const errorMessage = (e: unknown): string => redact(e instanceof Error ? e.message : String(e));

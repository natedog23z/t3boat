// QA round 4 fixture: command output that once corrupted exec JSON (an empty `DB_PASSWORD=` followed by more
// lines) or leaked (lower/mixed-case labels after a log prefix, PEM private keys, a value starting with `***`).
export const PW = "hunter2Zq9Xw8";
export const PEM_BODY = ["MIIEowIBAAKCAQEAr0undM4sk3yBODYLines", "Zm9vYmFyYmF6cXV4UEVNQk9EWQ=="];

export const ROUND4_STDOUT = [
  "DB_PASSWORD=",
  "server healthy",
  `2026-12-06 INFO password: ${PW}`,
  `[app] Secret = mixed-${PW}`,
  `token: abc-${PW}`,
  "TLS_PRIVATE_KEY=-----BEGIN RSA PRIVATE KEY-----",
  ...PEM_BODY,
  "-----END RSA PRIVATE KEY-----",
  `API_PASSWORD=***tail-${PW}`,
  "health: ok after the key",
  // QA round 5: a credential value starting with `//`, an empty Authorization header, ordinary URLs.
  `password://${PW}-slash`,
  `db_password: //${PW}-slash2`,
  "Authorization:",
  "HTTP/1.1 200 OK",
  "clone https://github.com/natedog23z/t3boat.git",
  `push https://x-access-token:${PW}@github.com/natedog23z/t3boat.git`,
].join("\n");

/** Must never appear in redacted output. */
export const ROUND4_SECRETS = [PW, ...PEM_BODY];
/** Lines that must survive intact. */
export const ROUND4_KEPT = [
  "DB_PASSWORD=",
  "server healthy",
  "health: ok after the key",
  "Authorization:",
  "HTTP/1.1 200 OK",
  "clone https://github.com/natedog23z/t3boat.git",
  "push https://github.com/natedog23z/t3boat.git",
];

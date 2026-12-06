import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MASK, errorMessage, redact, redactDeep, redactWith, redactedText } from "../src/redact.ts";
import { LocalT3, secretArgs } from "../src/t3local.ts";

const GHP = `ghp_${"A1b2C3d4".repeat(5)}`;
const PAT = `github_pat_${"11ABCDEFG0_".repeat(4)}`;

describe("redact", () => {
  const strip: [string, string][] = [
    ["https://user:tok@github.com/natedog23z/x.git", "https://github.com/natedog23z/x.git"],
    ["https://user:p'w\"d@github.com/a/b", "https://github.com/a/b"],
    ["https://us%40er:p%3Aw%27@github.com/a/b", "https://github.com/a/b"],
    ["https://u:pa:ss:w@github.com/a/b", "https://github.com/a/b"],
    ["https://u:p@ss@host.example/a", "https://host.example/a"],
    ["https://tokenonly@github.com/a/b", "https://github.com/a/b"],
    ["ssh://deploy:pw@github.com/a/b.git", "ssh://github.com/a/b.git"],
    ["https://u:p@host.example:8443?x=1", "https://host.example:8443?x=1"],
    [
      "fatal: unable to access 'https://other:s3cret@github.com/acme/other.git/': 403",
      "fatal: unable to access 'https://github.com/acme/other.git/': 403",
    ],
    ["a https://u:1@h.example/x b http://v:2@k.example c", "a https://h.example/x b http://k.example c"],
    ["remote: user:s3cret@github.com:acme/x.git", `remote: user:${MASK}@github.com:acme/x.git`],
    ["x-access-token:abc123@github.com", `x-access-token:${MASK}@github.com`],
    [`Authorization: token ${GHP}`, `Authorization: ${MASK}`],
    [`pat=${PAT} end`, `pat=${MASK} end`],
    ["gho_abcdefghijklmnopqrstuvwx ghs_abcdefghijklmnopqrstuvwx ghu_abcdefghijklmnopqrstuvwx", `${MASK} ${MASK} ${MASK}`],
  ];
  for (const [input, want] of strip) it(`redacts ${JSON.stringify(input.slice(0, 50))}`, () => assert.equal(redact(input), want));

  const keep = [
    "git@github.com:natedog23z/t3boat.git",
    "https://github.com/natedog23z/t3boat.git",
    "commit guard: sandbox HEAD is abc, expected def",
    "ghp_short",
    "natedog23z/t3boat",
  ];
  for (const k of keep) it(`leaves ${JSON.stringify(k)}`, () => assert.equal(redact(k), k));

  it("redactDeep reaches nested strings", () => {
    const v = redactDeep({ a: ["https://u:p@h.example/x"], b: { c: GHP, n: 3, t: true, z: null } });
    assert.deepEqual(v, { a: ["https://h.example/x"], b: { c: MASK, n: 3, t: true, z: null } });
  });
  it("errorMessage redacts", () => {
    assert.equal(errorMessage(new Error(`boat 401: bad key ${GHP}`)), `boat 401: bad key ${MASK}`);
    assert.equal(errorMessage("https://a:b@h.example"), "https://h.example");
  });
});

describe("redact: credential shapes (auth hardening)", () => {
  const BOAT = `boat_${"Kx7pQ2".repeat(6)}`;
  const BOX = `box_${"Zz9Yy8".repeat(5)}`;
  const ANT = `sk-ant-api03-${"Ab1_Cd2-".repeat(8)}`;
  const OAT = `sk-ant-oat01-${"Qw3Er4".repeat(10)}`;
  const OAI = `sk-proj-${"Ty5Ui6".repeat(8)}`;
  const OAI_OLD = `sk-${"Op7As8".repeat(8)}`;
  const PAIR = "Xk2P-9fQz-77Lm";

  const masked: [string, string, string][] = [
    ["boat key", `boat 401 for key ${BOAT}`, `boat 401 for key ${MASK}`],
    ["legacy box key", `key=${BOX}`, `key=${MASK}`],
    ["Authorization: Bearer", `Authorization: Bearer ${BOAT}`, `Authorization: ${MASK}`],
    ["Authorization: Bearer opaque", "authorization: Bearer abc.def-ghi_jkl", `authorization: ${MASK}`],
    ["bare Bearer", "sent Bearer abcdefgh12345678 to boat", `sent Bearer ${MASK} to boat`],
    ["Anthropic API key", `x ${ANT} y`, `x ${MASK} y`],
    ["Claude OAuth token", `token ${OAT}`, `token ${MASK}`],
    ["OpenAI project key", OAI, MASK],
    ["OpenAI legacy key", `(${OAI_OLD})`, `(${MASK})`],
    ["CLAUDE_CODE_OAUTH_TOKEN env line", "CLAUDE_CODE_OAUTH_TOKEN=whatever-shape-1", `CLAUDE_CODE_OAUTH_TOKEN=${MASK}`],
    ["quoted env line", "export ANTHROPIC_API_KEY='abc def'", `export ANTHROPIC_API_KEY=${MASK}`],
    ["GH_TOKEN env line", 'GH_TOKEN="abc"', `GH_TOKEN=${MASK}`],
    ["BOAT_API_KEY env line", "BOAT_API_KEY: abc123", `BOAT_API_KEY: ${MASK}`],
    ["custom secret env line", "NODE_ENV=prod DB_PASSWORD=hunter2 NODE_ENV=prod", `NODE_ENV=prod DB_PASSWORD=${MASK}`],
    ["pairing JSON", `{"id":"p_1","credential":"${PAIR}","expiresAt":"2026-12-06T00:00:00Z"}`, `{"id":"p_1","credential":${MASK}`],
    ["pairing JSON (pretty)", `{\n  "pairingCode": "${PAIR}",\n  "label": "t3boat x"\n}`, `{\n  "pairingCode": ${MASK}\n  "label": "t3boat x"\n}`],
    ["pairing URL fragment", `open https://h.example/pair#token=${PAIR}`, `open https://h.example/pair#token=${MASK}`],
    ["pairing URL query", `https://h.example/pair?code=${PAIR}&x=1`, `https://h.example/pair?code=${MASK}&x=1`],
    ["--pairing-code arg", `t3 environment link https://h.example --pairing-code ${PAIR} --access auto`, `t3 environment link https://h.example --pairing-code ${MASK} --access auto`],
    ["--pairing-code= arg", `--pairing-code=${PAIR}`, `--pairing-code=${MASK}`],
  ];
  for (const [name, input, want] of masked) it(`masks ${name}`, () => assert.equal(redact(input), want));

  const keep = [
    "boat_sandbox_configure",
    "boat_sandbox_create failed",
    "sandbox bx_aaaaaaaa is ready",
    "T3BOAT_FORWARD_ENV is set but ignored",
    "Authorization header missing",
    "progress token expired",
    "idempotencyKey reused",
    "sk-short",
  ];
  for (const k of keep) it(`leaves ${JSON.stringify(k)}`, () => assert.equal(redact(k), k));

  it("redactDeep masks values under credential-named keys", () => {
    const v = redactDeep({ credential: "Xk2P-9fQz", nested: { apiKey: "a", accessToken: "b", GH_TOKEN: "c", pairing_code: "d" }, label: "keep", exitCode: 0 });
    assert.deepEqual(v, { credential: MASK, nested: { apiKey: MASK, accessToken: MASK, GH_TOKEN: MASK, pairing_code: MASK }, label: "keep", exitCode: 0 });
  });

  it("redactWith masks literal secrets of unknown shape", () => {
    assert.equal(redactWith(`error: pairing code ${PAIR} was already used`, [PAIR]), `error: pairing code ${MASK} was already used`);
  });

  it("redactedText covers strings and values", () => {
    assert.equal(redactedText(`k ${BOAT}`), `k ${MASK}`);
    assert.equal(redactedText({ stdout: `CLAUDE_CODE_OAUTH_TOKEN=${OAT}\n` }), JSON.stringify({ stdout: `CLAUDE_CODE_OAUTH_TOKEN=${MASK}\n` }, null, 2));
  });
});

describe("t3local subprocess errors", () => {
  it("never include the pairing code or credential output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3boat-t3local-"));
    const fake = join(dir, "t3");
    // A fake `t3` that echoes its arguments and a pairing payload to stderr, then fails.
    writeFileSync(fake, `#!/bin/sh\necho "refused: $*" >&2\necho '{"credential":"LEAKED-PAIR-1","token":"sk-ant-oat01-${"Q".repeat(30)}"}' >&2\nexit 3\n`);
    chmodSync(fake, 0o755);
    const prev = process.env.T3BOAT_T3_CLI;
    process.env.T3BOAT_T3_CLI = fake;
    try {
      const t3 = new LocalT3();
      const code = "S3cr3tPairCode";
      await assert.rejects(t3.link("https://h.example", code, "auto"), (e: Error) => {
        assert.match(e.message, /`t3 environment link` failed/);
        assert.ok(!e.message.includes(code), e.message);
        assert.ok(!e.message.includes("LEAKED-PAIR-1"), e.message);
        assert.ok(!e.message.includes("QQQQQQQQQQ"), e.message);
        return true;
      });
      assert.deepEqual(secretArgs(["environment", "link", "u", "--pairing-code", code, "--token=abc"]), [code, "abc"]);
    } finally {
      if (prev === undefined) delete process.env.T3BOAT_T3_CLI;
      else process.env.T3BOAT_T3_CLI = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("redact: assignment values (QA round 2)", () => {
  const cases: [string, string, string][] = [
    ["backslash in an unquoted value", String.raw`DB_PASSWORD=abc\def`, `DB_PASSWORD=${MASK}`],
    ["escaped space", String.raw`DB_PASSWORD=abc\ def tail`, `DB_PASSWORD=${MASK}`],
    ["trailing backslash", "DB_PASSWORD=abc\\", `DB_PASSWORD=${MASK}`],
    ["double-quoted with escapes", String.raw`DB_PASSWORD="a\"b\\c d" next`, `DB_PASSWORD=${MASK}`],
    ["single-quoted with spaces", "API_KEY='a b c' next", `API_KEY=${MASK}`],
    ["unterminated quote runs to end of line", 'DB_PASSWORD="abc def\nnext', `DB_PASSWORD=${MASK}\nnext`],
    ["= inside the value", "DB_PASSWORD=a=b=c NODE_ENV=prod", `DB_PASSWORD=${MASK}`],
    ["commas and semicolons", "DB_PASSWORD=a,b;c end", `DB_PASSWORD=${MASK}`],
    ["JSON-escaped quotes", String.raw`"x": "GH_TOKEN=\"abc\" y"`, String.raw`"x": "GH_TOKEN=***`],
    ["JSON value with escapes", String.raw`{"password":"a\"b\\c"}`, `{"password":${MASK}`],
  ];
  for (const [name, input, want] of cases) it(`masks ${name}`, () => assert.equal(redact(input), want));
});

describe("redact: email addresses", () => {
  it("masks emails in upstream error text", () => {
    assert.equal(redact("boat 403: account owner@example.com may not do this"), `boat 403: account ${MASK} may not do this`);
    assert.equal(redact("<first.last+tag@mail.example.co.uk>"), `<${MASK}>`);
  });
  for (const k of ["git@github.com:natedog23z/t3boat.git", "deploy@github.com:acme/x.git", "ssh://github.com/a/b", "a@b"]) {
    it(`leaves ${JSON.stringify(k)}`, () => assert.equal(redact(k), k));
  }
});

describe("redact: linear time", () => {
  const N = 256 * 1024;
  const rep = (s: string) => s.repeat(Math.ceil(N / s.length)).slice(0, N);
  const rand = (n: number) => Array.from({ length: n }, () => String.fromCharCode(32 + Math.floor(Math.random() * 95))).join("");
  const inputs: Record<string, string> = {
    base64: Buffer.from(Array.from({ length: (N * 3) / 4 }, () => Math.floor(Math.random() * 256))).toString("base64"),
    hex: Buffer.from(Array.from({ length: N / 2 }, () => Math.floor(Math.random() * 256))).toString("hex"),
    printable: rand(N),
    letters: rep("a"),
    upper: rep("A"),
    dotted: rep("a."),
    equals: rep("=a"),
    backslashes: rep("\\"),
    quotes: rep('"'),
    envNames: rep("A_TOKEN="),
    jsonKeys: rep('"token": "'),
    scp: rep(" a:b"),
    emails: rep("a.b@c"),
    headers: rep("Authorization: "),
  };
  for (const [name, text] of Object.entries(inputs)) {
    it(`256 KiB of ${name} in under 500 ms`, () => {
      const t = performance.now();
      redact(text);
      redactedText({ stdout: text });
      const ms = performance.now() - t;
      assert.ok(ms < 500, `${name}: ${ms.toFixed(0)} ms`);
    });
  }
});

describe("redact: credential assignments are masked to the end of the line (QA round 3)", () => {
  const cases: [string, string, string][] = [
    ["apostrophe", "DB_PASSWORD=it's-secret", `DB_PASSWORD=${MASK}`],
    ["space", "DB_PASSWORD=two words", `DB_PASSWORD=${MASK}`],
    ["quotes and backslash mix", String.raw`API_KEY="a'b" 'c"d' e\f`, `API_KEY=${MASK}`],
    ["trailing comment", "GH_TOKEN=abc # set by ci", `GH_TOKEN=${MASK}`],
    ["PASSWORD=a b' c", "PASSWORD=a b' c", `PASSWORD=${MASK}`],
    ["lower-case name with =", "db_password=x y", `db_password=${MASK}`],
    ["YAML key at line start", "  password: hunter2 tail", `  password: ${MASK}`],
    ["header name", "X-Api-Key: abc def", `X-Api-Key: ${MASK}`],
    ["JSON key", '{"session": "a b", "x": 1}', `{"session": ${MASK}`],
    ["only that line", "SESSION_ID=a b\nnext line", "SESSION_ID=***\nnext line"],
    ["HTTP_AUTHORIZATION", "HTTP_AUTHORIZATION=Basic dXNlcjpwYXNz", `HTTP_AUTHORIZATION=${MASK}`],
    ["COOKIE", "COOKIE=sid=abc; theme=dark", `COOKIE=${MASK}`],
  ];
  for (const [name, input, want] of cases) it(`masks ${name}`, () => assert.equal(redact(input.replace(/\\n/g, "\n")), want.replace(/\\n/g, "\n")));

  it("PASSWORD=a b' c leaves neither b nor c", () => {
    const out = redact("PASSWORD=a b' c");
    assert.ok(!/\bb\b/.test(out.slice("PASSWORD=".length)) && !out.includes(" c"), out);
  });

  it("leaves neutral assignments and prose", () => {
    for (const k of ["NODE_ENV=prod", "status: ok", "see https://example.com/a?x=1", "tests: 5 failed"]) assert.equal(redact(k), k);
  });
});

describe("redact: HTTP auth schemes", () => {
  const masked: [string, string][] = [
    ["Basic dXNlcjpwYXNz", `Basic ${MASK}`],
    ["got Bearer abcdefgh12345678 back", `got Bearer ${MASK} back`],
    ["Token AbCdEfGhIjKl", `Token ${MASK}`],
    ["Negotiate YIIGhgYJKoZIhvcSAQICAQ==", `Negotiate ${MASK}`],
    ['Digest username="u", response="abc"', `Digest ${MASK}`],
  ];
  for (const [input, want] of masked) it(`masks ${JSON.stringify(input)}`, () => assert.equal(redact(input), want));
  for (const k of ["token expired", "Basic authentication is off", "the bearer of bad news"]) {
    it(`leaves ${JSON.stringify(k)}`, () => assert.equal(redact(k), k));
  }
  it("looksLikeSecret: any value starting with an auth scheme", async () => {
    const { looksLikeSecret } = await import("../src/redact.ts");
    for (const v of ["Basic dXNlcjpwYXNz", "bearer x", "Digest a=b", "Token t", "negotiate abc"]) assert.equal(looksLikeSecret(v), true, v);
    assert.equal(looksLikeSecret("basically fine"), false);
  });
});

describe("redact: QA round 4", async () => {
  const { PEM_BODY, PW, ROUND4_KEPT, ROUND4_SECRETS, ROUND4_STDOUT } = await import("./helpers/round4.ts");

  it("an empty credential assignment never swallows the next line", () => {
    assert.equal(redact("DB_PASSWORD=\nserver healthy"), "DB_PASSWORD=\nserver healthy");
    assert.equal(redact("DB_PASSWORD=\r\nnext"), "DB_PASSWORD=\r\nnext");
    assert.equal(redact("A_TOKEN=x\r\nnext"), `A_TOKEN=${MASK}\r\nnext`);
  });

  it("redactedText of an exec-shaped result is valid JSON with later lines intact", () => {
    const out = redactedText({ ok: true, exitCode: 0, stdout: ROUND4_STDOUT, stderr: "" });
    const parsed = JSON.parse(out);
    for (const s of ROUND4_SECRETS) assert.ok(!out.includes(s), `leaked ${s}: ${out}`);
    const lines = parsed.stdout.split("\n");
    for (const k of ROUND4_KEPT) assert.ok(lines.includes(k), `lost ${k}: ${parsed.stdout}`);
    assert.equal(parsed.exitCode, 0);
  });

  const labels: [string, string][] = [
    [`2026-12-06 INFO password: ${PW}`, `2026-12-06 INFO password: ${MASK}`],
    [`[app] Secret = x${PW}`, `[app] Secret = ${MASK}`],
    [`token: abc`, `token: ${MASK}`],
    [`Api_Key=${PW} more`, `Api_Key=${MASK}`],
    [`log line passwd:${PW}\nnext`, `log line passwd:${MASK}\nnext`],
  ];
  for (const [input, want] of labels) it(`masks ${JSON.stringify(input)}`, () => assert.equal(redact(input), want));
  for (const k of ["status: ok", "token expired", "boat 401 unauthorized: try again", "tests passed: 5", "see https://x.example/token"]) {
    it(`leaves ${JSON.stringify(k)}`, () => assert.equal(redact(k), k));
  }

  it("PEM private keys: BEGIN through END, body included", () => {
    const pem = ["-----BEGIN RSA PRIVATE KEY-----", ...PEM_BODY, "-----END RSA PRIVATE KEY-----"].join("\n");
    assert.equal(redact(`before\n${pem}\nafter`), `before\n${MASK}\nafter`);
    const plain = ["-----BEGIN PRIVATE KEY-----", ...PEM_BODY, "-----END PRIVATE KEY-----"].join("\n");
    assert.equal(redact(`${plain}\nmid\n${plain}`), `${MASK}\nmid\n${MASK}`);
    assert.equal(redact(`x\n-----BEGIN OPENSSH PRIVATE KEY-----\n${PEM_BODY[0]}\nno end`), `x\n${MASK}`);
    const cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    assert.equal(redact(cert), cert);
  });

  it("a value that merely starts with *** is still masked", () => {
    assert.equal(redact(`API_PASSWORD=***tail-${PW}`), `API_PASSWORD=${MASK}`);
    assert.equal(redact(`API_PASSWORD=${MASK}`), `API_PASSWORD=${MASK}`);
  });

  it("stays linear on adversarial PEM and label input (256 KiB < 500 ms each)", () => {
    const rep = (s: string) => s.repeat(Math.ceil(262144 / s.length));
    for (const input of [rep("-----BEGIN "), rep("-----BEGIN RSA PRIVATE KEY-----\n"), rep("-----BEGIN A B C D E F "), rep("x password: \n"), rep("password:a ")]) {
      const t = performance.now();
      redact(input);
      const ms = performance.now() - t;
      assert.ok(ms < 500, `${JSON.stringify(input.slice(0, 24))}: ${ms} ms`);
    }
  });
});

describe("redact: QA round 5", () => {
  const PW5 = "Zq9Xw8hunter2";
  for (const [input, want] of [
    [`password://${PW5}`, `password:${MASK}`],
    [`db_password: //${PW5} rest`, `db_password: ${MASK}`],
    [`[app] Secret://${PW5}\nnext`, `[app] Secret:${MASK}\nnext`],
  ] as const) {
    it(`masks a credential value starting with // (${JSON.stringify(input.slice(0, 14))})`, () => assert.equal(redact(input), want));
  }

  it("ordinary URLs are unchanged", () => {
    for (const u of ["https://github.com/natedog23z/t3boat.git", "git@github.com:natedog23z/t3boat.git", "ssh://github.com/a/b.git", "see https://example.com/a?x=1"]) {
      assert.equal(redact(u), u);
    }
    // URL userinfo (including x-access-token) is stripped as before; the bare form keeps its masked shape.
    assert.equal(redact(`https://x-access-token:${PW5}@github.com/a/b.git`), "https://github.com/a/b.git");
    assert.equal(redact(`x-access-token:${PW5}@github.com`), `x-access-token:${MASK}@github.com`);
  });

  it("an empty Authorization header never touches the next line", () => {
    assert.equal(redact("Authorization:\nHTTP/1.1 200 OK"), "Authorization:\nHTTP/1.1 200 OK");
    assert.equal(redact("Authorization: \r\nstatus: ok"), "Authorization: \r\nstatus: ok");
    // A bare scheme is the value on its own line; the next line is untouched.
    assert.equal(redact("Authorization: Bearer\nabcdefgh12345678"), `Authorization: ${MASK}\nabcdefgh12345678`);
    assert.equal(redact(`Authorization: Bearer ${PW5}\nnext`), `Authorization: ${MASK}\nnext`);
    assert.equal(redact("Bearer\nabcdefgh12345678"), "Bearer\nabcdefgh12345678");
  });

  it("redactedText of the exec fixture still parses with every kept line intact", async () => {
    const { ROUND4_KEPT, ROUND4_SECRETS, ROUND4_STDOUT } = await import("./helpers/round4.ts");
    const out = redactedText({ ok: true, exitCode: 0, stdout: ROUND4_STDOUT });
    const lines = JSON.parse(out).stdout.split("\n");
    for (const k of ROUND4_KEPT) assert.ok(lines.includes(k), `lost ${k}`);
    for (const s of ROUND4_SECRETS) assert.ok(!out.includes(s), `leaked ${s}`);
  });
});

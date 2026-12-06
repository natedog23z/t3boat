// No local credential forwarding: T3BOAT_FORWARD_ENV is ignored (one warning, name only), credential-like
// env keys are rejected before any VM exists, and CLAUDE_CODE_OAUTH_TOKEN never reaches the VM.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { assertNoCredentialEnv, isCredentialEnvKey } from "../src/guards.ts";
import { FORWARD_ENV_WARNING, SandboxManager } from "../src/sandboxes.ts";
import { FakeBoat, FakeT3, tempStateDir } from "./helpers/fake-boat.ts";

const OAUTH = `sk-ant-oat01-${"Zq9".repeat(20)}`;
const ANTHROPIC = `sk-ant-api03-${"Ab1".repeat(20)}`;
const GH = `ghp_${"A1b2C3d4".repeat(5)}`;

let state: ReturnType<typeof tempStateDir>;
beforeEach(() => {
  state = tempStateDir();
});
afterEach(() => state.cleanup());

function setup(env: NodeJS.ProcessEnv = {}) {
  const boat = new FakeBoat();
  const warnings: string[] = [];
  const manager = new SandboxManager(boat, {
    t3: new FakeT3(),
    stateDir: state.dir,
    env: { T3BOAT_T3_VERSION: "0.0.0-test", ...env },
    warn: (m) => warnings.push(m),
  });
  return { boat, manager, warnings };
}

/** Everything sent to the fake boat (create bodies, written files, commands) as one string. */
const sentToBoat = (boat: FakeBoat) => JSON.stringify(boat.calls);
const envFileWrites = (boat: FakeBoat) => boat.calls.filter((c) => c.method === "writeFile" && String(c.args[1]).endsWith("/env"));

describe("T3BOAT_FORWARD_ENV", () => {
  it("is ignored: no listed var reaches boat, and one warning names only the variable", async () => {
    const { boat, manager, warnings } = setup({
      T3BOAT_FORWARD_ENV: "CLAUDE_CODE_OAUTH_TOKEN,GH_TOKEN,FOO",
      CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
      GH_TOKEN: GH,
      FOO: "plain-value-xyz",
    });
    assert.deepEqual(warnings, [FORWARD_ENV_WARNING]);
    for (const w of warnings) {
      assert.ok(!w.includes(OAUTH) && !w.includes(GH) && !w.includes("plain-value-xyz"));
      assert.match(w, /T3BOAT_FORWARD_ENV is set but ignored/);
      assert.match(w, /AI credentials proxy/);
    }
    const s = await manager.create({ name: "t" });
    assert.equal(s.phase, "ready");
    assert.equal(boat.created[0]!.env, undefined);
    assert.deepEqual(envFileWrites(boat), []);
    const sent = sentToBoat(boat);
    for (const secret of [OAUTH, GH, "plain-value-xyz"]) assert.ok(!sent.includes(secret), "forwarded value reached boat");
  });

  it("warns once per manager, not per create", async () => {
    const { manager, warnings } = setup({ T3BOAT_FORWARD_ENV: "" });
    await manager.create({ name: "a" });
    await manager.create({ name: "b" });
    assert.equal(warnings.length, 1);
  });

  it("no warning when unset", () => {
    assert.deepEqual(setup().warnings, []);
  });
});

describe("credential-like env keys", () => {
  const bad = [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "CODEX_AUTH",
    "CODEX_API_KEY",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "BOAT_API_KEY",
    "NPM_TOKEN",
    "MY_SECRET",
    "DB_PASSWORD",
    "STRIPE_KEY",
    "aws_secret_access_key",
    "github_token",
  ];
  for (const k of bad) it(`${k} is credential-like`, () => assert.equal(isCredentialEnvKey(k), true));
  for (const k of ["FOO", "NODE_ENV", "PATH_PREFIX", "KEYBOARD", "LOG_LEVEL"]) {
    it(`${k} is not`, () => assert.equal(isCredentialEnvKey(k), false));
  }

  it("assertNoCredentialEnv names keys, never values", () => {
    assert.throws(
      () => assertNoCredentialEnv({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH, FOO: "x" }),
      (e: Error) => /CLAUDE_CODE_OAUTH_TOKEN/.test(e.message) && !e.message.includes(OAUTH) && /AI credentials proxy/.test(e.message),
    );
  });

  it("create rejects them before any boat call", async () => {
    const { boat, manager } = setup();
    await assert.rejects(
      manager.create({ name: "t", env: { CLAUDE_CODE_OAUTH_TOKEN: OAUTH, ANTHROPIC_API_KEY: ANTHROPIC } }),
      (e: Error) => /must not carry credentials/.test(e.message) && !e.message.includes(OAUTH) && !e.message.includes(ANTHROPIC),
    );
    assert.deepEqual(boat.calls, []);
  });

  it("plain env still reaches the VM env file, never CLAUDE_CODE_OAUTH_TOKEN", async () => {
    const { boat, manager } = setup({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH });
    await manager.create({ name: "t", env: { FOO: "bar" } });
    const writes = envFileWrites(boat);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.args[2], "FOO='bar'\n");
    assert.deepEqual(boat.created[0]!.env, { FOO: "bar" });
    const sent = sentToBoat(boat);
    assert.ok(!sent.includes("CLAUDE_CODE_OAUTH_TOKEN"));
    assert.ok(!sent.includes(OAUTH));
  });
});

describe("park-gc outputs are redacted", () => {
  it("UNKNOWN warnings and GC logs never carry boat keys, AI keys or pairing credentials", async () => {
    const { manager } = setup();
    const s = await manager.create({ name: "t" });
    manager.update(s, { sawThread: true, lastBusyAt: new Date(Date.now() - 600 * 60_000).toISOString() });
    const BOAT_KEY = `boat_${"Rt5Yu6".repeat(6)}`;
    const leak = `boom ${OAUTH} ${BOAT_KEY} {"credential":"PAIR-123456"} GH_TOKEN=${GH}`;
    const fb = manager.boat as FakeBoat;
    fb.listResult[s.sandboxId] = { exitCode: 1, stdout: "", stderr: leak };
    fb.info[s.sandboxId] = { archiveAfter: new Date(Date.now() + 5 * 60_000).toISOString() };
    const logs: string[] = [];
    await manager.reap((m) => logs.push(m));
    await manager.gc((m) => logs.push(m), { force: true });
    assert.ok(logs.length > 0);
    const all = logs.join("\n");
    for (const secret of [OAUTH, BOAT_KEY, "PAIR-123456", GH]) assert.ok(!all.includes(secret), all);
  });
});

describe("secret-shaped env values (any name)", () => {
  const BOAT_KEY = `boat_${"Wq2Er3".repeat(6)}`;
  const values: [string, string][] = [
    ["Claude OAuth token", OAUTH],
    ["Anthropic key", ANTHROPIC],
    ["OpenAI key", `sk-proj-${"Ty5Ui6".repeat(8)}`],
    ["GitHub token", GH],
    ["boat key", BOAT_KEY],
    ["Bearer value", "Bearer abcdefgh12345678"],
    ["pairing credential JSON", '{"credential":"Xk2P-9fQz-77Lm"}'],
    ["URL with credentials", "https://user:pw@example.com/x"],
  ];
  for (const [what, value] of values) {
    it(`a ${what} under FOO is rejected before any boat call`, async () => {
      const { boat, manager } = setup();
      await assert.rejects(
        manager.create({ name: "t", env: { FOO: value } }),
        (e: Error) => /secret-shaped values under: FOO/.test(e.message) && !e.message.includes(value),
      );
      assert.deepEqual(boat.calls, []);
      assert.ok(!sentToBoat(boat).includes(value));
    });
  }

  it("never reaches the create payload or the VM env file", async () => {
    const { boat, manager } = setup();
    await assert.rejects(manager.create({ name: "t", env: { FOO: OAUTH, BAR: "fine" } }));
    assert.equal(boat.created.length, 0);
    assert.deepEqual(envFileWrites(boat), []);
    assert.ok(!sentToBoat(boat).includes(OAUTH));
  });

  it("rejects names that are not shell identifiers, and non-string values", async () => {
    const { boat, manager } = setup();
    await assert.rejects(manager.create({ name: "t", env: { "A B": "x" } }), /shell identifiers/);
    await assert.rejects(manager.create({ name: "t", env: { "X$(id)": "x" } }), /shell identifiers/);
    await assert.rejects(manager.create({ name: "t", env: { FOO: 1 as unknown as string } }), /values must be strings/);
    assert.deepEqual(boat.calls, []);
  });

  it("isCredentialEnvEntry checks names and values", async () => {
    const { isCredentialEnvEntry } = await import("../src/guards.ts");
    assert.equal(isCredentialEnvEntry("FOO", OAUTH), true);
    assert.equal(isCredentialEnvEntry("GH_TOKEN", "x"), true);
    assert.equal(isCredentialEnvEntry("FOO", "bar"), false);
    assert.equal(isCredentialEnvEntry("FOO", "someone@example.com"), false);
  });
});

describe("auth-scheme credentials in env (QA round 3)", () => {
  const BASIC = "Basic dXNlcjpwYXNz";
  for (const k of ["HTTP_AUTHORIZATION", "MY_AUTH", "DB_CREDENTIAL", "SESSION_COOKIE", "user_session", "PRIVATE_URL", "TLS_CERT", "PASSPHRASE", "SMTP_PASS"]) {
    it(`${k} is credential-like (substring rule)`, () => assert.equal(isCredentialEnvKey(k), true));
  }

  for (const [what, env] of [
    ["HTTP_AUTHORIZATION=Basic …", { HTTP_AUTHORIZATION: BASIC }],
    ["a Basic value under a neutral name", { FOO: BASIC }],
    ["a lower-case bearer value under a neutral name", { UPSTREAM: "bearer abc" }],
    ["a Digest value", { FOO: 'Digest username="u"' }],
  ] as const) {
    it(`${what} is rejected and never reaches the payload or the env file`, async () => {
      const { boat, manager } = setup();
      await assert.rejects(manager.create({ name: "t", env: { ...env, PLAIN: "ok" } }), (e: Error) => {
        assert.match(e.message, /env must not carry credentials/);
        assert.ok(!e.message.includes("dXNlcjpwYXNz") && !e.message.includes("abc"), e.message);
        return true;
      });
      assert.deepEqual(boat.calls, []);
      assert.equal(boat.created.length, 0);
      assert.deepEqual(envFileWrites(boat), []);
      assert.ok(!sentToBoat(boat).includes("dXNlcjpwYXNz"));
    });
  }
});

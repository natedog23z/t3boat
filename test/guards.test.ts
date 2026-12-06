import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_SIZE,
  REF_RE,
  allowedOwners,
  assertRepoAllowed,
  assertSizeAllowed,
  isValidRef,
  isValidSha,
  maxSize,
  parseGitHubRepo,
  displayRepo,
  redactRepo,
  repoLabel,
  stripUrlCredentials,
  validateCreateInput,
} from "../src/guards.ts";

const SHA = "a".repeat(40);

describe("ref validation", () => {
  const good = ["main", "feature/x-1", "v1.2.3", "release/2026.12", "slice/t3boat-commit-guard", SHA, "A_b.c", "x".repeat(200)];
  const bad = [
    "",
    "--upload-pack=x",
    "-x",
    "/abs",
    "a..b",
    "foo.lock",
    "has space",
    ";rm -rf /",
    "x;rm -rf",
    "a//b",
    "a@{1}",
    "trailing/",
    "trailing.",
    "$(id)",
    "`id`",
    "a\nb",
    "ref'quote",
    "x".repeat(201),
  ];
  for (const r of good) it(`accepts ${JSON.stringify(r.slice(0, 40))}`, () => assert.equal(isValidRef(r), true));
  for (const r of bad) it(`rejects ${JSON.stringify(r.slice(0, 40))}`, () => assert.equal(isValidRef(r), false));
  it("exports the regex", () => assert.ok(REF_RE instanceof RegExp));
});

describe("sha validation", () => {
  it("accepts 40 hex", () => assert.equal(isValidSha("0123456789abcdefABCDEF0123456789abcdef01"), true));
  it("rejects short, long and non-hex", () => {
    for (const s of ["abc", "a".repeat(39), "a".repeat(41), "g".repeat(40), `${"a".repeat(39)} `]) assert.equal(isValidSha(s), false);
  });
});

describe("GitHub URL parsing", () => {
  const cases: [string, string, string][] = [
    ["https://github.com/natedog23z/t3boat.git", "natedog23z", "t3boat"],
    ["https://github.com/natedog23z/t3boat", "natedog23z", "t3boat"],
    ["https://github.com/NateDog23z/t3boat/", "NateDog23z", "t3boat"],
    ["git@github.com:natedog23z/t3boat.git", "natedog23z", "t3boat"],
    ["git@github.com:natedog23z/t3boat", "natedog23z", "t3boat"],
    ["ssh://git@github.com/natedog23z/t3.boat.git", "natedog23z", "t3.boat"],
  ];
  for (const [url, owner, name] of cases) {
    it(`parses ${url}`, () => assert.deepEqual(parseGitHubRepo(url), { owner, name }));
  }
  for (const url of [
    "https://gitlab.com/natedog23z/t3boat.git",
    "https://github.com.evil.com/natedog23z/t3boat",
    "https://evil.com/github.com/natedog23z/t3boat",
    "git@evil.com:natedog23z/t3boat.git",
    "http://github.com/natedog23z/t3boat",
    "https://github.com/natedog23z",
    "https://github.com/natedog23z/t3boat/tree/main",
    "/local/path/repo",
    "file:///tmp/repo",
    "natedog23z/t3boat",
    "--upload-pack=x",
    "https://user:pass@github.com/natedog23z/t3boat.git",
    "https://ghp_token123@github.com/natedog23z/t3boat.git",
    "https://x-access-token:abc@github.com/natedog23z/t3boat",
    "ssh://deploy@github.com/natedog23z/t3boat.git",
    "ssh://git:secret@github.com/natedog23z/t3boat.git",
    "deploy@github.com:natedog23z/t3boat.git",
  ]) {
    it(`does not parse ${url}`, () => assert.equal(parseGitHubRepo(url), undefined));
  }
});

describe("owner allowlist", () => {
  it("defaults to natedog23z", () => {
    assert.deepEqual(allowedOwners({}), ["natedog23z"]);
    assert.doesNotThrow(() => assertRepoAllowed("https://github.com/natedog23z/t3boat.git", {}));
    assert.doesNotThrow(() => assertRepoAllowed("git@github.com:NATEDOG23Z/t3boat.git", {}));
    assert.throws(() => assertRepoAllowed("https://github.com/trevize-dev/t3boat.git", {}), /not allowed/);
  });
  it("is configurable via T3BOAT_ALLOWED_OWNERS, case-insensitive", () => {
    const env = { T3BOAT_ALLOWED_OWNERS: " Trevize-Dev , acme ,," };
    assert.deepEqual(allowedOwners(env), ["trevize-dev", "acme"]);
    assert.doesNotThrow(() => assertRepoAllowed("git@github.com:trevize-dev/t3boat.git", env));
    assert.doesNotThrow(() => assertRepoAllowed("https://github.com/ACME/x", env));
    assert.throws(() => assertRepoAllowed("https://github.com/natedog23z/t3boat", env), /not allowed/);
  });
  it("rejects non-GitHub and unparseable URLs", () => {
    assert.throws(() => assertRepoAllowed("https://gitlab.com/natedog23z/t3boat.git", {}), /not a credential-free GitHub/);
    assert.throws(() => assertRepoAllowed("/tmp/natedog23z/repo", {}), /not a credential-free GitHub/);
  });
});

describe("credentials in URLs", () => {
  it("rejects userinfo and never echoes the URL", () => {
    for (const url of ["https://user:s3cr3t@github.com/natedog23z/t3boat.git", "https://s3cr3t@github.com/natedog23z/t3boat.git"]) {
      assert.throws(
        () => assertRepoAllowed(url, {}),
        (e: Error) => /credential-free/.test(e.message) && !e.message.includes("s3cr3t") && !e.message.includes(url),
      );
    }
  });
  it("labels and redacts as owner/name", () => {
    const url = "git@github.com:natedog23z/t3boat.git";
    assert.equal(repoLabel(url), "natedog23z/t3boat");
    assert.equal(repoLabel("https://u:p@evil/x"), "<repo>");
    assert.equal(redactRepo(`fatal: '${url}' not found; ${url}`, url), "fatal: 'natedog23z/t3boat' not found; natedog23z/t3boat");
  });
});

describe("stored repo sanitising", () => {
  it("displayRepo", () => {
    assert.equal(displayRepo("https://user:tok@github.com/natedog23z/x.git"), "natedog23z/x");
    assert.equal(displayRepo("https://tok@github.com/natedog23z/x"), "natedog23z/x");
    assert.equal(displayRepo("ssh://deploy:pw@github.com/natedog23z/x.git"), "natedog23z/x");
    assert.equal(displayRepo("deploy@github.com:natedog23z/x.git"), "natedog23z/x");
    assert.equal(displayRepo("git@github.com:natedog23z/x.git"), "natedog23z/x");
    assert.equal(displayRepo("natedog23z/x"), "natedog23z/x");
    assert.equal(displayRepo("https://a:b@example.com/p/q"), "https://example.com/p/q");
  });
  it("stripUrlCredentials", () => {
    assert.equal(stripUrlCredentials("fatal: 'https://u:t@github.com/a/b' x https://t@h/y"), "fatal: 'https://github.com/a/b' x https://h/y");
  });
});

describe("size cap", () => {
  it("defaults to small", () => {
    assert.equal(maxSize({}), "small");
    assert.doesNotThrow(() => assertSizeAllowed(undefined, {}));
    assert.equal(DEFAULT_SIZE, "small");
    assert.doesNotThrow(() => assertSizeAllowed("small", {}));
    assert.throws(() => assertSizeAllowed("medium", {}), /exceeds the cap small/);
    assert.throws(() => assertSizeAllowed("large", {}), /exceeds the cap/);
  });
  it("honours T3BOAT_MAX_SIZE", () => {
    const env = { T3BOAT_MAX_SIZE: "Medium" };
    assert.doesNotThrow(() => assertSizeAllowed("medium", env));
    assert.throws(() => assertSizeAllowed("large", env), /exceeds the cap medium/);
    assert.doesNotThrow(() => assertSizeAllowed("large", { T3BOAT_MAX_SIZE: "large" }));
  });
  it("rejects unknown sizes and bad config", () => {
    assert.throws(() => assertSizeAllowed("huge", { T3BOAT_MAX_SIZE: "large" }), /must be one of/);
    assert.throws(() => maxSize({ T3BOAT_MAX_SIZE: "xl" }), /T3BOAT_MAX_SIZE/);
  });
});

describe("validateCreateInput", () => {
  const repo = "https://github.com/natedog23z/t3boat.git";
  it("accepts a valid request", () => assert.doesNotThrow(() => validateCreateInput({ repo, ref: "main", expectedSha: SHA }, {})));
  it("needs a repo for ref/expectedSha", () => assert.throws(() => validateCreateInput({ ref: "main" }, {}), /need a repo/));
  it("rejects a bad expectedSha", () => assert.throws(() => validateCreateInput({ repo, expectedSha: "main" }, {}), /expectedSha/));
});

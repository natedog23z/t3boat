import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MASK, errorMessage, redact, redactDeep } from "../src/redact.ts";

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
    [`Authorization: token ${GHP}`, `Authorization: token ${MASK}`],
    [`pat=${PAT} end`, `pat=${MASK} end`],
    ["gho_abcdefghijklmnopqrstuvwx ghs_abcdefghijklmnopqrstuvwx ghu_abcdefghijklmnopqrstuvwx", `${MASK} ${MASK} ${MASK}`],
  ];
  for (const [input, want] of strip) it(`redacts ${JSON.stringify(input.slice(0, 50))}`, () => assert.equal(redact(input), want));

  const keep = [
    "git@github.com:natedog23z/t3boat.git",
    "https://github.com/natedog23z/t3boat.git",
    "mail me at someone@example.com",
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

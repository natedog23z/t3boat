// Runs the real projectSetupCommand shell against local git repos (no network) to prove
// how refs resolve on disk: a tracked path can never pass as a ref, reused dirs are checked, etc.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseGuardFailure, parseHeadSha, projectSetupCommand } from "../src/bootstrap.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t3boat-test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "t3boat-test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

let root: string;
let home: string;
let origin: string;
let other: string;
const c: Record<string, string> = {};
let n = 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Runs the setup command minus the final `t3 project add` (not installed here). */
function run(repo: string, ref?: string, sha?: string, dir = join(root, `ws${++n}`)) {
  const cmd = projectSetupCommand(repo, ref, dir, sha).replace(/ && \{ t3 project add .*$/, "");
  const r = spawnSync("bash", ["-c", cmd], { env: { ...gitEnv, HOME: home }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, dir, head: parseHeadSha(r.stdout), guard: parseGuardFailure(r.stdout) };
}

const hasGit = spawnSync("git", ["--version"]).status === 0;

describe("projectSetupCommand on real git", { skip: !hasGit && "git not installed" }, () => {
  before(() => {
    root = mkdtempSync(join(tmpdir(), "t3boat-shell-"));
    home = join(root, "home");
    mkdirSync(home);
    origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "README.md"), "hello\n");
    git(origin, "add", "README.md");
    git(origin, "commit", "-q", "-m", "a");
    c.a = git(origin, "rev-parse", "HEAD");
    git(origin, "tag", "v1");
    git(origin, "checkout", "-q", "-b", "feat");
    writeFileSync(join(origin, "README.md"), "feat\n");
    git(origin, "commit", "-q", "-am", "b");
    c.b = git(origin, "rev-parse", "HEAD");
    git(origin, "checkout", "-q", "main");
    writeFileSync(join(origin, "README.md"), "main 2\n");
    git(origin, "commit", "-q", "-am", "c");
    c.c = git(origin, "rev-parse", "HEAD");
    other = join(root, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    git(other, "commit", "-q", "--allow-empty", "-m", "x");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("no ref: default branch tip", () => {
    const r = run(origin);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.c);
  });

  it("a tracked filename is not accepted as a ref", () => {
    const r = run(origin, "README.md");
    assert.notEqual(r.status, 0);
    assert.equal(r.head, undefined);
    assert.match(r.stderr, /ref not found/);
  });

  it("branch: checked out as a local branch at the remote tip", () => {
    const r = run(origin, "feat");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.b);
    assert.equal(git(r.dir, "symbolic-ref", "--short", "HEAD"), "feat");
  });

  it("tag: detached at the tagged commit", () => {
    const r = run(origin, "v1");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.a);
  });

  it("sha ref on a non-default branch", () => {
    const r = run(origin, c.b);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.b);
  });

  it("ref plus expectedSha ends at expectedSha", () => {
    const r = run(origin, "feat", c.a);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.a);
  });

  it("unknown expectedSha fails without a HEAD line", () => {
    const r = run(origin, undefined, "0".repeat(40));
    assert.notEqual(r.status, 0);
    assert.equal(r.head, undefined);
  });

  it("reuses an existing checkout only when its origin matches", () => {
    const dir = join(root, "reuse");
    const first = run(origin, undefined, undefined, dir);
    assert.equal(first.status, 0, first.stderr);
    const again = run(origin, "feat", undefined, dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.head, c.b);
    const wrong = run(other, undefined, undefined, dir);
    assert.notEqual(wrong.status, 0);
    assert.equal(wrong.guard, "origin-mismatch");
    assert.equal(wrong.head, undefined);
  });

  it("refuses an existing non-git dir", () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    const r = run(origin, undefined, undefined, dir);
    assert.notEqual(r.status, 0);
    assert.equal(r.guard, "origin-mismatch");
  });
});

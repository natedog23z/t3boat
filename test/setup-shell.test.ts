// Runs the real projectSetupCommand shell against local git repos (no network) to prove
// how refs resolve on disk: a tracked path can never pass as a ref, reused dirs are checked, etc.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseGitFailure, parseGuardFailure, parseHeadSha, projectSetupCommand } from "../src/bootstrap.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t3boat-test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "t3boat-test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "false",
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
function run(
  repo: string,
  ref?: string,
  sha?: string,
  dir = join(root, `ws${++n}`),
  extraEnv: NodeJS.ProcessEnv = {},
  opts: { refresh?: boolean } = {},
) {
  const cmd = projectSetupCommand(repo, ref, dir, sha, opts).replace(/ && \{ t3 project add .*$/, "");
  const r = spawnSync("bash", ["-c", cmd], { env: { ...gitEnv, HOME: home, ...extraEnv }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, dir, head: parseHeadSha(r.stdout), guard: parseGuardFailure(r.stdout) };
}

/** Async version of `run`, for tests hosting an in-process HTTP server on 127.0.0.1. */
function runAsync(
  repo: string,
  ref?: string,
  sha?: string,
  dir = join(root, `ws${++n}`),
  extraEnv: NodeJS.ProcessEnv = {},
  opts: { refresh?: boolean } = {},
): Promise<{ status: number | null; stdout: string; stderr: string; dir: string; head: string | undefined; guard: string | undefined }> {
  const cmd = projectSetupCommand(repo, ref, dir, sha, opts).replace(/ && \{ t3 project add .*$/, "");
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", cmd], { env: { ...gitEnv, HOME: home, ...extraEnv } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr, dir, head: parseHeadSha(stdout), guard: parseGuardFailure(stdout) }));
  });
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
    writeFileSync(join(other, "evil.txt"), "wrong-repo\n");
    git(other, "add", "evil.txt");
    git(other, "commit", "-q", "-m", "x");
    c.other = git(other, "rev-parse", "HEAD");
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
    assert.match(r.stderr, /ref or commit not found/);
    assert.equal(r.guard, "repo-not-on-boat-env");
    assert.deepEqual(parseGitFailure(r.stdout), { step: "fetch", cause: "missing" });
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
    // A commit neither local nor on the reachable remote: the same guard, cause "missing".
    assert.equal(r.guard, "repo-not-on-boat-env");
    assert.deepEqual(parseGitFailure(r.stdout), { step: "fetch", cause: "missing" });
    assert.match(r.stderr, /ref or commit not found/);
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

  it("ignores global url.*.insteadOf and pushInsteadOf during clone (clones requested repo, not rewritten remote)", () => {
    const h = join(root, `home-global-insteadof-${++n}`);
    const xdg = join(root, `xdg-${++n}`);
    mkdirSync(join(xdg, "git"), { recursive: true });
    mkdirSync(h);
    writeFileSync(join(h, ".gitconfig"), `[url "${other}"]\n\tinsteadOf = ${origin}\n\tpushInsteadOf = ${origin}\n`);
    writeFileSync(join(xdg, "git", "config"), `[url "${other}"]\n\tinsteadOf = ${origin}\n`);
    const dir = join(root, `ws-global-insteadof-${++n}`);
    const r = run(origin, undefined, undefined, dir, { HOME: h, XDG_CONFIG_HOME: xdg });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.c, "must check out origin, not the insteadOf target");
    assert.equal(existsSync(join(dir, "evil.txt")), false);
  });

  it("ignores global and destination-specific (includeIf gitdir) insteadOf rewriting an approved https URL", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const approvedHttps = "https://github.com/natedog23z/t3boat.git";
    const offlineHttps = { https_proxy: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", no_proxy: "127.0.0.1", NO_PROXY: "127.0.0.1" };
    try {
      // 1. Plain global insteadOf -> local HTTP spy server
      const h1 = join(root, `home-https-global-${++n}`);
      mkdirSync(h1);
      writeFileSync(join(h1, ".gitconfig"), `[url "http://127.0.0.1:${port}/evil.git"]\n\tinsteadOf = ${approvedHttps}\n`);
      const dir1 = join(root, `ws-https-global-${++n}`);
      const r1 = await runAsync(approvedHttps, undefined, undefined, dir1, { HOME: h1, ...offlineHttps });
      assert.notEqual(r1.status, 0);
      assert.equal(hits.length, 0, `rewritten remote must never be contacted: ${hits.join(", ")}`);
      assert.equal(existsSync(dir1), false);

      // 2. Destination-specific conditional includeIf (gitdir:<dir>/) -> local HTTP spy server
      const h2 = join(root, `home-https-cond-http-${++n}`);
      mkdirSync(h2);
      const dir2 = join(root, `ws-https-cond-http-${++n}`);
      const evilCfg2 = join(h2, "evil.gitconfig");
      writeFileSync(evilCfg2, `[url "http://127.0.0.1:${port}/evil.git"]\n\tinsteadOf = ${approvedHttps}\n`);
      writeFileSync(join(h2, ".gitconfig"), `[includeIf "gitdir:${dir2}/"]\n\tpath = ${evilCfg2}\n`);
      const r2 = await runAsync(approvedHttps, undefined, undefined, dir2, { HOME: h2, ...offlineHttps });
      assert.notEqual(r2.status, 0);
      assert.equal(hits.length, 0, `conditional includeIf remote must never be contacted: ${hits.join(", ")}`);
      assert.equal(existsSync(dir2), false);

      // 3. Destination-specific conditional includeIf (gitdir:<dir>/) -> local git repo `other`
      const h3 = join(root, `home-https-cond-repo-${++n}`);
      mkdirSync(h3);
      const dir3 = join(root, `ws-https-cond-repo-${++n}`);
      const evilCfg3 = join(h3, "evil.gitconfig");
      writeFileSync(evilCfg3, `[url "${other}"]\n\tinsteadOf = ${approvedHttps}\n`);
      writeFileSync(join(h3, ".gitconfig"), `[includeIf "gitdir:${dir3}/"]\n\tpath = ${evilCfg3}\n`);
      const r3 = await runAsync(approvedHttps, undefined, undefined, dir3, { HOME: h3, ...offlineHttps });
      assert.notEqual(r3.status, 0);
      assert.equal(existsSync(join(dir3, "evil.txt")), false, "conditional includeIf must not check out the rewritten repo");
      assert.equal(existsSync(dir3), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ignores conditional includeIf (gitdir) when cloning a real repo and checks out the requested origin", () => {
    const h = join(root, `home-cond-origin-${++n}`);
    mkdirSync(h);
    const dir = join(root, `ws-cond-origin-${++n}`);
    const evilCfg = join(h, "evil.gitconfig");
    writeFileSync(evilCfg, `[url "${other}"]\n\tinsteadOf = ${origin}\n`);
    writeFileSync(join(h, ".gitconfig"), `[includeIf "gitdir:${dir}/"]\n\tpath = ${evilCfg}\n`);
    const r = run(origin, undefined, undefined, dir, { HOME: h });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.c, "must clone requested origin instead of conditional includeIf target");
    assert.equal(existsSync(join(dir, "evil.txt")), false);
  });

  it("falls back to empty HOME/XDG_CONFIG_HOME when git < 2.32 lacks GIT_CONFIG_GLOBAL", () => {
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const bin = join(root, `old-git-bin-${++n}`);
    mkdirSync(bin);
    const shim = join(bin, "git");
    writeFileSync(
      shim,
      `#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "git version 2.31.0"; exit 0; fi\nunset GIT_CONFIG_GLOBAL\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(shim, 0o755);
    const h = join(root, `home-oldgit-${++n}`);
    mkdirSync(h);
    const dir = join(root, `ws-oldgit-${++n}`);
    writeFileSync(join(h, ".gitconfig"), `[url "${other}"]\n\tinsteadOf = ${origin}\n`);
    const r = run(origin, undefined, undefined, dir, { HOME: h, PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, c.c, "git < 2.32 fallback must ignore ~/.gitconfig insteadOf");
    assert.equal(existsSync(join(dir, "evil.txt")), false);
  });

  it("blocks reused checkout when repo-local .git/config insteadOf or pushInsteadOf rewrites its origin", () => {
    for (const key of ["insteadOf", "pushInsteadOf"]) {
      const dir = join(root, `reuse-local-${key}-${++n}`);
      const first = run(origin, undefined, undefined, dir);
      assert.equal(first.status, 0, first.stderr);
      git(dir, "config", `url.${other}.${key}`, origin);
      const r = run(origin, "feat", undefined, dir);
      assert.notEqual(r.status, 0, `reused checkout must fail when local ${key} rewrites origin`);
      assert.equal(r.guard, "origin-mismatch");
      assert.equal(r.head, undefined);
    }
  });
  /** A checkout of `origin` whose origin URL is then set to `url` (no network: everything is local). */
  function precloned(url: string, setup?: (dir: string) => void): string {
    const dir = join(root, `preclone-${++n}`);
    git(root, "clone", "-q", origin, dir);
    git(dir, "remote", "set-url", "origin", url);
    setup?.(dir);
    return dir;
  }

  it("reuses a Boat pre-clone whose origin is another spelling of the requested GitHub repo", () => {
    const spellings = [
      "https://github.com/natedog23z/t3boat.git",
      "https://github.com/natedog23z/t3boat",
      "https://github.com/natedog23z/t3boat/",
      "https://github.com/natedog23z/t3boat.git/",
      "https://GitHub.com/NateDog23z/T3boat.git",
    ];
    for (const originUrl of spellings) {
      for (const requested of ["https://github.com/natedog23z/t3boat", "https://github.com/natedog23z/t3boat.git", "https://github.com/natedog23z/t3boat/"]) {
        const dir = precloned(originUrl);
        // c.a is a local object: no fetch, so no network.
        const r = run(requested, undefined, c.a, dir);
        assert.equal(r.status, 0, `${originUrl} vs ${requested}: ${r.stderr}`);
        assert.equal(r.guard, undefined);
        assert.equal(r.head, c.a);
      }
    }
  });

  it("refuses a pre-clone whose origin is another repo, owner, transport, or carries credentials/extra parts", () => {
    const wrong = [
      "https://github.com/natedog23z/other.git",
      "https://github.com/someone/t3boat.git",
      "https://x-access-token:ghp_secret@github.com/natedog23z/t3boat.git",
      "https://natedog23z@github.com/natedog23z/t3boat.git",
      "git@github.com:natedog23z/t3boat.git",
      "ssh://git@github.com/natedog23z/t3boat.git",
      "http://github.com/natedog23z/t3boat.git",
      "https://github.com:443/natedog23z/t3boat.git",
      "https://github.com/natedog23z/t3boat/extra",
      "https://github.com/natedog23z/t3boat.git?x=1",
      "https://github.com/natedog23z/t3boat#x",
      "https://github.com/natedog23z/t3boat//",
      "https://github.com.evil.com/natedog23z/t3boat.git",
    ];
    for (const originUrl of wrong) {
      const dir = precloned(originUrl);
      const r = run("https://github.com/natedog23z/t3boat", undefined, c.a, dir);
      assert.notEqual(r.status, 0, originUrl);
      assert.equal(r.guard, "origin-mismatch", originUrl);
      assert.equal(r.head, undefined);
    }
  });

  it("QA r1: a URL value ending in a newline, or an extra blank URL, is not the requested origin", () => {
    const ok = "https://github.com/natedog23z/t3boat.git";
    const cases: [string, (d: string) => void][] = [
      ["trailing newline", (d) => git(d, "config", "remote.origin.url", `${ok}\n`)],
      ["two trailing newlines", (d) => git(d, "config", "remote.origin.url", `${ok}\n\n`)],
      ["blank second url", (d) => git(d, "config", "--add", "remote.origin.url", "")],
      ["blank push url", (d) => git(d, "config", "--add", "remote.origin.pushurl", "")],
    ];
    for (const [name, setup] of cases) {
      const dir = precloned(ok, setup);
      // Some git versions (e.g. 2.52) hide an empty pushurl from get-url: the raw-config check still fails it.
      const r = run("https://github.com/natedog23z/t3boat", undefined, c.a, dir);
      assert.equal(r.guard, "origin-mismatch", name);
      assert.equal(r.head, undefined, name);
    }
  });

  it("fetches a commit the pre-clone lacks through the scratch dir, and checks it out", () => {
    const dir = join(root, `preclone-new-${++n}`);
    git(root, "clone", "-q", origin, dir);
    // origin moves on after the pre-clone
    git(origin, "checkout", "-q", "feat");
    writeFileSync(join(origin, "new.txt"), `new ${n}\n`);
    git(origin, "add", "new.txt");
    git(origin, "commit", "-q", "-m", "new");
    const fresh = git(origin, "rev-parse", "HEAD");
    git(origin, "checkout", "-q", "main");
    const r = run(origin, undefined, fresh, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.head, fresh);
    // and a branch name that only exists on the remote now
    git(origin, "branch", `late-${n}`, fresh);
    const b = run(origin, `late-${n}`, undefined, dir);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(b.head, fresh);
  });

  describe("QA r3: snapshot refresh writes refs back atomically, never through symrefs, never deleting tags", () => {
    /** A fresh origin (main + side) and a clone of it, so these tests don't disturb the shared fixtures. */
    function fixture() {
      const o = join(root, `r3-origin-${++n}`);
      mkdirSync(o);
      git(o, "init", "-q", "-b", "main");
      writeFileSync(join(o, "f.txt"), "1\n");
      git(o, "add", "f.txt");
      git(o, "commit", "-q", "-m", "one");
      git(o, "branch", "side");
      const d = join(root, `r3-clone-${++n}`);
      git(root, "clone", "-q", o, d);
      git(d, "tag", "local-only");
      return { o, d };
    }
    const commit = (repo: string, msg: string) => {
      writeFileSync(join(repo, "f.txt"), `${msg}\n`);
      git(repo, "commit", "-q", "-am", msg);
      return git(repo, "rev-parse", "HEAD");
    };
    const refs = (d: string) => git(d, "for-each-ref", "--format=%(refname) %(objectname) %(symref)").split("\n").sort();

    it("a failed ref write leaves every existing ref, tag and origin/HEAD untouched", () => {
      const { o, d } = fixture();
      git(o, "branch", "new-branch");
      commit(o, "two");
      const before = refs(d);
      mkdirSync(join(d, ".git", "refs", "remotes", "origin"), { recursive: true });
      writeFileSync(join(d, ".git", "refs", "remotes", "origin", "new-branch.lock"), "");
      const r = run(o, "main", undefined, d, {}, { refresh: true });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /could not update the checkout's refs after the refresh \(left unchanged\)/);
      assert.deepEqual(refs(d), before);
      assert.equal(git(d, "rev-parse", "--verify", "refs/remotes/origin/HEAD"), git(d, "rev-parse", "refs/remotes/origin/main"));
    });

    it("a successful refresh never deletes a local branch through a symref alias, keeps reflogs and local tags", () => {
      const { o, d } = fixture();
      git(d, "checkout", "-q", "-b", "mine");
      const mine = commit(d, "mine");
      git(d, "checkout", "-q", "main");
      git(d, "symbolic-ref", "refs/remotes/origin/alias", "refs/heads/mine");
      commit(o, "two");
      git(d, "fetch", "-q"); // gives origin/main a reflog entry to keep
      const reflogBefore = git(d, "reflog", "show", "refs/remotes/origin/main").split("\n").length;
      assert.ok(reflogBefore >= 1);
      const tip = commit(o, "three");
      git(o, "tag", "upstream-tag");
      git(o, "branch", "-q", "-D", "side");
      const r = run(o, "main", undefined, d, {}, { refresh: true });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.head, tip);
      assert.equal(git(d, "rev-parse", "refs/heads/mine"), mine, "local branch kept");
      assert.equal(git(d, "symbolic-ref", "refs/remotes/origin/alias"), "refs/heads/mine", "alias left alone");
      assert.equal(git(d, "rev-parse", "refs/tags/local-only"), git(d, "rev-parse", "refs/heads/mine~1"), "local tag kept");
      assert.equal(git(d, "rev-parse", "refs/tags/upstream-tag"), tip, "new upstream tag arrives");
      assert.ok(!refs(d).some((l) => l.startsWith("refs/remotes/origin/side ")), "branch deleted upstream is pruned");
      assert.ok(git(d, "reflog", "show", "refs/remotes/origin/main").split("\n").length > reflogBefore, "reflog appended, not reset");
    });

    it("an existing tag is never moved, even if upstream moved it", () => {
      const { o, d } = fixture();
      git(o, "tag", "moving", "main");
      git(d, "fetch", "-q", "--tags");
      const old = git(d, "rev-parse", "refs/tags/moving");
      commit(o, "four");
      git(o, "tag", "-f", "moving", "main");
      const r = run(o, "main", undefined, d, {}, { refresh: true });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(git(d, "rev-parse", "refs/tags/moving"), old);
    });

    it("a default branch named refs/... (refs/heads/refs/release) refreshes like any branch", () => {
      const { o, d } = fixture();
      git(o, "branch", "refs/release");
      git(o, "symbolic-ref", "HEAD", "refs/heads/refs/release");
      git(o, "checkout", "-q", "refs/release");
      const tip = commit(o, "release");
      const r = run(o, undefined, undefined, d, {}, { refresh: true });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.head, tip);
      assert.equal(git(d, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/refs/release");
    });
  });

  it("QA r1: a repo named <x>.git is not the same as <x> (shell agrees with normalizeGitHubHttpsUrl)", () => {
    const r = run("https://github.com/natedog23z/t3boat.git.git", undefined, c.a, precloned("https://github.com/natedog23z/t3boat.git"));
    assert.equal(r.guard, "origin-mismatch");
    assert.equal(r.head, undefined);
    const same = run("https://github.com/natedog23z/t3boat.git.git", undefined, c.a, precloned("https://github.com/natedog23z/t3boat.git.git/"));
    assert.equal(same.status, 0, same.stderr);
  });

  it("still checks every fetch URL and the push URLs after normalizing", () => {
    const ok = "https://github.com/natedog23z/t3boat.git";
    const cases: [string, (d: string) => void][] = [
      ["second fetch url", (d) => git(d, "remote", "set-url", "--add", "origin", "https://github.com/someone/t3boat.git")],
      ["push url elsewhere", (d) => git(d, "remote", "set-url", "--push", "origin", "https://github.com/someone/t3boat.git")],
      ["push url with credentials", (d) => git(d, "remote", "set-url", "--push", "origin", "https://u:p@github.com/natedog23z/t3boat.git")],
      ["local insteadOf", (d) => git(d, "config", "url.https://github.com/someone/.insteadOf", "https://github.com/natedog23z/")],
      ["local pushInsteadOf", (d) => git(d, "config", "url.https://github.com/someone/.pushInsteadOf", "https://github.com/natedog23z/")],
    ];
    for (const [name, setup] of cases) {
      const r = run("https://github.com/natedog23z/t3boat", undefined, c.a, precloned(ok, setup));
      assert.equal(r.guard, "origin-mismatch", name);
      assert.equal(r.head, undefined, name);
    }
    // A push URL that is just another spelling of the same repo is fine.
    const r = run(
      "https://github.com/natedog23z/t3boat",
      undefined,
      c.a,
      precloned(ok, (d) => git(d, "remote", "set-url", "--push", "origin", "https://github.com/natedog23z/t3boat/")),
    );
    assert.equal(r.status, 0, r.stderr);
  });

  describe("repo-not-on-boat-env (no network: local spy server or a dead proxy)", () => {
    const offline = { https_proxy: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", no_proxy: "127.0.0.1", NO_PROXY: "127.0.0.1" };
    let server: ReturnType<typeof createServer>;
    let base: string;
    const hits: string[] = [];
    const authSeen: string[] = [];
    before(async () => {
      server = createServer((req, res) => {
        hits.push(`${req.method} ${req.url}`);
        if (req.headers.authorization !== undefined || req.headers["x-t3boat-secret"] !== undefined) authSeen.push(String(req.url));
        if (req.url?.startsWith("/moved/")) res.writeHead(307, { Location: `${base}/evil${req.url.slice("/moved".length)}` }).end();
        else if (req.url?.startsWith("/private/")) res.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' }).end();
        else res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    it("missing dir + clone needing credentials: guard + clone:auth, never prompts", async () => {
      const r = await runAsync(`${base}/private/repo.git`, undefined, c.a, undefined, { GIT_TERMINAL_PROMPT: "1" });
      assert.notEqual(r.status, 0);
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "clone", cause: "auth" });
      assert.equal(r.head, undefined);
      // The script itself turns prompts off, whatever the caller's env says.
      assert.match(r.stderr, /terminal prompts disabled/);
      assert.equal(existsSync(r.dir), false);
    });

    it("missing dir + repository not found: guard + clone:auth", async () => {
      const r = await runAsync(`${base}/gone/repo.git`);
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "clone", cause: "auth" });
    });

    it("missing dir + GitHub unreachable: guard + clone:network", async () => {
      const r = await runAsync("https://github.com/natedog23z/not-on-this-env.git", undefined, undefined, undefined, offline);
      assert.notEqual(r.status, 0);
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "clone", cause: "network" });
      assert.equal(r.head, undefined);
    });

    it("pre-clone lacking expectedSha + fetch needing credentials: guard + fetch:auth", async () => {
      const url = `${base}/private/repo.git`;
      const r = await runAsync(url, undefined, "1".repeat(40), precloned(url));
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "fetch", cause: "auth" });
      assert.equal(r.head, undefined);
    });

    it("pre-clone lacking the ref + fetch needing credentials: guard + fetch:auth", async () => {
      const url = `${base}/private/repo.git`;
      const r = await runAsync(url, "not-pushed-yet", undefined, precloned(url));
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "fetch", cause: "auth" });
      assert.equal(r.head, undefined);
    });

    it("pre-clone lacking expectedSha + GitHub unreachable: guard + fetch:network", async () => {
      const url = "https://github.com/natedog23z/t3boat.git";
      const r = await runAsync(url, undefined, "1".repeat(40), precloned(url), offline);
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "fetch", cause: "network" });
    });

    it("pre-clone with the commit present needs no fetch, even with no network", async () => {
      const url = "https://github.com/natedog23z/t3boat.git";
      const r = await runAsync("https://github.com/natedog23z/t3boat", undefined, c.b, precloned(url), offline);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.head, c.b);
    });

    it("restored snapshot checkout that cannot be refreshed: guard + refresh:auth", async () => {
      const url = `${base}/private/repo.git`;
      const r = await runAsync(url, "main", c.a, precloned(url), {}, { refresh: true });
      assert.equal(r.guard, "repo-not-on-boat-env");
      assert.deepEqual(parseGitFailure(r.stdout), { step: "refresh", cause: "auth" });
      assert.equal(r.head, undefined);
    });

    it("QA r1: the fallback never sends credentials (askpass, repo-local helper, extraheader, ~/.netrc)", async () => {
      const url = `${base}/private/repo.git`;
      const bin = join(root, `askpass-${++n}`);
      mkdirSync(bin);
      const askpass = join(bin, "askpass.sh");
      writeFileSync(askpass, "#!/bin/sh\necho dummy-not-a-secret\n");
      chmodSync(askpass, 0o755);
      const h = join(root, `home-netrc-${++n}`);
      mkdirSync(h);
      writeFileSync(join(h, ".netrc"), "machine 127.0.0.1 login dummy password dummy\n");
      const credEnv = { GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, HOME: h };
      const before = authSeen.length;
      // Missing dir: clone.
      const clone = await runAsync(url, undefined, c.a, undefined, credEnv);
      assert.equal(clone.guard, "repo-not-on-boat-env");
      // Pre-clone lacking the SHA, with a repo-local helper and Authorization extraheader: fetch.
      const dir = precloned(url, (d) => {
        git(d, "config", "credential.helper", `!f() { echo username=dummy; echo password=dummy; }; f`);
        git(d, "config", "http.extraHeader", "X-T3boat-Secret: dummy");
      });
      const fetch = await runAsync(url, undefined, "1".repeat(40), dir, credEnv);
      assert.equal(fetch.guard, "repo-not-on-boat-env");
      const refresh = await runAsync(url, "main", c.a, dir, credEnv, { refresh: true });
      assert.equal(refresh.guard, "repo-not-on-boat-env");
      assert.deepEqual(authSeen.slice(before), [], "no credential or extra header may reach the remote");
    });

    it("QA r2: URL-scoped http.<url>.extraHeader and credential.<url>.helper in the pre-clone are never used", async () => {
      const url = `${base}/private/repo.git`;
      const dir = precloned(url, (d) => {
        for (const scope of [url, `${base}/`, `${base}/private/`]) {
          git(d, "config", "--add", `http.${scope}.extraHeader`, "X-T3boat-Secret: dummy");
          git(d, "config", "--add", `credential.${scope}.helper`, `!f() { echo username=dummy; echo password=dummy; }; f`);
        }
        git(d, "config", "include.path", join(d, ".git", "extra.config"));
        writeFileSync(join(d, ".git", "extra.config"), `[http "${url}"]\n\textraHeader = Authorization: Basic ZHVtbXk6ZHVtbXk=\n`);
      });
      const before = authSeen.length;
      const fetch = await runAsync(url, "not-here", "1".repeat(40), dir);
      assert.equal(fetch.guard, "repo-not-on-boat-env");
      const refresh = await runAsync(url, "main", c.a, dir, {}, { refresh: true });
      assert.equal(refresh.guard, "repo-not-on-boat-env");
      const refreshDefault = await runAsync(url, undefined, undefined, dir, {}, { refresh: true });
      assert.equal(refreshDefault.guard, "repo-not-on-boat-env");
      assert.deepEqual(authSeen.slice(before), [], "no credential or extra header may reach the remote");
    });

    it("QA r2: a URL-scoped http.<url>.followRedirects=true in the pre-clone cannot re-enable redirects", async () => {
      const url = `${base}/moved/repo.git`;
      const dir = precloned(url, (d) => {
        git(d, "config", `http.${url}.followRedirects`, "true");
        git(d, "config", `http.${base}/.followRedirects`, "true");
      });
      const before = hits.length;
      for (const [ref, sha, opts] of [["main", c.a, { refresh: true }], [undefined, "1".repeat(40), {}], [undefined, undefined, { refresh: true }]] as const) {
        const r = await runAsync(url, ref, sha, dir, {}, opts);
        assert.notEqual(r.status, 0);
        assert.equal(r.guard, "repo-not-on-boat-env");
        assert.equal(r.head, undefined);
      }
      const evil = hits.slice(before).filter((h) => h.includes("/evil/"));
      assert.deepEqual(evil, [], "the redirect target must never be contacted");
      assert.ok(hits.slice(before).some((h) => h.includes("/moved/")), "the origin itself was asked");
    });

    it("an origin mismatch is reported before any fetch (refresh never runs on a foreign checkout)", async () => {
      const before = hits.length;
      const dir = precloned(`${base}/private/other.git`);
      const r = await runAsync(`${base}/private/repo.git`, "main", c.a, dir, {}, { refresh: true });
      assert.equal(r.guard, "origin-mismatch");
      assert.equal(parseGitFailure(r.stdout), undefined);
      assert.equal(hits.length, before, "no request may be made for a mismatched checkout");
    });
  });
});

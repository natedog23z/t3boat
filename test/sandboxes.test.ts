import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { CommitGuardError } from "../src/guards.ts";
import { parseGuardFailure, parseHeadSha, projectSetupCommand } from "../src/bootstrap.ts";
import { type CreateOptions, type ManagedSandbox, SandboxManager, writeStateFile } from "../src/sandboxes.ts";
import { DEFAULT_HEAD, FakeBoat, type FakeBoatOptions, FakeT3, tempStateDir } from "./helpers/fake-boat.ts";

const REPO = "https://github.com/natedog23z/t3boat.git";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

let state: ReturnType<typeof tempStateDir>;
beforeEach(() => {
  state = tempStateDir();
});
afterEach(() => state.cleanup());

function setup(boatOpts: FakeBoatOptions = {}, env: NodeJS.ProcessEnv = {}) {
  const boat = new FakeBoat(boatOpts);
  const t3 = new FakeT3();
  const manager = new SandboxManager(boat, {
    t3,
    stateDir: state.dir,
    env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z", ...env },
  });
  return { boat, t3, manager };
}

/** Every persisted record (one file per sandbox under <stateDir>/sandboxes). */
function savedRecords(dir = state.dir): ManagedSandbox[] {
  const d = join(dir, "sandboxes");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => JSON.parse(readFileSync(join(d, n), "utf8")));
}

/** Raw text of every file in the state dir (records, locks, leftovers), for leak checks. */
function stateText(dir = state.dir): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(readFileSync(p, "utf8"));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.join("\n");
}

const create = (m: SandboxManager, opts: CreateOptions, progress?: (msg: string) => void) =>
  m.create({ name: "t", ...opts }, progress);

describe("commit guard", () => {
  it("passes when HEAD equals expectedSha and records headSha", async () => {
    const { boat, manager } = setup();
    const s = await create(manager, { repo: REPO, ref: "main", expectedSha: SHA.toUpperCase() });
    assert.equal(s.phase, "ready");
    assert.equal(s.headSha, SHA);
    assert.equal(s.expectedSha, SHA);
    assert.equal(s.environmentId, "env_1");
    assert.deepEqual(boat.deleted, []);
    const clone = boat.commands.find((c) => c.includes(" clone --quiet "))!;
    assert.match(clone, new RegExp(`checkout --quiet --detach '${SHA}'`));
    const saved = savedRecords();
    assert.equal(saved[0]!.headSha, SHA);
    assert.equal(manager.list()[0]!.headSha, SHA);
  });

  it("fails and destroys the sandbox when HEAD differs from expectedSha", async () => {
    const { boat, manager } = setup({ headSha: OTHER });
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA }), /commit guard: sandbox HEAD is fedcba.*expected abcdef/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(manager.list().length, 0);
    // never exposed or paired
    assert.equal(boat.calls.some((c) => c.method === "host"), false);
  });

  it("fails and destroys when HEAD cannot be read", async () => {
    const { boat, manager } = setup({ headSha: "not-a-sha" });
    await assert.rejects(create(manager, { repo: REPO }), CommitGuardError);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("fails and destroys when the clone/checkout fails", async () => {
    const { boat, manager } = setup({ cloneExitCode: 1 });
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA }), /clone\/checkout failed/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("returns the actual resolved SHA when no expectedSha is given", async () => {
    const { boat, manager } = setup();
    const s = await create(manager, { repo: REPO, ref: "feature/x" });
    assert.equal(s.headSha, DEFAULT_HEAD);
    assert.equal(s.expectedSha, undefined);
    assert.equal(s.ref, "feature/x");
    const clone = boat.commands.find((c) => c.includes(" clone --quiet "))!;
    assert.match(clone, /rev-parse --verify --quiet --end-of-options 'feature\/x\^\{commit\}'/);
    assert.doesNotMatch(clone, /--detach '[0-9a-f]{40}'/);
  });
});

describe("repo-not-on-boat-env guard", () => {
  const AUTH_ERR = "t3boat: git said: fatal: could not read Username for 'https://github.com': terminal prompts disabled\n";

  it("missing pre-clone + failed clone: clear add-repo message with the Boat env name, sandbox deleted", async () => {
    const { boat, manager } = setup({
      cloneExitCode: 1,
      cloneStdout: "T3BOAT_GUARD=repo-not-on-boat-env\nT3BOAT_GITFAIL=clone:auth\n",
      cloneStderr: AUTH_ERR,
    });
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA, boatEnvironment: "swarm-env" }), (e: Error) => {
      assert.ok(e instanceof CommitGuardError);
      const [first] = e.message.split("\n");
      // The primary line is the Boat guidance, never git's auth error.
      assert.match(
        first!,
        /^commit guard: repo-not-on-boat-env: natedog23z\/t3boat is not available from the Boat environment: there is no checkout at \/home\/user\/t3boat \(Boat did not pre-clone it\)/,
      );
      assert.ok(first!.includes("`boat env add-repo swarm-env natedog23z/t3boat`"), first);
      assert.match(first!, /then retry/);
      assert.match(first!, /git needed credentials/);
      assert.doesNotMatch(first!, /could not read Username/);
      return true;
    });
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(manager.list().length, 0);
    assert.equal(boat.calls.some((c) => c.method === "host"), false);
  });

  it("pre-clone lacking the SHA + failed fetch: names the commit, <env> placeholder without boatEnvironment", async () => {
    const { boat, manager } = setup({
      cloneExitCode: 1,
      cloneStdout: "T3BOAT_GUARD=repo-not-on-boat-env\nT3BOAT_GITFAIL=fetch:auth\n",
      cloneStderr: AUTH_ERR,
    });
    await assert.rejects(create(manager, { repo: REPO, ref: "main", expectedSha: SHA }), (e: Error) => {
      const [first] = e.message.split("\n");
      assert.match(first!, /^commit guard: repo-not-on-boat-env: /);
      assert.ok(first!.includes(`the checkout at /home/user/t3boat does not contain ref main / commit ${SHA}`), first);
      assert.ok(first!.includes("`boat env add-repo <env> natedog23z/t3boat`"), first);
      assert.match(first!, /make sure the commit is pushed/);
      return true;
    });
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("network cause and a hostile env name (shown as <env>, never echoed)", async () => {
    const { boat, manager } = setup({
      cloneExitCode: 1,
      cloneStdout: "T3BOAT_GUARD=repo-not-on-boat-env\nT3BOAT_GITFAIL=clone:network\n",
    });
    await assert.rejects(create(manager, { repo: REPO, boatEnvironment: "x`$(id)`; rm -rf /" }), (e: Error) => {
      assert.ok(e.message.includes("`boat env add-repo <env> natedog23z/t3boat`"), e.message);
      assert.doesNotMatch(e.message, /\$\(id\)/);
      assert.match(e.message, /could not reach GitHub/);
      return true;
    });
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("QA r1: a case-variant repo URL still targets Boat's pre-clone dir", async () => {
    const { boat, manager } = setup();
    await create(manager, { repo: "https://GITHUB.COM/NATEDOG23Z/t3boat.GIT/", expectedSha: SHA });
    const clone = boat.commands.find((c) => c.includes(" clone --quiet "))!;
    assert.match(clone, /\[ -e '\/home\/user\/t3boat' \]/);
  });

  it("missing ref/commit on the remote: the same guard with the 'not pushed yet?' cause", async () => {
    const { boat, manager } = setup({
      cloneExitCode: 1,
      cloneStdout: "T3BOAT_GUARD=repo-not-on-boat-env\nT3BOAT_GITFAIL=fetch:missing\n",
    });
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA, boatEnvironment: "e1" }), /repo-not-on-boat-env[\s\S]*no such ref or commit \(not pushed yet\?\)/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("still destroys with T3BOAT_KEEP_FAILED=1, like every commit-guard failure", async () => {
    const { boat, manager } = setup(
      { cloneExitCode: 1, cloneStdout: "T3BOAT_GUARD=repo-not-on-boat-env\nT3BOAT_GITFAIL=clone:auth\n" },
      { T3BOAT_KEEP_FAILED: "1" },
    );
    await assert.rejects(create(manager, { repo: REPO }), /commit guard: repo-not-on-boat-env/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(manager.list().length, 0);
  });
});

describe("T3BOAT_KEEP_FAILED", () => {
  const keep = { T3BOAT_KEEP_FAILED: "1" };
  it("still destroys on a HEAD mismatch", async () => {
    const { boat, manager } = setup({ headSha: OTHER }, keep);
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA }), CommitGuardError);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(manager.list().length, 0);
  });
  it("still destroys when HEAD cannot be read", async () => {
    const { boat, manager } = setup({ cloneStdout: "no marker here\n" }, keep);
    await assert.rejects(create(manager, { repo: REPO }), /could not read HEAD/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });
  it("still destroys when a reused checkout has another origin", async () => {
    const { boat, manager } = setup({ cloneStdout: "T3BOAT_GUARD=origin-mismatch\n", cloneExitCode: 1 }, keep);
    await assert.rejects(create(manager, { repo: REPO }), /commit guard: origin-mismatch/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });
  it("still destroys a pinned checkout whose setup exits non-zero before reporting HEAD", async () => {
    const { boat, manager } = setup(
      { cloneExitCode: 128, cloneStdout: "fatal: couldn't find remote ref abcdef\n" },
      keep,
    );
    await assert.rejects(create(manager, { repo: REPO, ref: "main", expectedSha: SHA }), CommitGuardError);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.equal(manager.list().length, 0);
  });
  it("still destroys when the unpinned clone/checkout step fails", async () => {
    const { boat, manager } = setup({ cloneExitCode: 1, cloneStdout: "t3boat: ref not found\n" }, keep);
    await assert.rejects(create(manager, { repo: REPO, ref: "nope" }), /commit guard: clone\/checkout failed/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });
  it("still destroys when the clone/checkout exec itself throws", async () => {
    const boat = new FakeBoat();
    const exec = boat.exec.bind(boat);
    boat.exec = async (id, command, t) => {
      if (command.includes(" clone --quiet ")) throw new Error("boat 503: unavailable");
      return exec(id, command, t);
    };
    const manager = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z", ...keep },
    });
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA }), /commit guard: clone\/checkout step failed/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });
  it("keeps the sandbox for other failures", async () => {
    const { boat, manager } = setup({ installExitCode: 1 }, keep);
    await assert.rejects(create(manager, { repo: REPO }), /install failed/);
    assert.deepEqual(boat.deleted, []);
    assert.equal(manager.list()[0]!.phase, "failed");
  });
});

describe("repo URL is never echoed", () => {
  const URL_ = "git@github.com:natedog23z/t3boat.git";
  const allowSsh = { T3BOAT_ALLOW_SSH_REPOS: "1" };
  it("stores and reports owner/name only", async () => {
    const msgs: string[] = [];
    const { boat, manager } = setup({}, allowSsh);
    const s = await create(manager, { repo: URL_ }, (m) => msgs.push(m));
    assert.equal(s.repo, "natedog23z/t3boat");
    assert.ok(msgs.some((m) => m.includes("cloning natedog23z/t3boat")));
    assert.ok(!msgs.some((m) => m.includes(URL_)));
    assert.match(stateText(), /natedog23z\/t3boat/);
    assert.ok(!stateText().includes(URL_));
    // the clone itself still gets the real URL
    assert.ok(boat.commands.some((c) => c.includes(`clone --quiet -c http.followRedirects=false -- '${URL_}'`)));
  });
  it("redacts the URL from clone failure output", async () => {
    const { manager } = setup({ cloneExitCode: 128, cloneStdout: `fatal: repository '${URL_}' not found\n` }, allowSsh);
    await assert.rejects(
      create(manager, { repo: URL_ }),
      (e: Error) => e.message.includes("natedog23z/t3boat") && !e.message.includes(URL_),
    );
  });
});

describe("cleanup ordering", () => {
  it("a state write failure never skips the delete (pinned checkout failure)", async () => {
    const boat = new FakeBoat({ cloneExitCode: 128, cloneStdout: "fatal: couldn't find remote ref\n" });
    let writes = 0;
    let failing = false;
    const manager = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z", T3BOAT_KEEP_FAILED: "1" },
      writeState: (file, json) => {
        writes++;
        // Start failing once the clone step ran: every write in the failure path throws.
        if (boat.commands.some((c) => c.includes(" clone --quiet "))) failing = true;
        if (failing) throw new Error("EROFS: read-only file system");
        writeStateFile(file, json);
      },
    });
    await assert.rejects(create(manager, { repo: REPO, ref: "main", expectedSha: SHA }), /commit guard: clone\/checkout failed/);
    // Writes happened before the clone; the failure path itself only removes the record (no write that
    // could fail), and every write after the clone would throw.
    assert.ok(writes > 0);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.deepEqual(savedRecords(), []);
  });

  it("a state write failure right after the VM exists still deletes it", async () => {
    const boat = new FakeBoat();
    const manager = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z" },
      writeState: () => {
        throw new Error("ENOSPC");
      },
    });
    await assert.rejects(create(manager, { repo: REPO }), /ENOSPC/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("a delete error does not hide the original error", async () => {
    const boat = new FakeBoat({ headSha: OTHER });
    boat.deleteSandbox = async () => {
      throw new Error("boat 500: delete failed");
    };
    const { manager } = { manager: new SandboxManager(boat, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z" } }) };
    await assert.rejects(
      create(manager, { repo: REPO, expectedSha: SHA }),
      (e: Error) => e instanceof CommitGuardError && /HEAD is fedcba/.test(e.message) && /deleting sandbox sbx_1 failed/.test(e.message),
    );
    // record kept for the reaper
    assert.equal(manager.list()[0]?.sandboxId, "sbx_1");
  });
});

describe("failure path with a throwing progress callback", () => {
  it("deletes first and surfaces the original guard error", async () => {
    const order: string[] = [];
    const boat = new FakeBoat({ cloneExitCode: 128, cloneStdout: "fatal: couldn't find remote ref\n" });
    const exec = boat.exec.bind(boat);
    boat.exec = async (id, command, t) => {
      if (command.includes(" clone --quiet ")) order.push("clone");
      return exec(id, command, t);
    };
    const del = boat.deleteSandbox.bind(boat);
    boat.deleteSandbox = async (id) => {
      order.push("delete");
      return del(id);
    };
    const manager = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z", T3BOAT_KEEP_FAILED: "1" },
      writeState: (file, json) => {
        order.push("state");
        writeStateFile(file, json);
      },
    });
    let calls = 0;
    const throwing = () => {
      calls++;
      order.push("progress");
      throw new Error("callback exploded");
    };
    await assert.rejects(
      create(manager, { repo: REPO, ref: "main", expectedSha: SHA }, throwing),
      (e: Error) => e instanceof CommitGuardError && /clone\/checkout failed/.test(e.message) && !/exploded/.test(e.message),
    );
    assert.deepEqual(boat.deleted, ["sbx_1"]);
    assert.ok(calls > 3, "callback was called (and threw) throughout");
    const afterClone = order.slice(order.indexOf("clone") + 1);
    assert.equal(afterClone[0], "delete", `first step after the failed clone must be the delete: ${order.join(",")}`);
  });
});

describe("general redaction of outputs", () => {
  it("strips a different credentialed URL from git output (error, progress, state)", async () => {
    const msgs: string[] = [];
    const { manager } = setup({
      cloneExitCode: 128,
      cloneStdout: "fatal: unable to access 'https://bot:p4ss'w0rd@github.com/acme/submodule.git/': 403\n",
    }, { T3BOAT_KEEP_FAILED: "1" });
    let message = "";
    await assert.rejects(create(manager, { repo: REPO }, (m) => msgs.push(m)), (e: Error) => ((message = e.message), true));
    for (const out of [message, ...msgs, stateText()]) {
      assert.ok(!out.includes("p4ss"), out);
      assert.ok(!out.includes("bot:"), out);
    }
    assert.match(message, /https:\/\/github.com\/acme\/submodule.git/);
  });

  it("masks a token in a boat error message", async () => {
    const token = `ghp_${"Zz9".repeat(10)}`;
    const boat = new FakeBoat();
    boat.waitUntilReady = async () => {
      throw new Error(`boat 401 unauthorized: token ${token} expired`);
    };
    const msgs: string[] = [];
    const manager = new SandboxManager(boat, {
      t3: new FakeT3(),
      stateDir: state.dir,
      env: { T3BOAT_T3_VERSION: "0.0.0-test", T3BOAT_ALLOWED_OWNERS: "natedog23z", T3BOAT_KEEP_FAILED: "1" },
    });
    let message = "";
    await assert.rejects(create(manager, { repo: REPO }, (m) => msgs.push(m)), (e: Error) => ((message = e.message), true));
    assert.match(message, /token \*\*\* expired/);
    for (const out of [message, ...msgs, stateText(), JSON.stringify(manager.list())]) {
      assert.ok(!out.includes(token), out);
    }
  });
});

describe("pre-upgrade state", () => {
  it("strips credentials from loaded records and rewrites the state file", () => {
    const raw = "https://user:tok@github.com/natedog23z/x.git";
    mkdirSync(state.dir, { recursive: true });
    const file = join(state.dir, "state.json");
    writeFileSync(
      file,
      JSON.stringify([
        {
          sandboxId: "sbx_old",
          name: "old",
          phase: "failed",
          createdAt: new Date().toISOString(),
          repo: raw,
          error: `clone failed:\nfatal: repository '${raw}' not found`,
          access: "full-access",
          idleMinutes: 10,
          ttlMinutes: 120,
          keepAlive: false,
          sawThread: false,
        },
        {
          sandboxId: "sbx_other",
          name: "other",
          phase: "ready",
          createdAt: new Date().toISOString(),
          repo: "https://tok@gitlab.example/acme/y.git",
          access: "full-access",
          idleMinutes: 10,
          ttlMinutes: 120,
          keepAlive: false,
          sawThread: false,
        },
      ]),
    );
    const { manager } = setup();
    const [a, b] = manager.list();
    assert.equal(a!.repo, "natedog23z/x");
    assert.equal(b!.repo, "https://gitlab.example/acme/y.git");
    const listed = JSON.stringify(manager.list());
    // migrated into per-sandbox files; the credential-bearing legacy file is gone
    assert.equal(existsSync(file), false);
    assert.deepEqual(savedRecords().map((r) => r.sandboxId), ["sbx_old", "sbx_other"]);
    const rewritten = stateText();
    for (const out of [listed, rewritten]) {
      assert.ok(!out.includes("tok"), out);
      assert.ok(!out.includes("user:"), out);
    }
    assert.match(rewritten, /natedog23z\/x/);
  });

  it("strips credentials from a per-sandbox record written by an older build", () => {
    const raw = "https://user:tok@github.com/natedog23z/x.git";
    mkdirSync(join(state.dir, "sandboxes"), { recursive: true });
    writeFileSync(
      join(state.dir, "sandboxes", "sbx_x.json"),
      JSON.stringify({ sandboxId: "sbx_x", name: "x", phase: "failed", createdAt: new Date().toISOString(), repo: raw,
        access: "full-access", idleMinutes: 10, ttlMinutes: 120, keepAlive: false, sawThread: false }),
    );
    const { manager } = setup();
    assert.equal(manager.list()[0]!.repo, "natedog23z/x");
    assert.ok(!stateText().includes("tok"));
  });
});

describe("pre-VM rejection", () => {
  const rejectsWithoutVm = async (opts: CreateOptions, re: RegExp, env: NodeJS.ProcessEnv = {}) => {
    const { boat, manager } = setup({}, env);
    await assert.rejects(create(manager, opts), re);
    assert.equal(boat.created.length, 0, "no VM created");
    assert.equal(boat.calls.length, 0, "no boat calls at all");
  };

  it("rejects a repo outside the default allowlist", () =>
    rejectsWithoutVm({ repo: "https://github.com/trevize-dev/t3boat.git" }, /not allowed/));
  it("rejects an ssh repo outside an env allowlist", () =>
    rejectsWithoutVm({ repo: "git@github.com:natedog23z/t3boat.git" }, /not allowed/, { T3BOAT_ALLOWED_OWNERS: "acme" }));
  it("rejects a non-GitHub host", () => rejectsWithoutVm({ repo: "https://gitlab.com/natedog23z/t3boat.git" }, /not a credential-free GitHub/));
  it("rejects credentials in an https URL", () =>
    rejectsWithoutVm({ repo: "https://natedog23z:tok@github.com/natedog23z/t3boat.git" }, /^(?!.*tok@).*credential-free/s));
  it("rejects an allowlisted ssh repo by default without creating a VM (issue #3)", async () => {
    await rejectsWithoutVm({ repo: "git@github.com:natedog23z/t3boat.git" }, /ssh GitHub URLs are rejected by default/);
    await rejectsWithoutVm({ repo: "ssh://git@github.com/natedog23z/t3boat.git" }, /ssh GitHub URLs are rejected by default/);
    // bake enforces the same guard before any boat call
    const { boat, manager } = setup();
    await assert.rejects(manager.bake({ repo: "git@github.com:natedog23z/t3boat.git" }), /ssh GitHub URLs are rejected by default/);
    assert.equal(boat.created.length, 0);
    assert.equal(boat.calls.length, 0);
  });
  it("allows an ssh repo in an env allowlist only when T3BOAT_ALLOW_SSH_REPOS=1", async () => {
    const { boat, manager } = setup({}, { T3BOAT_ALLOWED_OWNERS: "Acme,natedog23z", T3BOAT_ALLOW_SSH_REPOS: "1" });
    const s = await create(manager, { repo: "git@github.com:acme/widget.git" });
    assert.equal(s.phase, "ready");
    assert.equal(boat.created.length, 1);
  });
  for (const ref of ["--upload-pack=x", "a..b", "foo.lock", "has space", ";rm -rf /"]) {
    it(`rejects ref ${JSON.stringify(ref)}`, () => rejectsWithoutVm({ repo: REPO, ref }, /invalid ref/));
  }
  it("rejects a malformed expectedSha", () => rejectsWithoutVm({ repo: REPO, expectedSha: "abc123" }, /invalid expectedSha/));
  it("rejects a size above the default cap", () => rejectsWithoutVm({ size: "large" }, /exceeds the cap small/));
  it("rejects a size above an env cap", () =>
    rejectsWithoutVm({ size: "large" }, /exceeds the cap medium/, { T3BOAT_MAX_SIZE: "medium" }));
  it("passes an allowed size to boat as type, using boat's name for medium", async () => {
    const { boat, manager } = setup({}, { T3BOAT_MAX_SIZE: "medium" });
    await create(manager, { size: "medium" });
    assert.equal(boat.created[0]!.type, "default");
  });
  it("always sends an explicit type (small) when no size is given", async () => {
    const { boat, manager } = setup({}, { T3BOAT_MAX_SIZE: "large" });
    await create(manager, {});
    assert.equal(boat.created[0]!.type, "small");
  });
});

describe("projectSetupCommand", () => {
  it("quotes inputs, guards the clone with --, and prints HEAD", () => {
    const cmd = projectSetupCommand(REPO, "main", "/home/user/t3boat", SHA);
    assert.match(
      cmd,
      /git -c http\.followRedirects=false clone --quiet -c http\.followRedirects=false -- 'https:\/\/github.com\/natedog23z\/t3boat.git' '\/home\/user\/t3boat'/,
    );
    assert.match(cmd, /remote get-url \$2 origin/);
    assert.match(cmd, new RegExp(`fetch --quiet origin '${SHA}'`));
    assert.match(cmd, /echo "T3BOAT_HEAD=\$\(git -C '\/home\/user\/t3boat' rev-parse HEAD\)"/);
  });
  it("disables system/global git config and verifies effective origin after cloning", () => {
    const cmd = projectSetupCommand(REPO, "main", "/home/user/t3boat", SHA);
    const cloneIdx = cmd.indexOf("clone --quiet");
    assert.ok(cloneIdx > 0);
    const beforeClone = cmd.slice(0, cloneIdx);
    assert.match(beforeClone, /GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=\/dev\/null/);
    // The origin check is one shell function covering get-url, get-url --all and get-url --push --all ...
    assert.match(beforeClone, /t3b_origin_ok\(\) \{ \[ -d "\$1\/\.git" \] && t3b_isorigin "\$\(t3b_url "\$1"\)" && t3b_isorigin "\$\(t3b_url "\$1" --all\)" && t3b_isorigin "\$\(t3b_url "\$1" '--push --all'\)" && t3b_noblank "\$1" remote\.origin\.url && t3b_noblank "\$1" remote\.origin\.pushurl; \}/);
    assert.match(beforeClone, /t3b_url\(\) \{ \{ git -C "\$1" remote get-url \$2 origin 2>\/dev\/null && printf \.; \}/);
    // ... run on the reused dir and again after a fresh clone.
    assert.match(beforeClone, /t3b_origin_ok '\/home\/user\/t3boat' \|\| \{ echo "T3BOAT_GUARD=origin-mismatch"/);
    const afterClone = cmd.slice(cloneIdx);
    assert.match(afterClone, /t3b_origin_ok '\/home\/user\/t3boat' \|\| \{ echo "T3BOAT_GUARD=origin-mismatch"/);
  });
  it("never follows redirects on clone or any fetch", () => {
    const cmd = projectSetupCommand(REPO, "feature/x", "/home/user/t3boat", SHA);
    const network = cmd.match(/git [^;&|]*?\b(clone|fetch)\b/g) ?? [];
    assert.equal(network.filter((m) => m.includes(" clone")).length, 1);
    assert.equal(network.filter((m) => m.includes(" fetch")).length, 2);
    for (const m of network) assert.match(m, /^git -c http\.followRedirects=false /, m);
    // nothing else talks to the remote
    assert.doesNotMatch(cmd, /\b(pull|ls-remote|remote update|submodule)\b/);
  });

  it("single-quotes hostile input (defence in depth)", () => {
    const cmd = projectSetupCommand(REPO, "x'; rm -rf / #", "/d");
    assert.ok(cmd.includes(`'x'\\''; rm -rf / #'`));
  });
  it("parses the HEAD and guard markers", () => {
    assert.equal(parseHeadSha(`noise\nT3BOAT_HEAD=${SHA}\nAdded project`), SHA);
    assert.equal(parseHeadSha("T3BOAT_HEAD=abc"), undefined);
    assert.equal(parseGuardFailure("x\nT3BOAT_GUARD=origin-mismatch\n"), "origin-mismatch");
    assert.equal(parseGuardFailure("ok"), undefined);
  });
});

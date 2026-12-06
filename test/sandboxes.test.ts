import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHeadSha, projectSetupCommand } from "../src/bootstrap.ts";
import { type CreateOptions, SandboxManager } from "../src/sandboxes.ts";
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
    env: { T3BOAT_T3_VERSION: "0.0.0-test", ...env },
  });
  return { boat, t3, manager };
}

const create = (m: SandboxManager, opts: CreateOptions) => m.create({ name: "t", ...opts });

describe("commit guard", () => {
  it("passes when HEAD equals expectedSha and records headSha", async () => {
    const { boat, manager } = setup();
    const s = await create(manager, { repo: REPO, ref: "main", expectedSha: SHA.toUpperCase() });
    assert.equal(s.phase, "ready");
    assert.equal(s.headSha, SHA);
    assert.equal(s.expectedSha, SHA);
    assert.equal(s.environmentId, "env_1");
    assert.deepEqual(boat.deleted, []);
    const clone = boat.commands.find((c) => c.includes("git clone"))!;
    assert.match(clone, new RegExp(`checkout --quiet --detach '${SHA}'`));
    const saved = JSON.parse(readFileSync(join(state.dir, "state.json"), "utf8"));
    assert.equal(saved[0].headSha, SHA);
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
    await assert.rejects(create(manager, { repo: REPO }), /could not read HEAD/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("fails and destroys when the clone/checkout fails", async () => {
    const { boat, manager } = setup({ cloneExitCode: 1 });
    await assert.rejects(create(manager, { repo: REPO, expectedSha: SHA }), /clone failed/);
    assert.deepEqual(boat.deleted, ["sbx_1"]);
  });

  it("returns the actual resolved SHA when no expectedSha is given", async () => {
    const { boat, manager } = setup();
    const s = await create(manager, { repo: REPO, ref: "feature/x" });
    assert.equal(s.headSha, DEFAULT_HEAD);
    assert.equal(s.expectedSha, undefined);
    assert.equal(s.ref, "feature/x");
    const clone = boat.commands.find((c) => c.includes("git clone"))!;
    assert.match(clone, /checkout --quiet 'feature\/x'/);
    assert.doesNotMatch(clone, /--detach '[0-9a-f]{40}'/);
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
  it("rejects a non-GitHub host", () => rejectsWithoutVm({ repo: "https://gitlab.com/natedog23z/t3boat.git" }, /not a GitHub/));
  it("allows an ssh repo in an env allowlist", async () => {
    const { boat, manager } = setup({}, { T3BOAT_ALLOWED_OWNERS: "Acme,natedog23z" });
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
  it("passes an allowed size to boat as type", async () => {
    const { boat, manager } = setup({}, { T3BOAT_MAX_SIZE: "medium" });
    await create(manager, { size: "medium" });
    assert.equal(boat.created[0]!.type, "medium");
  });
});

describe("projectSetupCommand", () => {
  it("quotes inputs, guards the clone with --, and prints HEAD", () => {
    const cmd = projectSetupCommand(REPO, "main", "/home/user/t3boat", SHA);
    assert.match(cmd, /git clone --quiet -- 'https:\/\/github.com\/natedog23z\/t3boat.git' '\/home\/user\/t3boat'/);
    assert.match(cmd, /checkout --quiet 'main'/);
    assert.match(cmd, new RegExp(`fetch --quiet origin '${SHA}'`));
    assert.match(cmd, /echo "T3BOAT_HEAD=\$\(git -C '\/home\/user\/t3boat' rev-parse HEAD\)"/);
  });
  it("single-quotes hostile input (defence in depth)", () => {
    const cmd = projectSetupCommand(REPO, "x'; rm -rf / #", "/d");
    assert.ok(cmd.includes(`'x'\\''; rm -rf / #'`));
  });
  it("parses the HEAD marker", () => {
    assert.equal(parseHeadSha(`noise\nT3BOAT_HEAD=${SHA}\nAdded project`), SHA);
    assert.equal(parseHeadSha("T3BOAT_HEAD=abc"), undefined);
  });
});

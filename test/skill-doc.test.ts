// Keeps skills/orchestrate-boat-sandboxes/SKILL.md in step with the server it describes:
// the tools it names exist, the defaults it states match the source, and it does not
// recommend behavior the server dropped (idle deletion via idleMinutes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DEFAULT_SNAPSHOT_KEEP } from "../src/golden.ts";
import { LIMIT_WAIT_MAX_MS } from "../src/pacing.ts";
import { DEFAULT_SIZE, REPO_NOT_ON_BOAT_ENV, SIZES } from "../src/guards.ts";
import {
  DEFAULT_PARKED_GC_HOURS,
  DEFAULT_TTL_CEILING_MINUTES,
  DEFAULT_TTL_MINUTES,
  DEFAULT_UNKNOWN_CEILING_MINUTES,
} from "../src/sandboxes.ts";

const skill = readFileSync(new URL("../skills/orchestrate-boat-sandboxes/SKILL.md", import.meta.url), "utf8");
const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const registered = new Set([...index.matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]));

describe("orchestrate-boat-sandboxes skill", () => {
  it("names only tools the server registers", () => {
    const named = new Set([...skill.matchAll(/`(boat_[a-z_]+)`/g)].map((m) => m[1]));
    assert.ok(named.size >= 5, "expected the skill to name the t3boat tools");
    for (const tool of named) assert.ok(registered.has(tool), `skill names ${tool}, which src/index.ts does not register`);
  });

  it("covers every lifecycle tool", () => {
    for (const tool of ["boat_sandbox_create", "boat_sandbox_destroy", "boat_sandbox_resume", "boat_sandbox_park", "boat_sandbox_list", "boat_bake"]) {
      assert.ok(registered.has(tool), `${tool} is not registered`);
      assert.match(skill, new RegExp("`" + tool + "`"), `skill does not mention ${tool}`);
    }
  });

  it("states the source defaults", () => {
    const expect = (env: string, value: number) =>
      assert.match(skill, new RegExp("`" + env + "`[^\\n]{0,15}?\\b" + value + "\\b"), `${env} should be stated as ${value}`);
    expect("T3BOAT_TTL_MINUTES", DEFAULT_TTL_MINUTES);
    expect("T3BOAT_TTL_HARD_CEILING_MINUTES", DEFAULT_TTL_CEILING_MINUTES);
    expect("T3BOAT_PARKED_GC_HOURS", DEFAULT_PARKED_GC_HOURS);
    expect("T3BOAT_TTL_UNKNOWN_CEILING_MINUTES", DEFAULT_UNKNOWN_CEILING_MINUTES);
    assert.match(skill, new RegExp("`T3BOAT_SNAPSHOT_KEEP` \\(" + DEFAULT_SNAPSHOT_KEEP + "\\)"));
    assert.match(skill, new RegExp("`" + DEFAULT_SIZE + "` \\(default\\)"));
    for (const size of SIZES) assert.match(skill, new RegExp("`" + size + "`"));
  });

  it("names the repo-not-on-boat-env fix", () => {
    assert.match(skill, new RegExp("`" + REPO_NOT_ON_BOAT_ENV + "`"));
    assert.match(skill, /boat env add-repo <env> <owner>\/<repo>/);
  });

  it("describes the fail-fast limit rule and park as the server implements them", () => {
    const seconds = LIMIT_WAIT_MAX_MS / 1000;
    assert.match(skill, new RegExp(`at most ${seconds} s`), `the skill should state the ${seconds} s wait cap`);
    assert.match(skill, /`nextStartAt`/);
    assert.match(skill, /`start-rate` or `concurrency`/);
    assert.match(skill, /Do not retry in a loop/);
    assert.doesNotMatch(skill, /instead of failing; a slow\s+create may simply be queued/, "the old queue-forever wording is gone");
    assert.match(skill, /`boat_sandbox_park`[\s\S]{0,400}concurrency limit/);
    // the server's short form says the same
    assert.match(index, /boat_sandbox_park stops a sandbox now/);
    assert.match(index, /waits at most 60 s/);
  });

  it("does not recommend idle deletion", () => {
    assert.doesNotMatch(skill, /deleted after `?idleMinutes/);
    assert.doesNotMatch(skill, /Raise `idleMinutes`/);
    assert.match(skill, /`idleMinutes` is deprecated and has no effect/);
  });
});

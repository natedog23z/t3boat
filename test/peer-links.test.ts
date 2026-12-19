import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { LocalT3 } from "../src/t3local.ts";
import { runDoctor } from "../src/doctor.ts";
import { SandboxManager } from "../src/sandboxes.ts";
import { FakeBoat } from "./helpers/fake-boat.ts";

const home = mkdtempSync(join(tmpdir(), "peer-test-"));
const cli = join(home, "t3");
const settings = join(home, "userdata", "settings.json");
mkdirSync(join(home, "userdata"));
after(() => rmSync(home, { recursive: true, force: true }));
const server = "The running server (pid 123, started 2026-12-19T10:00:00Z)";
const clear = "No managed policy on this machine. Every setting belongs to the user.\n\n" +
  server + " runs without a policy, as installed.";
const managed = (allow: boolean) =>
  'Managed by Example (path, fingerprint 123).\n\nNo managed settings.\n\nLimits:\n' +
  JSON.stringify({ linkedEnvironments: allow }) + "\n\n" + server + " loaded this policy.";

function host(version: string, policy = clear, links = "[]") {
  writeFileSync(cli, `#!/bin/sh
case "$*" in
  --version) echo 't3 v${version}' ;;
  "policy show --base-dir $T3BOAT_T3_HOME") echo '${policy}' ;;
  "environment list --json --base-dir $T3BOAT_T3_HOME") echo '${links}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  process.env.T3BOAT_T3_HOME = home;
  process.env.T3BOAT_T3_CLI = cli;
  return new LocalT3();
}

it("accepts a modern empty peer list without a Labs flag and ignores retired state", async () => {
  assert.deepEqual(await host("0.1.16").checkLinks(), { count: 0 });
  writeFileSync(settings, '{"linkedEnvironmentsEnabled":false}');
  assert.deepEqual(await host("0.1.17", managed(true)).checkLinks(), { count: 0 });
});

it("requires valid explicit opt-in for legacy hosts", async () => {
  const t3 = host("0.1.15");
  for (const raw of ["{}", "{", '{"linkedEnvironmentsEnabled":"true"}']) {
    writeFileSync(settings, raw);
    assert.ok("problem" in await t3.checkLinks());
  }
  writeFileSync(settings, '{"linkedEnvironmentsEnabled":true}');
  assert.deepEqual(await t3.checkLinks(), { count: 0 });
});

it("rejects unreadable, stale or denied policy and invalid link responses", async () => {
  for (const policy of ["", "unknown", managed(false), managed(true).replace("loaded this policy.", "loaded no policy.")]) {
    assert.ok("problem" in await host("0.1.16", policy).checkLinks());
  }
  for (const raw of ["", "{}", "malformed"]) {
    assert.ok("problem" in await host("0.1.16", clear, raw).checkLinks());
  }
});

it("a policy denial stops doctor and provisioning before a paid create", async () => {
  const t3 = host("0.1.16", managed(false));
  const env = { T3BOAT_ALLOWED_OWNERS: "example" };
  const doctor = await runDoctor({ t3, env, boat: undefined });
  assert.equal(doctor.checks.find(c => c.name === "linkedEnvironments")?.status, "fail");
  const boat = new FakeBoat();
  const manager = new SandboxManager(boat, { t3, env, stateDir: home });
  await assert.rejects(manager.create({ name: "test" }), /policy prohibits/);
  assert.deepEqual(boat.calls, []);
});

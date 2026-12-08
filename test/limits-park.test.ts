// B1: boat's start and concurrency limits fail fast with the retry time (no multi-minute hang), and
// boat_sandbox_park / `t3boat park` stop a sandbox on demand. Boat is the in-process fake or a 127.0.0.1 mock;
// all state lives in temp dirs; nothing leaves the machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BoatClient, BoatError, boatLimitOf, parseBoatLimit } from "../src/boat.ts";
import { type Clock, LIMIT_WAIT_MAX_MS, StartLimitError, StartPacer } from "../src/pacing.ts";
import { type ManagedSandbox, SandboxManager } from "../src/sandboxes.ts";
import { StateStore } from "../src/state.ts";
import { FakeBoat, FakeT3, boatLimitError, tempStateDir } from "./helpers/fake-boat.ts";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

let state: ReturnType<typeof tempStateDir>;
beforeEach(() => {
  state = tempStateDir();
});
afterEach(() => state.cleanup());

/** A fake clock starting at real now, so boat's absolute nextStartAt and the manager agree. */
function fakeClock() {
  let t = Date.now();
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  };
  return { clock, sleeps, now: () => t };
}

function manager(boat: FakeBoat, opts: { clock?: Clock; t3?: FakeT3; env?: NodeJS.ProcessEnv } = {}) {
  return new SandboxManager(boat, {
    t3: opts.t3 ?? new FakeT3(),
    stateDir: state.dir,
    env: { T3BOAT_T3_VERSION: "0.0.0-test", ...opts.env },
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
}

const calls = (boat: FakeBoat, method: string) => boat.calls.filter((c) => c.method === method);

/** Creates a sandbox and parks it (boat archived, record parked), ready for a resume. */
async function parkedSandbox(boat: FakeBoat, m: SandboxManager): Promise<ManagedSandbox> {
  const s = await m.create({ name: `p${Math.random().toString(36).slice(2, 6)}` });
  const reads = boat.stopReads;
  boat.stopReads = 0; // stopped by the first read after the stop: no poll sleep
  await m.park(s.sandboxId);
  boat.stopReads = reads;
  assert.equal(m.find(s.sandboxId)!.phase, "parked");
  return s;
}

/** Runs `p`, returning its rejection and how long it took in real time. */
async function timedRejection(p: Promise<unknown>): Promise<{ err: any; ms: number }> {
  const t0 = Date.now();
  const err = await p.then(
    () => assert.fail("expected a rejection"),
    (e) => e,
  );
  return { err, ms: Date.now() - t0 };
}

function assertLimitError(err: unknown, kind: "start-rate" | "concurrency", nextStartAt: string) {
  assert.ok(err instanceof StartLimitError, `not a StartLimitError: ${String(err)}`);
  assert.equal(err.kind, kind);
  assert.equal(err.source, "boat");
  assert.equal(err.nextStartAt, nextStartAt);
  assert.ok(err.message.includes(`nextStartAt ${nextStartAt}`), err.message);
  assert.ok(err.message.includes(`limit kind ${kind}`), err.message);
}

describe("B1: boat start limits fail fast with the retry time", () => {
  it("an hourly-limit create returns in under 5 s with boat's nextStartAt (one boat call, nothing kept)", async () => {
    const boat = new FakeBoat();
    const m = manager(boat); // the real clock: a wait would show up as time
    const limit = boatLimitError("rate_limited", 40 * MIN, { window: "hour", limit: 60 });
    boat.startRefusals.push(limit);
    const { err, ms } = await timedRejection(m.create({ name: "h1" }));
    assert.ok(ms < 5 * SEC, `took ${ms} ms`);
    assertLimitError(err, "start-rate", limit.limit!.nextStartAt);
    assert.match(err.message, /per-hour window, limit 60/);
    assert.equal(calls(boat, "createSandbox").length, 1);
    assert.deepEqual(boat.created, []);
    assert.equal(m.list().length, 0);
  });

  it("an hourly-limit resume returns in under 5 s with boat's nextStartAt; the sandbox stays parked", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await parkedSandbox(boat, m);
    const limit = boatLimitError("rate_limited", 40 * MIN, { window: "hour" });
    boat.startRefusals.push(limit);
    const { err, ms } = await timedRejection(m.resume(s.sandboxId));
    assert.ok(ms < 5 * SEC, `took ${ms} ms`);
    assertLimitError(err, "start-rate", limit.limit!.nextStartAt);
    assert.equal(calls(boat, "resumeSandbox").length, 1);
    const rec = m.find(s.sandboxId)!;
    assert.equal(rec.phase, "parked");
    assert.match(rec.error ?? "", /resume failed: start limit/);
  });

  for (const op of ["create", "resume"] as const) {
    it(`a concurrency-limit refusal of a ${op} behaves the same: under 5 s, retry time and kind in the error`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = op === "resume" ? await parkedSandbox(boat, m) : undefined;
      const limit = boatLimitError("limit_reached", 5 * MIN); // only Retry-After: nextStartAt = now + 300 s
      boat.startRefusals.push(limit);
      const { err, ms } = await timedRejection(op === "create" ? m.create({ name: "c1" }) : m.resume(s!.sandboxId));
      assert.ok(ms < 5 * SEC, `took ${ms} ms`);
      assertLimitError(err, "concurrency", limit.limit!.nextStartAt);
      assert.match(err.message, /limit_reached/);
      assert.match(err.message, /park \(boat_sandbox_park\) or destroy a running sandbox/);
      assert.equal(calls(boat, op === "create" ? "createSandbox" : "resumeSandbox").length, 1);
    });
  }

  for (const op of ["create", "resume"] as const) {
    it(`a limit whose retry time is within 60 s: the ${op} waits once and succeeds`, async () => {
      const c = fakeClock();
      const boat = new FakeBoat();
      const m = manager(boat, { clock: c.clock });
      const s = op === "resume" ? await parkedSandbox(boat, m) : undefined;
      boat.startRefusals.push(boatLimitError("rate_limited", 20 * SEC, { now: c.now(), window: "minute", limit: 12 }));
      const progress: string[] = [];
      const done = op === "create" ? await m.create({ name: "w1" }, (p) => progress.push(p)) : await m.resume(s!.sandboxId, (p) => progress.push(p));
      assert.equal(done.phase, "ready");
      assert.deepEqual(c.sleeps, [20 * SEC]);
      assert.ok(progress.some((p) => /waiting 20s until nextStartAt .* then retrying once/.test(p)), progress.join("\n"));
      if (op === "create") {
        const tries = calls(boat, "createSandbox").map((c) => (c.args[0] as { idempotencyKey: string }).idempotencyKey);
        assert.equal(tries.length, 2);
        assert.notEqual(tries[0], tries[1], "each try needs its own idempotency key");
      } else {
        assert.equal(calls(boat, "resumeSandbox").length, 2);
      }
    });
  }

  for (const op of ["create", "resume"] as const) {
    it(`a second refusal after the single retry fails the ${op} with the retry time (no third attempt)`, async () => {
      const c = fakeClock();
      const boat = new FakeBoat();
      const m = manager(boat, { clock: c.clock });
      const s = op === "resume" ? await parkedSandbox(boat, m) : undefined;
      boat.startRefusals.push(boatLimitError("rate_limited", 30 * SEC, { now: c.now(), window: "minute" }));
      const second = boatLimitError("rate_limited", 45 * SEC, { now: c.now() + 30 * SEC, window: "minute" });
      boat.startRefusals.push(second);
      boat.startRefusals.push(new Error("a third attempt was made"));
      const err = await (op === "create" ? m.create({ name: "r2" }) : m.resume(s!.sandboxId)).then(
        () => assert.fail("expected a StartLimitError"),
        (e) => e,
      );
      assertLimitError(err, "start-rate", second.limit!.nextStartAt);
      assert.match(err.message, /still full after the one retry/);
      assert.deepEqual(c.sleeps, [30 * SEC]);
      assert.equal(calls(boat, op === "create" ? "createSandbox" : "resumeSandbox").length, 2);
      assert.equal(boat.startRefusals.length, 1, "the third refusal must never be consumed");
    });
  }

  it("boat's concurrency cap (Retry-After 30 s): one wait, one retry, then the retry time", async () => {
    const c = fakeClock();
    const boat = new FakeBoat();
    boat.maxRunning = 1;
    boat.now = c.now;
    const m = manager(boat, { clock: c.clock });
    await m.create({ name: "first" });
    const err = await m.create({ name: "second" }).then(
      () => assert.fail("expected a StartLimitError"),
      (e) => e,
    );
    assert.ok(err instanceof StartLimitError && err.kind === "concurrency", String(err));
    assert.deepEqual(c.sleeps, [30 * SEC]);
    assert.equal(calls(boat, "createSandbox").length, 3);
  });

  it("the start pacer fails fast beyond 60 s and still waits up to 60 s", async () => {
    const c = fakeClock();
    const store = new StateStore(state.dir);
    const pacer = new StartPacer(store, { perMinute: 1, perHour: 2, perDay: 100 }, c.clock);
    assert.equal(await pacer.acquire("create"), 0);
    // per-minute full: the next slot is 60 s away, which is within the cap: it waits
    assert.equal(await pacer.acquire("create"), MIN);
    assert.deepEqual(c.sleeps, [MIN]);
    // per-hour (2) now full: the next slot is ~59 min away: fail at once with that time
    const t0 = Date.now();
    const err = await pacer.acquire("resume").then(
      () => assert.fail("expected a StartLimitError"),
      (e) => e,
    );
    assert.ok(Date.now() - t0 < 5 * SEC);
    assert.ok(err instanceof StartLimitError, String(err));
    assert.equal(err.source, "pacer");
    assert.equal(err.kind, "start-rate");
    assert.equal(err.window, "hour");
    assert.equal(err.nextStartAt, iso(c.now() - MIN + HOUR));
    assert.deepEqual(c.sleeps, [MIN], "no sleep for a slot beyond the cap");
  });

  it("the pacer's total wait is capped: a slot taken by another process during the wait fails instead of waiting again", async () => {
    let t = Date.now();
    const sleeps: number[] = [];
    let hook: (() => Promise<unknown>) | undefined;
    const clock: Clock = {
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
        const h = hook;
        hook = undefined;
        if (h) await h();
      },
    };
    const L = { perMinute: 1, perHour: 100, perDay: 100 };
    const pacer = () => new StartPacer(new StateStore(state.dir), L, clock);
    await pacer().acquire("create");
    t += 20 * SEC;
    // while this start waits its 40 s, another process on the same state dir takes the slot that frees
    const other = pacer();
    hook = () => other.acquire("create");
    const err = await pacer()
      .acquire("create")
      .then(
        () => assert.fail("expected a StartLimitError"),
        (e) => e,
      );
    assert.deepEqual(sleeps, [40 * SEC], "waited once (40 s); a further 60 s would exceed the cap");
    assert.ok(err instanceof StartLimitError, String(err));
    assert.equal(err.window, "minute");
    assert.equal(err.nextStartAt, iso(t + MIN));
    assert.ok(sleeps.reduce((a, b) => a + b, 0) <= LIMIT_WAIT_MAX_MS);
  });
});

describe("B1: the real client never loops on a full limit (127.0.0.1 boat mock)", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function mock(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
    const hits: string[] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        hits.push(`${req.method} ${req.url} ${body}`);
        res.setHeader("content-type", "application/json");
        handler(req, body, res);
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    return { hits, client: new BoatClient("test-key", `http://127.0.0.1:${port}/api/v1`) };
  }

  const rateLimited = (nextStartAt: string) => ({
    ok: false,
    type: "sandbox.error",
    status: 429,
    code: "rate_limited",
    message: "You used your 60 starts this hour.",
    window: "hour",
    limit: 60,
    cause: "plan",
    nextStartAt,
    retryAfterSeconds: 2400,
    error: { code: "rate_limited", message: "You used your 60 starts this hour.", status: 429 },
  });

  it("parses rate_limited (nextStartAt, window, limit, cause) and throws after one request", async () => {
    const next = iso(Date.now() + 40 * MIN);
    const { hits, client } = await mock((_req, _b, res) => res.writeHead(429, { "retry-after": "2400" }).end(JSON.stringify(rateLimited(next))));
    const t0 = Date.now();
    const err = await client.createSandbox({ name: "x", idempotencyKey: "k1" }).then(
      () => assert.fail("expected a BoatError"),
      (e) => e,
    );
    assert.ok(Date.now() - t0 < 5 * SEC);
    assert.ok(err instanceof BoatError);
    assert.equal(err.retryable, false);
    assert.deepEqual(err.limit, { kind: "start-rate", code: "rate_limited", nextStartAt: next, retryAfterSeconds: 2400, window: "hour", limit: 60, cause: "plan" });
    assert.equal(hits.length, 1, hits.join("\n"));
  });

  it("limit_reached (concurrency, Retry-After only) on resume: nextStartAt = now + Retry-After, one request", async () => {
    const { hits, client } = await mock((_req, _b, res) =>
      res.writeHead(429, { "retry-after": "30" }).end(JSON.stringify({ ok: false, status: 429, code: "limit_reached", message: "100 sandboxes at once", error: { code: "limit_reached", message: "100 sandboxes at once", status: 429 } })),
    );
    const before = Date.now();
    const err = await client.resumeSandbox("bx_abcdefgh", { ttlSeconds: 60 }).then(
      () => assert.fail("expected a BoatError"),
      (e) => e,
    );
    const lim = boatLimitOf(err)!;
    assert.equal(lim.kind, "concurrency");
    assert.equal(lim.retryAfterSeconds, 30);
    const at = Date.parse(lim.nextStartAt);
    assert.ok(at >= before + 30 * SEC && at <= Date.now() + 30 * SEC, lim.nextStartAt);
    assert.equal(hits.length, 1);
  });

  it("the per-IP request limit is not a start limit: still retried", () => {
    assert.equal(parseBoatLimit(429, "IP_RATE_LIMIT_EXCEEDED", { retryAfter: 1 }, 1, Date.now()), undefined);
    assert.equal(parseBoatLimit(503, "rate_limited", {}, 5, Date.now()), undefined);
  });

  it("end to end: SandboxManager + real client, hourly limit on create returns in under 5 s with the time", async () => {
    const next = iso(Date.now() + 40 * MIN);
    const { hits, client } = await mock((req, _b, res) => {
      if (req.method === "POST" && req.url === "/api/v1/sandboxes") res.writeHead(429, { "retry-after": "2400" }).end(JSON.stringify(rateLimited(next)));
      else res.writeHead(404).end(JSON.stringify({ ok: false, code: "not_found", message: "nope" }));
    });
    const m = new SandboxManager(client, { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: "0.0.0-test" } });
    const { err, ms } = await timedRejection(m.create({ name: "e2e", snapshot: false }));
    assert.ok(ms < 5 * SEC, `took ${ms} ms`);
    assertLimitError(err, "start-rate", next);
    assert.equal(hits.filter((h) => h.startsWith("POST /api/v1/sandboxes ")).length, 1, hits.join("\n"));
  });

  it("stopSandbox posts boat's stop (never forced) and returns the stop operation", async () => {
    const { hits, client } = await mock((_req, _b, res) =>
      res.writeHead(202).end(JSON.stringify({ ok: true, type: "sandbox.stopping", id: "bx_abcdefgh", status: "archiving", sandbox: { id: "bx_abcdefgh", state: "archiving" }, operation: { id: "stop_1", status: "pending", error: null } })),
    );
    const r = await client.stopSandbox("bx_abcdefgh");
    assert.equal(r.status, "archiving");
    assert.equal(r.operation?.status, "pending");
    assert.equal(hits.length, 1);
    assert.match(hits[0]!, /^POST \/api\/v1\/sandboxes\/bx_abcdefgh\/stop \{\}$/);
  });
});

describe("B1: park on demand", () => {
  it("park stops the sandbox through boat, waits until stopped, and records the park", async () => {
    const boat = new FakeBoat();
    boat.stopReads = 2;
    const c = fakeClock();
    const m = manager(boat, { clock: c.clock });
    const s = await m.create({ name: "pk" });
    const progress: string[] = [];
    const parked = await m.park(s.environmentId!, (p) => progress.push(p));
    assert.deepEqual(boat.stops, [s.sandboxId]);
    assert.equal(parked.phase, "parked");
    assert.equal(parked.lastBoatState, "archived");
    assert.ok(Date.parse(parked.parkedAt!) > 0);
    assert.equal(parked.parkStoppedAt, Date.parse(String(boat.info[s.sandboxId]!.stoppedAt)));
    assert.equal(c.sleeps.length, 2, "polled while boat reported archiving");
    assert.deepEqual(boat.deleted, [], "the disk is kept: no DELETE");
    assert.ok(!boat.running.has(s.sandboxId));
    assert.ok(progress.some((p) => /is parked/.test(p)), progress.join("\n"));
    // the reaper agrees: still parked, never renewed
    await m.reap();
    assert.equal(m.find(s.sandboxId)!.phase, "parked");
    assert.deepEqual(boat.updates, []);
  });

  it("a parked sandbox no longer counts toward boat's concurrency limit", async () => {
    const c = fakeClock();
    const boat = new FakeBoat();
    boat.maxRunning = 1;
    boat.now = c.now;
    const m = manager(boat, { clock: c.clock });
    const a = await m.create({ name: "a" });
    await assert.rejects(m.create({ name: "b" }), StartLimitError);
    await m.park(a.sandboxId);
    const b = await m.create({ name: "b2" });
    assert.equal(b.phase, "ready");
  });

  it("park, then resume: the T3 link is restored", async () => {
    const boat = new FakeBoat();
    const t3 = new FakeT3();
    const m = manager(boat, { t3 });
    const s = await m.create({ name: "pr" });
    const linksBefore = t3.links.length;
    await m.park(s.sandboxId);
    const back = await m.resume(s.sandboxId);
    assert.equal(back.phase, "ready");
    assert.equal(back.parkedAt, undefined);
    assert.equal(back.lastBoatState, "live");
    assert.equal(t3.links.length, linksBefore + 1, "re-linked");
    assert.equal(back.environmentId, `env_${t3.links.length}`);
    assert.equal(back.boot?.path, "resume");
    assert.equal(calls(boat, "resumeSandbox").length, 1);
  });

  for (const [status, error, pattern] of [
    ["failed", "snapshot save failed: disk I/O error", /stop failed: snapshot save failed: disk I\/O error/],
    ["failing", "snapshot save failing: retrying", /stop failing: snapshot save failing: retrying.*keeps retrying/],
    ["superseded", null, /stop superseded: a resume ended the stop/],
  ] as const) {
    it(`a refused stop (${status}) is reported with boat's reason; the sandbox is not marked parked`, async () => {
      const boat = new FakeBoat();
      const m = manager(boat);
      const s = await m.create({ name: `rf${status}` });
      boat.stopRefusal = { id: "stop_x", status, error };
      await assert.rejects(m.park(s.sandboxId), (e: Error) => {
        assert.match(e.message, /boat refused to stop/);
        assert.match(e.message, pattern);
        assert.match(e.message, /not parked/);
        return true;
      });
      const rec = m.find(s.sandboxId)!;
      assert.equal(rec.phase, "ready");
      assert.equal(rec.parkedAt, undefined);
    });
  }

  it("a stop boat answers with an error is reported with that error", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await m.create({ name: "se" });
    boat.stopError = new BoatError(409, "sandbox_resuming", "the sandbox is resuming", false);
    await assert.rejects(m.park(s.sandboxId), /boat refused to stop .*409 sandbox_resuming: the sandbox is resuming/);
    assert.equal(m.find(s.sandboxId)!.phase, "ready");
  });

  it("a stop that never completes times out with a clear error (the reaper parks it later)", async () => {
    const c = fakeClock();
    const boat = new FakeBoat();
    boat.stopReads = 1_000_000;
    const m = manager(boat, { clock: c.clock });
    const s = await m.create({ name: "slow" });
    await assert.rejects(m.park(s.sandboxId, () => {}, { timeoutMs: 10 * SEC, pollMs: 2 * SEC }), /was not stopped after 10s \(boat state archiving\)/);
  });

  it("an already stopped sandbox is recorded parked without a second stop", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    const s = await m.create({ name: "already" });
    boat.info[s.sandboxId] = { state: "archived", stoppedAt: iso(Date.now()) };
    const r = await m.park(s.sandboxId);
    assert.equal(r.phase, "parked");
    assert.deepEqual(boat.stops, []);
  });

  it("refuses unknown, destroying and gone sandboxes", async () => {
    const boat = new FakeBoat();
    const m = manager(boat);
    await assert.rejects(m.park("nope"), /no managed sandbox nope/);
    const s = await m.create({ name: "g" });
    boat.gone.add(s.sandboxId);
    await assert.rejects(m.park(s.sandboxId), /boat no longer has/);
    boat.gone.delete(s.sandboxId);
    m.update(m.find(s.sandboxId)!, { phase: "destroying" });
    await assert.rejects(m.park(s.sandboxId), /being destroyed/);
    assert.deepEqual(boat.stops, []);
  });
});

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

describe("B1: `t3boat park <id>` (compiled CLI, 127.0.0.1 boat mock)", { skip: !existsSync(cli) && "dist/cli.js missing (run npm run build)" }, () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function run(stop: (res: ServerResponse) => void) {
    const seed = new SandboxManager(new FakeBoat(), { t3: new FakeT3(), stateDir: state.dir, env: { T3BOAT_T3_VERSION: "0.0.0-test" } });
    await seed.create({ name: "cli-park" });
    let stopped = false;
    const hits: string[] = [];
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        hits.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        if (req.method === "POST" && req.url === "/sandboxes/sbx_1/stop") {
          stopped = true;
          stop(res);
        } else if (req.method === "GET" && req.url === "/sandboxes/sbx_1") {
          const sandbox = stopped
            ? { id: "sbx_1", state: "archived", labels: {}, stoppedAt: iso(Date.now()), stop: { status: "completed", error: null } }
            : { id: "sbx_1", state: "ready", labels: {} };
          res.end(JSON.stringify({ ok: true, sandbox }));
        } else {
          res.writeHead(404).end(JSON.stringify({ ok: false, code: "not_found", message: "nope" }));
        }
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, "park", "cli-park"], {
        env: {
          PATH: process.env.PATH,
          HOME: state.dir,
          BOAT_API_KEY: "test-key",
          BOAT_API_BASE: base,
          T3BOAT_STATE_DIR: state.dir,
          T3BOAT_T3_VERSION: "0.0.0-test",
          T3BOAT_SKIP_LINK: "1",
          T3BOAT_T3_CLI: join(state.dir, "no-t3"),
          T3BOAT_T3_HOME: join(state.dir, "t3home"),
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    return { ...r, hits };
  }

  it("parks: boat's stop, then the record is parked", async () => {
    const r = await run((res) => res.writeHead(202).end(JSON.stringify({ ok: true, status: "archiving", operation: { status: "pending", error: null } })));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).phase, "parked");
    assert.ok(r.hits.includes("POST /sandboxes/sbx_1/stop"), r.hits.join("\n"));
    assert.ok(!r.hits.some((h) => h.startsWith("DELETE")));
  });

  it("a refused stop exits 1 with boat's reason", async () => {
    const r = await run((res) =>
      res.writeHead(202).end(JSON.stringify({ ok: true, status: "ready", operation: { status: "failed", error: "snapshot save failed: disk I/O error" } })),
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /boat refused to stop cli-park .*stop failed: snapshot save failed: disk I\/O error/);
  });
});

// Client-side pacing of sandbox starts (create now; resume once it exists), so a burst of creates queues
// here instead of failing on boat's start limits (429 rate_limited). boat counts starts per minute, hour
// and day (https://docs.boat.dev/limits.md); the defaults are the $20 plan's 12 / 60 / 200.
//
// The log of recent starts lives in <stateDir>/starts.json under a lock, so every t3boat process sharing a
// state dir on this machine draws from the same budget. If that file cannot be read or written, the process
// falls back to its own in-memory log (per process). There is no cap on running sandboxes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StateStore } from "./state.ts";
import { writeStateFile } from "./state.ts";

export interface StartLimits {
  perMinute: number;
  perHour: number;
  perDay: number;
}

/** boat's $20 plan: 12 starts per minute, 60 per hour, 200 per day. */
export const DEFAULT_START_LIMITS: StartLimits = { perMinute: 12, perHour: 60, perDay: 200 };

const WINDOWS = [
  { key: "perMinute", name: "minute", ms: 60_000 },
  { key: "perHour", name: "hour", ms: 3_600_000 },
  { key: "perDay", name: "day", ms: 86_400_000 },
] as const;

/** Longest single sleep before the budget is read again (other processes may have used or freed it). */
const MAX_SLEEP_MS = 60_000;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const positiveInt = (v: string | undefined) => {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/** T3BOAT_STARTS_PER_MINUTE / _PER_HOUR / _PER_DAY, each defaulting to the $20 plan. */
export function startLimitsFromEnv(env: NodeJS.ProcessEnv): StartLimits {
  return {
    perMinute: positiveInt(env.T3BOAT_STARTS_PER_MINUTE) ?? DEFAULT_START_LIMITS.perMinute,
    perHour: positiveInt(env.T3BOAT_STARTS_PER_HOUR) ?? DEFAULT_START_LIMITS.perHour,
    perDay: positiveInt(env.T3BOAT_STARTS_PER_DAY) ?? DEFAULT_START_LIMITS.perDay,
  };
}

/**
 * How long a start must wait, given the recorded start times: 0 when one more fits every window, else the
 * time until the most binding window frees a slot, and that window's name.
 */
export function startWait(starts: number[], now: number, limits: StartLimits): { waitMs: number; window?: string } {
  let waitMs = 0;
  let window: string | undefined;
  for (const w of WINDOWS) {
    const limit = limits[w.key];
    const inWindow = starts.filter((t) => t > now - w.ms && t <= now).sort((a, b) => a - b);
    if (inWindow.length < limit) continue;
    // The oldest starts must leave the window until only limit - 1 remain.
    const frees = inWindow[inWindow.length - limit]! + w.ms - now;
    if (frees > waitMs) {
      waitMs = frees;
      window = w.name;
    }
  }
  return { waitMs: Math.max(0, Math.ceil(waitMs)), ...(window ? { window } : {}) };
}

export type StartKind = "create" | "resume";

export class StartPacer {
  readonly limits: StartLimits;
  private readonly store: StateStore<any>;
  private readonly clock: Clock;
  private readonly file: string;
  /** Fallback log when the shared file is unusable. */
  private memory: number[] = [];

  constructor(store: StateStore<any>, limits: StartLimits = DEFAULT_START_LIMITS, clock: Clock = realClock) {
    this.store = store;
    this.limits = limits;
    this.clock = clock;
    this.file = join(store.dir, "starts.json");
  }

  /**
   * Waits (never fails) until one more start fits boat's minute, hour and day windows, then records it.
   * `report` hears about every wait. Returns the total time waited, in ms.
   */
  async acquire(kind: StartKind, report: (msg: string) => void = () => {}): Promise<number> {
    let waited = 0;
    for (;;) {
      const { waitMs, window } = this.tryTake();
      if (waitMs === 0) return waited;
      const pause = Math.min(waitMs, MAX_SLEEP_MS);
      report(
        `start pacing: ${kind} waits ${Math.ceil(waitMs / 1000)}s for the per-${window} start limit ` +
          `(${this.limits.perMinute}/min, ${this.limits.perHour}/h, ${this.limits.perDay}/day)`,
      );
      await this.clock.sleep(pause);
      waited += pause;
    }
  }

  /** Under the shared lock: records a start and returns waitMs 0, or returns the wait without recording. */
  private tryTake(): { waitMs: number; window?: string } {
    const now = this.clock.now();
    try {
      return this.store.withNamedLock("starts", () => {
        const starts = this.read().filter((t) => t > now - WINDOWS[2].ms);
        const wait = startWait(starts, now, this.limits);
        if (wait.waitMs === 0) writeStateFile(this.file, JSON.stringify([...starts, now]));
        return wait;
      });
    } catch {
      // Shared log unusable: pace this process on its own.
      this.memory = this.memory.filter((t) => t > now - WINDOWS[2].ms);
      const wait = startWait(this.memory, now, this.limits);
      if (wait.waitMs === 0) this.memory.push(now);
      return wait;
    }
  }

  private read(): number[] {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(parsed) ? parsed.filter((t): t is number => typeof t === "number" && Number.isFinite(t)) : [];
    } catch {
      return [];
    }
  }
}

// Minimal boat.dev REST client (https://docs.boat.dev/api/v1.md).
// Plain fetch instead of @boatdev/sdk: we use a handful of endpoints and want
// precise control over retries and error codes.

export interface BoatSandbox {
  id: string;
  state: string;
  name?: string;
  labels?: Record<string, string>;
  [key: string]: unknown;
}

/** An exit code boat sent as an integer (a number, or a string of digits). */
function isIntegerCode(code: unknown): boolean {
  return (typeof code === "number" && Number.isInteger(code)) || (typeof code === "string" && /^-?\d+$/.test(code));
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** boat's answer had no integer exit code (missing, null, blank, a boolean...; `exitCode` may then read 0). */
  exitCodeInvalid?: boolean;
}

/**
 * `GET /ai-proxy` (https://docs.boat.dev/api/reference/ai-credentials/get-ai-credentials-proxy.md): the
 * AI credentials proxy switch of the account in scope (the active wallet: you or an organization).
 * With it on, sandboxes get placeholder AI keys and boat swaps in the real ones. Needs `account.admin`.
 */
export interface AiProxySettings {
  accountId?: string;
  /** True when `accountId` is an organization. */
  org?: boolean;
  enabled: boolean;
  enabledAt?: string | null;
  proxyUrl?: string;
}

/** A boat saved snapshot (https://docs.boat.dev/snapshots/templates.md). */
export interface SavedSnapshot {
  name: string;
  status: "saving" | "ready" | "failed" | string;
  snapshotId?: string;
  sourceSandboxId?: string;
  error?: string;
  createdAt?: string;
  [key: string]: unknown;
}

/**
 * A full boat start or concurrency limit (https://docs.boat.dev/limits.md#errors-and-what-to-do), parsed from a
 * `429` on create, resume or fork. boat never queues such a start: nothing ran, and nothing counted.
 */
export interface BoatLimit {
  /** `start-rate`: `rate_limited` (a start window is full). `concurrency`: `limit_reached` / `member_limit_reached`. */
  kind: "start-rate" | "concurrency";
  /** boat's error code. */
  code: string;
  /** When a start can go out again (ISO): boat's `nextStartAt`, else now + `Retry-After`. */
  nextStartAt: string;
  /** boat's wait in seconds (`Retry-After` header or `retryAfterSeconds`), when given. */
  retryAfterSeconds?: number;
  /** `rate_limited` only: the full window (`minute`, `hour` or `day`). */
  window?: string;
  /** `rate_limited` only: that window's limit. */
  limit?: number;
  /** `rate_limited` only: `trial`, `plan`, `cap` or `ceiling`. */
  cause?: string;
}

/** boat's 429 codes that mean a start or concurrency limit is full (not the per-IP request limit). */
const LIMIT_KINDS: Record<string, BoatLimit["kind"]> = {
  rate_limited: "start-rate",
  limit_reached: "concurrency",
  member_limit_reached: "concurrency",
};

/** boat's stop operation (`operation` on a stop answer, `stop` on the sandbox). */
export interface BoatStopOperation {
  id?: string;
  /** `pending` / `failing` (not final); `completed`, `superseded` or `failed` (final). */
  status?: string;
  /** Why the last attempt failed, while `failing` or `failed`. */
  error?: string | null;
  [key: string]: unknown;
}

export class BoatError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | undefined;
  /** Set when this is a full start or concurrency limit: never retried by the client (see `withRetry`). */
  readonly limit: BoatLimit | undefined;
  constructor(
    status: number,
    code: string | undefined,
    message: string,
    retryable: boolean,
    retryAfterSeconds?: number,
    limit?: BoatLimit,
  ) {
    super(`boat ${status}${code ? ` ${code}` : ""}: ${message}`);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
    this.limit = limit;
  }
}

/** The start or concurrency limit an error carries, if any (a BoatError, or anything shaped like one). */
export function boatLimitOf(e: unknown): BoatLimit | undefined {
  const limit = (e as { limit?: unknown } | null | undefined)?.limit as BoatLimit | undefined;
  return limit && typeof limit === "object" && typeof limit.nextStartAt === "string" && Number.isFinite(Date.parse(limit.nextStartAt))
    ? limit
    : undefined;
}

/**
 * Reads boat's limit fields from a `429` body (top level or `error.details`). `now` is this host's clock, used
 * only when boat sends no `nextStartAt` (then now + `Retry-After`, else now + 60 s).
 */
export function parseBoatLimit(
  status: number,
  code: string | undefined,
  json: any,
  retryAfterSeconds: number | undefined,
  now: number,
): BoatLimit | undefined {
  if (status !== 429 || !code || !(code in LIMIT_KINDS)) return undefined;
  const d = { ...(json && typeof json === "object" ? json : {}), ...(json?.error?.details ?? {}) };
  const given = typeof d.nextStartAt === "string" && Number.isFinite(Date.parse(d.nextStartAt)) ? Date.parse(d.nextStartAt) : undefined;
  const seconds = retryAfterSeconds ?? (Number(d.retryAfterSeconds) > 0 ? Number(d.retryAfterSeconds) : undefined);
  const at = given ?? now + (seconds ?? 60) * 1000;
  return {
    kind: LIMIT_KINDS[code]!,
    code,
    nextStartAt: new Date(at).toISOString(),
    ...(seconds !== undefined ? { retryAfterSeconds: seconds } : {}),
    ...(typeof d.window === "string" ? { window: d.window } : {}),
    ...(Number.isFinite(Number(d.limit)) && d.limit !== null && d.limit !== "" ? { limit: Number(d.limit) } : {}),
    ...(typeof d.cause === "string" ? { cause: d.cause } : {}),
  };
}

const READY_STATES = new Set(["ready", "idle", "running"]);
/** Most attempts `withRetry` makes for one call (exec included). */
export const EXEC_ATTEMPTS = 8;
/** Longest pause between two retries, in seconds. */
export const EXEC_RETRY_PAUSE_MAX_SECONDS = 30;
/** HTTP time allowed on top of a command's own timeout, in seconds. */
export const EXEC_TRANSPORT_SLACK_SECONDS = 90;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class BoatClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(apiKey: string, baseUrl = "https://boat.dev/api/v1") {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  private async request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    timeoutMs = 120_000,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { message: text };
    }
    if (!res.ok || json?.ok === false) {
      const err = json?.error ?? json ?? {};
      const code: string | undefined = err.code ?? json?.code;
      const retryAfter =
        Number(res.headers.get("retry-after")) ||
        Number(err.details?.retryAfterSeconds ?? json?.retryAfterSeconds) ||
        undefined;
      // A full start or concurrency limit is never retried here: the caller decides (wait once, or fail fast
      // with boat's nextStartAt). Retrying it in a loop was a multi-minute hang.
      const limit = parseBoatLimit(res.status, code, json, retryAfter, Date.now());
      const retryable =
        !limit &&
        (err.details?.retryable === true ||
          code === "sandbox_starting" ||
          code === "idempotency_in_progress" ||
          res.status === 429 ||
          res.status === 503);
      throw new BoatError(
        res.status,
        code,
        String(err.message ?? json?.message ?? res.statusText),
        retryable,
        retryAfter,
        limit,
      );
    }
    return json as T;
  }

  /** Retries calls boat marks as retryable (starting, restoring, 429, 503); never a full start/concurrency limit. */
  private async withRetry<T>(fn: () => Promise<T>, attempts = EXEC_ATTEMPTS): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof BoatError) || !e.retryable || i >= attempts - 1) throw e;
        await sleep(Math.min(EXEC_RETRY_PAUSE_MAX_SECONDS * 1000, (e.retryAfterSeconds ?? 2 ** i) * 1000));
      }
    }
  }

  async createSandbox(input: {
    name?: string;
    ttlSeconds?: number | null;
    type?: string;
    labels?: Record<string, string>;
    env?: Record<string, string>;
    environment?: string;
    /** Start from this saved snapshot (`POST /saved-snapshots` name). */
    from?: string;
    idempotencyKey: string;
  }): Promise<BoatSandbox> {
    const { idempotencyKey, ...body } = input;
    const res = await this.withRetry(() =>
      this.request("POST", "/sandboxes", body, { "Idempotency-Key": idempotencyKey }),
    );
    const sandbox = res.sandbox ?? res;
    if (!sandbox?.id) throw new Error(`boat create returned no sandbox id: ${JSON.stringify(res)}`);
    return sandbox;
  }

  async getSandbox(id: string): Promise<BoatSandbox> {
    const res = await this.request("GET", `/sandboxes/${encodeURIComponent(id)}`);
    return res.sandbox ?? res;
  }

  async waitUntilReady(id: string, timeoutMs = 5 * 60_000): Promise<BoatSandbox> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const sandbox = await this.getSandbox(id);
      if (READY_STATES.has(sandbox.state)) return sandbox;
      if (sandbox.state === "error") throw new Error(`sandbox ${id} failed to start`);
      if (Date.now() > deadline) throw new Error(`sandbox ${id} not ready after ${timeoutMs / 1000}s (state ${sandbox.state})`);
      await sleep(2_000);
    }
  }

  /** Runs a command and waits for it (max 600 s). Throws on transport errors, not on a non-zero exit. */
  async exec(id: string, command: string, timeoutSeconds = 60): Promise<CommandResult> {
    const res = await this.withRetry(() =>
      this.request(
        "POST",
        `/sandboxes/${encodeURIComponent(id)}/commands`,
        { command, timeoutSeconds },
        {},
        (timeoutSeconds + EXEC_TRANSPORT_SLACK_SECONDS) * 1000,
      ),
    );
    const code = res.exitCode ?? res.result?.exitCode;
    return {
      exitCode: Number(code ?? 0),
      stdout: String(res.stdout ?? res.result?.stdout ?? ""),
      stderr: String(res.stderr ?? res.result?.stderr ?? ""),
      ...(isIntegerCode(code) ? {} : { exitCodeInvalid: true }),
    };
  }

  /** Starts a background command; it has no time limit. */
  async execDetached(id: string, command: string): Promise<string | undefined> {
    const res = await this.withRetry(() =>
      this.request("POST", `/sandboxes/${encodeURIComponent(id)}/commands`, { command, detached: true }),
    );
    return res.processId ?? res.process?.id ?? res.id;
  }

  async writeFile(id: string, path: string, content: string): Promise<void> {
    await this.withRetry(() =>
      this.request("PUT", `/sandboxes/${encodeURIComponent(id)}/files`, { path, content }),
    );
  }

  /** Exposes a port on a public HTTPS URL. */
  async host(id: string, port: number, title?: string): Promise<string> {
    const res = await this.withRetry(() =>
      this.request("POST", `/sandboxes/${encodeURIComponent(id)}/host`, { port, public: true, title }),
    );
    const url = res.url ?? res.host?.url ?? res.hostedPort?.url;
    if (!url) throw new Error(`boat host returned no url: ${JSON.stringify(res)}`);
    return url;
  }

  async listSandboxes(label: string): Promise<BoatSandbox[]> {
    const out: BoatSandbox[] = [];
    let cursor = "";
    for (;;) {
      const q = new URLSearchParams({ limit: "200", label });
      if (cursor) q.set("cursor", cursor);
      const res = await this.request("GET", `/sandboxes?${q}`);
      out.push(...(res.sandboxes ?? []));
      if (!res.pageInfo?.hasMore) return out;
      cursor = res.pageInfo.nextCursor;
    }
  }

  /**
   * `PATCH /sandboxes/{id}`. boat sets the auto-stop deadline to now + `ttlSeconds`
   * (https://docs.boat.dev/api/reference/sandboxes/update-sandbox.md). With `extendOnly` the deadline
   * only moves later, so several managers extending one sandbox can never shorten it.
   */
  async updateSandbox(id: string, input: { ttlSeconds: number; extendOnly?: boolean }): Promise<BoatSandbox> {
    // No retry loop: the TTL tick calls this every minute, so a failure is simply retried on the next one.
    const res = await this.request("PATCH", `/sandboxes/${encodeURIComponent(id)}`, input);
    return res.sandbox ?? res;
  }

  /**
   * `PATCH /sandboxes/{id}` with `labels`: replaces all of the sandbox's labels
   * (https://docs.boat.dev/api/reference/sandboxes/update-sandbox.md). Used to drop the protected label of a
   * failed bake sandbox, so normal park + GC reclaim it.
   */
  async setLabels(id: string, labels: Record<string, string>): Promise<BoatSandbox> {
    const res = await this.request("PATCH", `/sandboxes/${encodeURIComponent(id)}`, { labels });
    return res.sandbox ?? res;
  }

  /** Cheapest authenticated call (one page of one sandbox): resolves when boat accepts the key. */
  async ping(): Promise<void> {
    await this.request("GET", "/sandboxes?limit=1", undefined, {}, 30_000);
  }

  /** The AI credentials proxy switch of the account in scope. Throws BoatError (e.g. 403 without `account.admin`). */
  async getAiProxy(): Promise<AiProxySettings> {
    const res = await this.request("GET", "/ai-proxy", undefined, {}, 30_000);
    const body = res?.aiProxy ?? res;
    if (typeof body?.enabled !== "boolean") throw new Error("boat /ai-proxy answered without a boolean `enabled` field");
    return {
      enabled: body.enabled,
      ...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
      ...(typeof body.org === "boolean" ? { org: body.org } : {}),
      ...(body.enabledAt !== undefined ? { enabledAt: body.enabledAt } : {}),
      ...(typeof body.proxyUrl === "string" ? { proxyUrl: body.proxyUrl } : {}),
    };
  }

  /**
   * `POST /sandboxes/{id}/resume` (https://docs.boat.dev/api/reference/sandboxes/resume-sandbox.md): starts a
   * stopped sandbox from its newest snapshot. Counts against boat's start limits. `ttlSeconds` sets the new
   * auto-stop. Retried while boat reports a retryable state (e.g. still stopping).
   */
  async resumeSandbox(id: string, input: { ttlSeconds?: number } = {}): Promise<BoatSandbox> {
    const res = await this.withRetry(() => this.request("POST", `/sandboxes/${encodeURIComponent(id)}/resume`, input));
    return res.sandbox ?? res;
  }

  /**
   * `POST /sandboxes/{id}/stop` (https://docs.boat.dev/api/reference/sandboxes/stop-and-archive-sandbox.md): stops
   * the sandbox and keeps its disk (a resume brings it back). Answers `202` with the stop in progress, or `200`
   * once it is already stopped; the stop itself is the `operation` (`stop` on the sandbox): poll `GET` until the
   * sandbox is `archived` or `stop.status` is final. Never forced (a forced stop discards unsaved work).
   */
  async stopSandbox(id: string): Promise<{ status?: string; sandbox?: BoatSandbox; operation?: BoatStopOperation }> {
    const res = await this.request("POST", `/sandboxes/${encodeURIComponent(id)}/stop`, {});
    return {
      ...(typeof res?.status === "string" ? { status: res.status } : {}),
      ...(res?.sandbox && typeof res.sandbox === "object" ? { sandbox: res.sandbox } : {}),
      ...(res?.operation && typeof res.operation === "object" ? { operation: res.operation } : {}),
    };
  }

  /**
   * `POST /saved-snapshots` (https://docs.boat.dev/api/reference/snapshots/save-saved-snapshot.md): freezes the
   * sandbox's current disk under `name`. Answers at once with status `saving`; poll `getSavedSnapshot`.
   */
  async saveSnapshot(sandboxId: string, name: string): Promise<SavedSnapshot> {
    const res = await this.withRetry(() => this.request("POST", "/saved-snapshots", { sandboxId, name }));
    return res.snapshot ?? res;
  }

  /** `GET /saved-snapshots/{name}`. Throws BoatError (404 `snapshot_not_found` when it does not exist). */
  async getSavedSnapshot(name: string): Promise<SavedSnapshot> {
    const res = await this.request("GET", `/saved-snapshots/${encodeURIComponent(name)}`, undefined, {}, 30_000);
    return res.snapshot ?? res;
  }

  /** `DELETE /saved-snapshots/{name}`. A 404 (already gone) is success. */
  async deleteSavedSnapshot(name: string): Promise<void> {
    try {
      await this.request("DELETE", `/saved-snapshots/${encodeURIComponent(name)}`);
    } catch (e) {
      if (e instanceof BoatError && e.status === 404) return;
      throw e;
    }
  }

  /** Permanently deletes the sandbox and its snapshots. */
  async deleteSandbox(id: string): Promise<void> {
    try {
      await this.request("DELETE", `/sandboxes/${encodeURIComponent(id)}`, undefined, {
        "X-Ascii-Confirm-Delete": id,
      });
    } catch (e) {
      if (e instanceof BoatError && e.status === 404) return;
      throw e;
    }
  }
}

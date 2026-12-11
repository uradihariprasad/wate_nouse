import { ENGINE_CONFIG } from "@/lib/config";

export type UpstoxErrorKind =
  | "auth"
  | "rate_limit"
  | "network"
  | "server"
  | "client"
  | "timeout"
  | "parse";

export class UpstoxError extends Error {
  kind: UpstoxErrorKind;
  statusCode?: number;
  retryAfterMs?: number;
  endpoint: string;
  detail: string;

  constructor(args: {
    kind: UpstoxErrorKind;
    message: string;
    endpoint: string;
    statusCode?: number;
    retryAfterMs?: number;
    detail?: string;
  }) {
    super(args.message);
    this.name = "UpstoxError";
    this.kind = args.kind;
    this.statusCode = args.statusCode;
    this.retryAfterMs = args.retryAfterMs;
    this.endpoint = args.endpoint;
    this.detail = args.detail ?? args.message;
  }
}

export type RateLimitStatus = {
  requestsLastSecond: number;
  requestsLastMinute: number;
  inflight: number;
  perSecondBudget: number;
  perMinuteBudget: number;
  throttledCount: number;
  coalesced: number;
  peakWaitMs: number;
  disabledUntil: string | null;
};

export type ApiCounts = {
  total: number;
  ok: number;
  rateLimited: number;
  authFailed: number;
  network: number;
  serverError: number;
  throttled: number;
};

export type ApiEventLog = {
  at: string;
  kind: string;
  status: string;
  detail: string;
  statusCode?: number;
};

const EVENT_LIMIT = 200;

/** In-memory audit trail so failures are never hidden from the UI. */
class ApiLedger {
  events: ApiEventLog[] = [];
  counts: ApiCounts = { total: 0, ok: 0, rateLimited: 0, authFailed: 0, network: 0, serverError: 0, throttled: 0 };
  last429At: string | null = null;
  retryAfterMs: number | null = null;

  push(e: ApiEventLog) {
    this.events.unshift(e);
    if (this.events.length > EVENT_LIMIT) this.events.length = EVENT_LIMIT;
  }
}

type Ledger = { current: ApiLedger };
const globalForLedger = globalThis as typeof globalThis & { __deApiLedger?: Ledger };
const ledger: Ledger = (globalForLedger.__deApiLedger ??= { current: new ApiLedger() });

export function apiLedger(): ApiLedger {
  return ledger.current;
}

export function resetApiLedger() {
  ledger.current = new ApiLedger();
}

/**
 * Centralized API scheduler (spec 4.5). A single shared token bucket is used by
 * every worker/route so no instrument or option strike ever opens a private
 * polling loop. Duplicate concurrent requests to the same resource are
 * coalesced and served from one upstream call.
 */
class RateScheduler {
  private secondWindow: number[] = [];
  private minuteWindow: number[] = [];
  inflight = new Map<string, Promise<unknown>>();
  /** Global circuit-breaker used after repeated 429 bursts. */
  disabledUntil: number | null = null;
  stats = {
    throttledCount: 0,
    lastThrottleMs: 0,
    peakWaitMs: 0,
    coalesced: 0,
  };

  private async waitForSlot(): Promise<void> {
    const now = Date.now();
    this.secondWindow = this.secondWindow.filter((t) => now - t < 1000);
    this.minuteWindow = this.minuteWindow.filter((t) => now - t < 60_000);

    const secondLimited = this.secondWindow.length >= ENGINE_CONFIG.rate.requestsPerSecond;
    const minuteLimited = this.minuteWindow.length >= ENGINE_CONFIG.rate.requestsPerMinute;
    if (secondLimited || minuteLimited) {
      this.stats.throttledCount += 1;
      this.stats.lastThrottleMs = now;
      const secondWait = secondLimited ? Math.max(1, 1000 - (now - (this.secondWindow[0] ?? now))) : 0;
      const minuteWait = minuteLimited ? Math.max(1, 60_000 - (now - (this.minuteWindow[0] ?? now))) : 0;
      const waitMs = Math.max(secondWait, minuteWait) + Math.floor(Math.random() * 120);
      this.stats.peakWaitMs = Math.max(this.stats.peakWaitMs, waitMs);
      await new Promise((r) => setTimeout(r, waitMs));
      return this.waitForSlot();
    }
    this.secondWindow.push(now);
    this.minuteWindow.push(now);
  }

  /** Coalesce identical concurrent requests; serialize through the bucket. */
  async schedule<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) {
      this.stats.coalesced += 1;
      return existing;
    }
    const exec = (async () => {
      await this.waitForSlot();
      return task();
    })().finally(() => {
      this.inflight.delete(key);
    }) as Promise<T>;

    this.inflight.set(key, exec);
    return exec;
  }

  status(): RateLimitStatus {
    const now = Date.now();
    return {
      requestsLastSecond: this.secondWindow.filter((t) => now - t < 1000).length,
      requestsLastMinute: this.minuteWindow.filter((t) => now - t < 60_000).length,
      inflight: this.inflight.size,
      perSecondBudget: ENGINE_CONFIG.rate.requestsPerSecond,
      perMinuteBudget: ENGINE_CONFIG.rate.requestsPerMinute,
      throttledCount: this.stats.throttledCount,
      coalesced: this.stats.coalesced,
      peakWaitMs: this.stats.peakWaitMs,
      disabledUntil: this.disabledUntil ? new Date(this.disabledUntil).toISOString() : null,
    };
  }
}

type Sched = { current: RateScheduler };
const globalForSched = globalThis as typeof globalThis & { __deRateScheduler?: Sched };
const scheduler: Sched = (globalForSched.__deRateScheduler ??= { current: new RateScheduler() });

export function rateScheduler(): RateScheduler {
  return scheduler.current;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export type UpstoxRequest = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | undefined>;
  token?: string | null;
  /** Coalescing key; defaults to method+path+query. */
  key?: string;
  timeoutMs?: number;
  retries?: number;
  /** Skip the shared bucket for strictly local work (still logged). */
  bypassScheduler?: boolean;
};

function buildUrl(path: string, query?: Record<string, string | number | undefined>) {
  const base = path.startsWith("http") ? path : `https://api.upstox.com${path}`;
  const url = new URL(base);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
  }
  return url;
}

function classify(status: number): UpstoxErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "client";
}

/**
 * Single authoritative Upstox REST entrypoint. Adds shared-budget scheduling,
 * exponential backoff with jitter for 429/5xx, Retry-After support and
 * explicit, non-swallowed error classification.
 */
export async function upstoxRequest<T>(req: UpstoxRequest): Promise<T> {
  const url = buildUrl(req.path, req.query);
  const key = req.key ?? `${req.method ?? "GET"} ${url.toString()}`;
  const run = async (): Promise<T> => {
    const retries = req.retries ?? ENGINE_CONFIG.rate.maxRetries;
    let lastError: UpstoxError | null = null;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (scheduler.current.disabledUntil && Date.now() < scheduler.current.disabledUntil) {
        await sleep(scheduler.current.disabledUntil - Date.now());
      }
      try {
        const headers: Record<string, string> = { Accept: "application/json" };
        if (req.token) headers.Authorization = `Bearer ${req.token}`;
        const res = await fetch(url, {
          method: req.method ?? "GET",
          headers,
          signal: AbortSignal.timeout(req.timeoutMs ?? 15_000),
          cache: "no-store",
        });

        ledger.current.counts.total += 1;

        if (res.status === 429) {
          ledger.current.counts.rateLimited += 1;
          ledger.current.last429At = new Date().toISOString();
          const ra = res.headers.get("retry-after");
          const raMs = ra ? Number(ra) * 1000 : undefined;
          ledger.current.retryAfterMs = raMs ?? null;
          ledger.current.push({
            at: new Date().toISOString(),
            kind: "rest",
            status: "rate_limited",
            detail: `${req.path} responded 429`,
            statusCode: 429,
          });
          const wait = Math.min(
            raMs ?? ENGINE_CONFIG.rate.backoffBaseMs * 2 ** attempt + Math.random() * 250,
            ENGINE_CONFIG.rate.backoffCapMs * 4,
          );
          await sleep(wait);
          lastError = new UpstoxError({
            kind: "rate_limit",
            message: "Upstox rate limit reached (429)",
            endpoint: req.path,
            statusCode: 429,
            retryAfterMs: raMs,
          });
          continue;
        }

        const text = await res.text();
        let body: unknown = null;
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            body = { raw: text.slice(0, 2000) };
          }
        }

        if (!res.ok) {
          const kind = classify(res.status);
          if (kind === "auth") ledger.current.counts.authFailed += 1;
          if (kind === "server") ledger.current.counts.serverError += 1;
          ledger.current.push({
            at: new Date().toISOString(),
            kind: "rest",
            status: kind === "auth" ? "unauthorized" : kind === "server" ? "server_error" : "client_error",
            detail: `${req.path} responded ${res.status}`,
            statusCode: res.status,
          });
          const message =
            (body as { errors?: Array<{ message?: string; errorCode?: string }> } | null)?.errors?.[0]?.message ??
            (body as { message?: string } | null)?.message ??
            `Upstox request failed (${res.status})`;

          if (kind === "server" && attempt < retries) {
            await sleep(
              Math.min(
                ENGINE_CONFIG.rate.backoffBaseMs * 2 ** attempt + Math.random() * 250,
                ENGINE_CONFIG.rate.backoffCapMs,
              ),
            );
            lastError = new UpstoxError({
              kind,
              message,
              endpoint: req.path,
              statusCode: res.status,
            });
            continue;
          }
          throw new UpstoxError({ kind, message, endpoint: req.path, statusCode: res.status, detail: message });
        }

        ledger.current.counts.ok += 1;
        const payload = body as { data?: T } | null;
        if (payload && typeof payload === "object" && "data" in payload && payload.data !== undefined) {
          return payload.data as T;
        }
        return body as T;
      } catch (err) {
        if (err instanceof UpstoxError) {
          if (err.kind === "rate_limit") {
            lastError = err;
            continue;
          }
          throw err;
        }
        const isTimeout = err instanceof Error && /timeout|aborted/i.test(err.message);
        const kind: UpstoxErrorKind = isTimeout ? "timeout" : "network";
        ledger.current.counts.network += 1;
        ledger.current.push({
          at: new Date().toISOString(),
          kind: "rest",
          status: isTimeout ? "timeout" : "network_error",
          detail: `${req.path}: ${err instanceof Error ? err.message : String(err)}`,
        });
        if (attempt < retries) {
          await sleep(
            Math.min(
              ENGINE_CONFIG.rate.backoffBaseMs * 2 ** attempt + Math.random() * 250,
              ENGINE_CONFIG.rate.backoffCapMs,
            ),
          );
          lastError = new UpstoxError({
            kind,
            message: isTimeout ? "Upstox request timed out" : "Upstox network failure",
            endpoint: req.path,
          });
          continue;
        }
        throw new UpstoxError({
          kind,
          message: isTimeout ? "Upstox request timed out" : "Upstox network failure",
          endpoint: req.path,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    throw (
      lastError ??
      new UpstoxError({ kind: "server", message: "Upstox request failed", endpoint: req.path })
    );
  };

  if (req.bypassScheduler) return run();
  return scheduler.current.schedule(key, run);
}

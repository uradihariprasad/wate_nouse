import WebSocket from "ws";
import protobuf from "protobufjs";
import { ENGINE_CONFIG } from "@/lib/config";
import { upstoxRequest } from "@/lib/upstox/client";

const PROTO_URL = "https://assets.upstox.com/feed/market-data-feed/v3/MarketDataFeed.proto";
const WS_AUTHORIZE_PATH = "/v3/feed/market-data-feed/authorize";

export type FeedUpdate = {
  instrumentKey: string;
  ltp: number | null;
  closePrice: number | null;
  ltt: number | null;
  volume: number | null;
  oi: number | null;
  atp: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  bidLevels: Array<{ price: number; qty: number; orders: number }>;
  askLevels: Array<{ price: number; qty: number; orders: number }>;
  tbq: number | null;
  tsq: number | null;
  greeks: { iv: number | null; delta: number | null; gamma: number | null; theta: number | null; vega: number | null } | null;
  feedTimestamp: number | null;
};

export type FeedStatus = {
  status: "disabled" | "connecting" | "connected" | "error" | "closed";
  reason: string | null;
  lastMessageAt: string | null;
  reconnects: number;
  subscriptions: string[];
  protoLoadedAt: string | null;
  protoUrl: string;
  decodeCount: number;
  rejectedCount: number;
};

type Subscription = { key: string; mode: "ltpc" | "full" };

type FeedRuntime = {
  ws: WebSocket | null;
  status: FeedStatus["status"];
  reason: string | null;
  lastMessageAtMs: number | null;
  reconnects: number;
  subscriptions: Subscription[];
  root: protobuf.Root | null;
  protoLoadedAt: number | null;
  decodeCount: number;
  rejectedCount: number;
  token: string | null;
  heartbeat: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  route: ((update: FeedUpdate) => void) | null;
};

const globalForFeed = globalThis as typeof globalThis & { __deFeed?: FeedRuntime };

function runtime(): FeedRuntime {
  if (!globalForFeed.__deFeed) {
    globalForFeed.__deFeed = {
      ws: null,
      status: "disabled",
      reason: "Feed not started",
      lastMessageAtMs: null,
      reconnects: 0,
      subscriptions: [],
      root: null,
      protoLoadedAt: null,
      decodeCount: 0,
      rejectedCount: 0,
      token: null,
      heartbeat: null,
      reconnectTimer: null,
      route: null,
    };
  }
  return globalForFeed.__deFeed;
}

export function feedStatus(): FeedStatus {
  const r = runtime();
  return {
    status: r.status,
    reason: r.reason,
    lastMessageAt: r.lastMessageAtMs ? new Date(r.lastMessageAtMs).toISOString() : null,
    reconnects: r.reconnects,
    subscriptions: r.subscriptions.map((s) => `${s.key}:${s.mode}`),
    protoLoadedAt: r.protoLoadedAt ? new Date(r.protoLoadedAt).toISOString() : null,
    protoUrl: PROTO_URL,
    decodeCount: r.decodeCount,
    rejectedCount: r.rejectedCount,
  };
}

/** Loads the official Upstox proto schema (never a hand-written approximation). */
async function loadProto(): Promise<protobuf.Root | null> {
  const r = runtime();
  if (r.root && r.protoLoadedAt && Date.now() - r.protoLoadedAt < 24 * 3600_000) return r.root;
  const res = await fetch(PROTO_URL, { signal: AbortSignal.timeout(20_000), cache: "no-store" });
  if (!res.ok) throw new Error(`proto download failed (${res.status})`);
  const text = await res.text();
  // The official schema imports google.protobuf.DoubleValue only for the
  // optional LTPC.iep field. That field is not consumed by this application;
  // omit that single field while retaining every market-data field verbatim,
  // avoiding a runtime dependency on Google's wrapper descriptor.
  const withoutImports = text
    .split("\n")
    .filter((line) => !/^\s*import\s/.test(line) && !/google\.protobuf\.DoubleValue/.test(line))
    .join("\n");
  const parsed = protobuf.parse(withoutImports, { keepCase: false, alternateCommentMode: false });
  r.root = parsed.root;
  r.protoLoadedAt = Date.now();
  return r.root;
}

function findFeedMessageType(root: protobuf.Root): protobuf.Type | null {
  const candidates: protobuf.Type[] = [];
  const walk = (ns: protobuf.NamespaceBase) => {
    for (const [name, item] of Object.entries(ns.nested ?? {})) {
      if (item instanceof protobuf.Type) {
        candidates.push(item as protobuf.Type);
      } else if (item instanceof protobuf.Namespace) {
        walk(item as protobuf.Namespace);
      }
      void name;
    }
  };
  walk(root);
  return (
    candidates.find((t) => t.name === "FeedResponse") ??
    candidates.find((t) => t.name === "MarketDataFeed") ??
    candidates.find((t) => /FeedResponse|MarketDataFeed/i.test(t.name)) ??
    null
  );
}

function asNumeric(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") { const parsed = Number(v); return Number.isFinite(parsed) ? parsed : null; }
  if (typeof v === "object" && v !== null && "toNumber" in v && typeof (v as { toNumber?: unknown }).toNumber === "function") {
    const parsed = (v as { toNumber: () => number }).toNumber();
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function ts(v: unknown): number | null {
  const n = asNumeric(v);
  if (n === null) return null;
  return n > 1e15 ? Math.round(n / 1e6) : n > 1e11 ? n : n * 1000;
}



/** Maps one decoded protobuf Feed message into a normalized update. */
export function normalizeFeedMessage(decoded: unknown): FeedUpdate[] {
  const out: FeedUpdate[] = [];
  const container = decoded as { feeds?: Record<string, unknown>; currentTs?: unknown };
  const feeds = container?.feeds;
  if (!feeds || typeof feeds !== "object") return out;
  const currentTs = ts(container.currentTs);
  for (const [key, raw] of Object.entries(feeds)) {
    const feed = raw as Record<string, unknown>;
    const full = (feed.fullFeed ?? {}) as Record<string, unknown>;
    const market = (full.marketFF ?? {}) as Record<string, unknown>;
    const index = (full.indexFF ?? {}) as Record<string, unknown>;
    const first = (feed.firstLevelWithGreeks ?? {}) as Record<string, unknown>;
    const ltpc = (feed.ltpc ?? market.ltpc ?? index.ltpc ?? first.ltpc ?? {}) as Record<string, unknown>;
    const marketOhlc = (market.marketOHLC ?? index.marketOHLC ?? {}) as Record<string, unknown>;
    const ohlcRows = Array.isArray(marketOhlc.ohlc) ? marketOhlc.ohlc as Array<Record<string, unknown>> : [];
    const daily = ohlcRows.find((row) => String(row.interval ?? "").toLowerCase() === "1d") ?? ohlcRows[0] ?? {};
    const marketLevel = (market.marketLevel ?? {}) as Record<string, unknown>;
    const quoteRows = Array.isArray(marketLevel.bidAskQuote) ? marketLevel.bidAskQuote as Array<Record<string, unknown>> : [];
    const firstDepth = (first.firstDepth ?? {}) as Record<string, unknown>;
    const bidLevels = quoteRows.map((q) => ({ price: asNumeric(q.bidP) ?? 0, qty: asNumeric(q.bidQ) ?? 0, orders: 0 })).filter((x) => x.price > 0);
    const askLevels = quoteRows.map((q) => ({ price: asNumeric(q.askP) ?? 0, qty: asNumeric(q.askQ) ?? 0, orders: 0 })).filter((x) => x.price > 0);
    if (firstDepth && Object.keys(firstDepth).length) {
      const bidP = asNumeric(firstDepth.bidP), bidQ = asNumeric(firstDepth.bidQ);
      const askP = asNumeric(firstDepth.askP), askQ = asNumeric(firstDepth.askQ);
      if (bidP && bidQ !== null) bidLevels.unshift({ price: bidP, qty: bidQ, orders: 0 });
      if (askP && askQ !== null) askLevels.unshift({ price: askP, qty: askQ, orders: 0 });
    }
    const greeks = (market.optionGreeks ?? first.optionGreeks ?? {}) as Record<string, unknown>;
    const ltp = asNumeric(ltpc.ltp);
    out.push({
      instrumentKey: key,
      ltp,
      closePrice: asNumeric(ltpc.cp),
      ltt: ts(ltpc.ltt),
      volume: asNumeric(market.vtt) ?? asNumeric(index.vtt) ?? asNumeric(first.vtt) ?? asNumeric(daily.vol),
      oi: asNumeric(market.oi) ?? asNumeric(first.oi),
      atp: asNumeric(market.atp),
      open: asNumeric(daily.open),
      high: asNumeric(daily.high),
      low: asNumeric(daily.low),
      bidLevels,
      askLevels,
      tbq: asNumeric(market.tbq),
      tsq: asNumeric(market.tsq),
      greeks: Object.keys(greeks).length ? {
        iv: asNumeric(market.iv) ?? asNumeric(first.iv),
        delta: asNumeric(greeks.delta),
        gamma: asNumeric(greeks.gamma),
        theta: asNumeric(greeks.theta),
        vega: asNumeric(greeks.vega),
      } : null,
      feedTimestamp: currentTs,
    });
  }
  return out;
}

/**
 * Starts (or reuses) the Market Data Feed V3 websocket. On any failure the feed
 * is reported as disabled and REST quoting continues — the engine never hides a
 * feed failure and never substitutes synthetic ticks.
 */
export async function ensureFeed(
  token: string,
  subscriptions: Subscription[],
  route: (update: FeedUpdate) => void,
): Promise<FeedStatus> {
  const r = runtime();
  r.token = token;
  r.route = route;
  const previousSubscriptions = r.subscriptions;
  const uniqueKeys = new Set(subscriptions.map((item) => item.key));
  const fullKeys = new Set(subscriptions.filter((item) => item.mode === "full").map((item) => item.key));
  if (uniqueKeys.size > 2000 || fullKeys.size > 1500) {
    r.status = "error";
    r.reason = `Feed subscription limit exceeded: ${uniqueKeys.size} combined keys, ${fullKeys.size} full-mode keys; V3 combined limit is 2000 and full-mode combined limit is 1500`;
    return feedStatus();
  }
  r.subscriptions = subscriptions;

  let Type: protobuf.Type | null = null;
  try {
    const root = await loadProto();
    if (!root) throw new Error("proto root could not be built");
    Type = findFeedMessageType(root);
  } catch (err) {
    r.status = "disabled";
    r.reason = `Proto schema unavailable: ${err instanceof Error ? err.message : String(err)}`;
    return feedStatus();
  }
  if (!Type) {
    r.status = "disabled";
    r.reason = "FeedResponse message type not found in the official proto schema";
    return feedStatus();
  }

  if (r.ws && r.ws.readyState === WebSocket.OPEN) {
    const wantKeys = subscriptions.map((s) => `${s.key}:${s.mode}`).sort().join(",");
    const haveKeys = [...new Set(previousSubscriptions.map((s) => `${s.key}:${s.mode}`))].sort().join(",");
    if (wantKeys !== haveKeys) {
      const old = new Set(previousSubscriptions.map((s) => `${s.key}:${s.mode}`));
      const next = new Set(subscriptions.map((s) => `${s.key}:${s.mode}`));
      const removed = previousSubscriptions.filter((s) => !next.has(`${s.key}:${s.mode}`));
      const added = subscriptions.filter((s) => !old.has(`${s.key}:${s.mode}`));
      if (removed.length) sendUnsubscribe(r.ws, removed);
      if (added.length) sendSubscribe(r.ws, added);
    }
    r.subscriptions = subscriptions;
    return feedStatus();
  }
  if (r.status === "connecting") return feedStatus();
  r.status = "connecting";
  r.reason = "Requesting a one-time Upstox V3 WebSocket authorization URI";

  return new Promise<FeedStatus>((resolve) => {
    let settled = false;
    const finish = (status: FeedStatus) => {
      if (!settled) {
        settled = true;
        resolve(status);
      }
    };

    try {
      // V3 requires a fresh, one-time authorized redirect URI for each socket.
      // The redirect URI contains a single-use code and must never be logged.
      void (async () => {
        try {
          const authorization = await upstoxRequest<{ authorized_redirect_uri?: string }>({
            path: WS_AUTHORIZE_PATH,
            token,
            key: `feed-authorize:${token.slice(-6)}`,
            retries: 1,
            timeoutMs: 12_000,
          });
          if (r.token !== token) {
            finish(feedStatus());
            return;
          }
          const socketUrl = authorization?.authorized_redirect_uri;
          if (!socketUrl || !socketUrl.startsWith("wss://")) {
            throw new Error("Upstox V3 authorization did not return a valid wss:// URI");
          }
          const ws = new WebSocket(socketUrl, { handshakeTimeout: 15_000, perMessageDeflate: false });
          r.ws = ws;
          r.status = "connecting";
          r.reason = null;
          ws.on("open", () => {
            r.status = "connected";
            r.reason = null;
            sendSubscribe(ws, r.subscriptions);
            finish(feedStatus());
          });
          ws.on("ping", () => { r.lastMessageAtMs = Date.now(); });
          ws.on("pong", () => { r.lastMessageAtMs = Date.now(); });
          ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
            r.lastMessageAtMs = Date.now();
            if (!isBinary || !Type) return;
            try {
              const decoded = Type.decode(toBuffer(data)) as unknown;
              const updates = normalizeFeedMessage(decoded);
              if (!updates.length) {
                const control = decoded as { marketInfo?: unknown };
                if (!control?.marketInfo) r.rejectedCount += 1;
                return;
              }
              r.decodeCount += updates.length;
              for (const update of updates) {
                if (update.ltp === null || update.ltp <= 0) { r.rejectedCount += 1; continue; }
                route(update);
              }
            } catch (error) {
              r.rejectedCount += 1;
              r.reason = `Decode failure: ${error instanceof Error ? error.message : String(error)}`;
            }
          });
          ws.on("error", (error: Error) => {
            r.status = "error";
            r.reason = `WebSocket error: ${error.message}`;
            finish(feedStatus());
          });
          ws.on("close", () => {
            r.status = "closed";
            r.reason = r.reason ?? "Feed closed";
            if (r.heartbeat) clearInterval(r.heartbeat);
            if (r.token) void reconnect(r.token, r.route ?? route);
          });
          if (r.heartbeat) clearInterval(r.heartbeat);
          r.heartbeat = setInterval(() => {
            if (!r.ws || r.ws.readyState !== WebSocket.OPEN) return;
            if (r.lastMessageAtMs && Date.now() - r.lastMessageAtMs > 90_000) {
              r.reason = "No feed data or heartbeat for 90 seconds; reconnecting";
              r.ws.terminate();
            } else {
              r.ws.ping();
            }
          }, 20_000);
          if (typeof r.heartbeat.unref === "function") r.heartbeat.unref();
        } catch (error) {
          r.status = "error";
          r.reason = `Feed authorization/connection failed: ${error instanceof Error ? error.message : String(error)}`;
          finish(feedStatus());
          void reconnect(token, route);
        }
      })();
    } catch (err) {
      r.status = "error";
      r.reason = `WebSocket setup failed: ${err instanceof Error ? err.message : String(err)}`;
      finish(feedStatus());
    }
  });
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function sendSubscription(ws: WebSocket, method: "sub" | "unsub", subscriptions: Subscription[]) {
  const groups = new Map<Subscription["mode"], string[]>();
  for (const item of subscriptions) {
    const keys = groups.get(item.mode) ?? [];
    if (!keys.includes(item.key)) keys.push(item.key);
    groups.set(item.mode, keys);
  }
  for (const [mode, instrumentKeys] of groups) {
    const payload = { guid: `de-${Date.now()}-${method}-${mode}`, method, data: { mode, instrumentKeys } };
    // Upstox V3 subscription control messages are JSON encoded in a binary frame.
    ws.send(Buffer.from(JSON.stringify(payload), "utf8"), { binary: true });
  }
}

function sendSubscribe(ws: WebSocket, subscriptions: Subscription[]) {
  sendSubscription(ws, "sub", subscriptions);
}

function sendUnsubscribe(ws: WebSocket, subscriptions: Subscription[]) {
  sendSubscription(ws, "unsub", subscriptions);
}

async function reconnect(token: string, route: (update: FeedUpdate) => void) {
  const r = runtime();
  if (r.reconnectTimer) return;
  r.reconnectTimer = setTimeout(
    () => {
      r.reconnectTimer = null;
      r.reconnects += 1;
      void ensureFeed(token, r.subscriptions, route);
    },
    Math.min(30_000, 1000 * 2 ** Math.min(r.reconnects, 5)) + Math.random() * 500,
  );
}

export function stopFeed(): void {
  const r = runtime();
  if (r.heartbeat) clearInterval(r.heartbeat);
  if (r.reconnectTimer) clearTimeout(r.reconnectTimer);
  r.token = null;
  r.route = null;
  r.ws?.close();
  r.ws = null;
  r.status = "closed";
  r.reason = "Feed stopped by user logout";
  r.subscriptions = [];
}

export const FEED_MODE_POLICY = {
  ltpc: "Instruments that only require price tracking (spot indices) are subscribed in LTPC mode",
  full: "Contracts that require five-level depth (futures, options, F&O equities) are subscribed in full mode",
  full_d30: "Not used: the engine has no requirement that justifies a D30 entitlement",
  option_chain: "Not used: option Greeks are sourced from the Option Chain V2 endpoint which supplies OI together with Greeks",
};

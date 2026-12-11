/**
 * All market time math is performed in Asia/Kolkata. Nothing in this file
 * fabricates market data — it only derives calendar/clock facts.
 */
export const IST_TZ = "Asia/Kolkata";

const fmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: IST_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  weekday: "short",
});

export type IstParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: string;
};

export function istParts(date: Date): IstParts {
  const p = fmt.formatToParts(date);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "0";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour") === "24" ? "0" : get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: get("weekday"),
  };
}

/** YYYY-MM-DD in IST. */
export function istDateString(date: Date): string {
  const p = istParts(date);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Minutes since IST midnight. */
export function istMinutes(date: Date): number {
  const p = istParts(date);
  return p.hour * 60 + p.minute;
}

export function istClock(date: Date): string {
  const p = istParts(date);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")}`;
}

export function formatIst(date: Date | null | undefined): string | null {
  if (!date) return null;
  const p = istParts(date);
  return `${istDateString(date)} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(
    p.second,
  ).padStart(2, "0")} IST`;
}

export const WEEKDAY_NUM: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 0,
};

export type MarketPhase = "PRE_OPEN" | "OPEN" | "CLOSING" | "CLOSED" | "WEEKEND";

/** Exchange regular session: 09:15–15:30 IST, Mon–Fri. */
export function marketPhase(date: Date): MarketPhase {
  const p = istParts(date);
  const wd = WEEKDAY_NUM[p.weekday];
  if (wd === 0 || wd === 6) return "WEEKEND";
  const m = p.hour * 60 + p.minute;
  if (m < 555) return "PRE_OPEN";
  if (m >= 555 && m < 925) return "OPEN";
  if (m >= 925 && m < 930) return "CLOSING";
  return "CLOSED";
}

export function isMarketOpen(date: Date): boolean {
  const ph = marketPhase(date);
  return ph === "OPEN" || ph === "CLOSING";
}

/** True when the supplied candle timestamp is inside regular session hours. */
export function inRegularSession(ts: Date): boolean {
  const m = istMinutes(ts);
  const wd = WEEKDAY_NUM[istParts(ts).weekday];
  return wd >= 1 && wd <= 5 && m >= 555 && m <= 930;
}

/**
 * Parse Upstox candle timestamps ("2024-05-02T09:15:00+05:30" or ISO without
 * offset). Returns an absolute Date; invalid input yields null.
 */
export function parseUpstoxTimestamp(value: string | number | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    const ms = value > 1e15 ? Math.round(value / 1e6) : value > 1e11 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const raw = value.trim();
  if (!raw) return null;
  // Pure epoch values (Upstox sends epoch-ms strings such as "1757000551130").
  if (/^\d{10,14}$/.test(raw)) {
    const ms = raw.length >= 13 ? Number(raw) : Number(raw) * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  let normalized = raw;
  if (raw.length >= 19 && !/([zZ]|[+-]\d{2}:?\d{2})$/.test(raw)) {
    normalized = `${raw}+05:30`;
  }
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isoOrNull(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}

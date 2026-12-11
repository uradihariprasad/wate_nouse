import type { EngineOutput } from "@/lib/engine/engine";

export type { EngineOutput };

export type SessionSourceName = "cookie" | "header" | "query" | null;

export type InstrumentOption = {
  symbol: string;
  label: string;
  spotKey: string;
  isIndex: boolean;
  hasFutures: boolean;
  hasOptions: boolean;
  lotSize: number | null;
};

export type LevelCardModel = {
  role: string;
  label: string;
  level: EngineOutput["levels"][number] | null;
  reason: string;
};

export function fmt(v: number | null | undefined, dp = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toFixed(dp);
}

export function pct(v: number | null | undefined, dp = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(dp)}%`;
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

export function istTimeOf(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false });
}

export const TREND_LABEL: Record<string, string> = {
  strengthening: "Strengthening",
  weakening: "Weakening",
  stable: "Stable",
  insufficient_evidence: "Insufficient Evidence",
};

export const REACTION_LABEL: Record<string, string> = {
  bullish_rejection: "Bullish Rejection",
  bearish_rejection: "Bearish Rejection",
  breakout_pressure: "Breakout Pressure",
  breakdown_pressure: "Breakdown Pressure",
  price_acceptance: "Price Acceptance",
  no_confirmed_reaction: "No Confirmed Reaction",
};

export const LIFECYCLE_LABEL: Record<string, string> = {
  candidate: "Candidate",
  qualified: "Qualified",
  active: "Active",
  tested: "Tested",
  strengthening: "Strengthening",
  weakening: "Weakening",
  broken: "Broken",
  role_reversed: "Role Reversed",
  expired: "Expired",
};

export const ORIGIN_LABEL: Record<string, string> = {
  swing_high: "Swing High",
  swing_low: "Swing Low",
  supply_zone: "Supply Zone",
  demand_zone: "Demand Zone",
  equal_highs: "Equal Highs",
  equal_lows: "Equal Lows",
  pdh: "Previous Day High",
  pdl: "Previous Day Low",
  pdc: "Previous Day Close",
  orh: "Opening Range High",
  orl: "Opening Range Low",
  day_high: "Current Day High",
  day_low: "Current Day Low",
};

export type BacktestResult = {
  symbol: string;
  interval: string;
  fromDate: string;
  toDate: string;
  sessions: number;
  observations: number;
  rejectionRate: number | null;
  breakoutRate: number | null;
  falseRejectionRate: number | null;
  falseBreakoutRate: number | null;
  avgMae: number | null;
  avgMfe: number | null;
  avgTimeToReactionMinutes: number | null;
  avgSurvivalMinutes: number | null;
  byTimeframe: Array<{ timeframe: string; observations: number; rejectionRate: number | null; breakoutRate: number | null; falseRejectionRate: number | null }>;
  calibration: { available: false; reason: string };
  exclusions: string[];
  methodology: string;
};

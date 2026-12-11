import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { alerts, apiEvents, backtestRuns, basisSnapshots, engineSnapshots, levelEvents, levelStates, oiSnapshots } from "@/db/schema";
import type { EngineOutput } from "@/lib/engine/engine";
import type { InstrumentState } from "@/lib/engine/store";

/**
 * Persistence layer. Only real, validated engine output is written here.
 * Every write is best-effort: a database failure must never break the engine.
 */
export async function persistEngineOutput(symbol: string, output: EngineOutput): Promise<void> {
  try {
    await db.insert(engineSnapshots).values({
      symbol,
      dataMode: output.dataMode,
      tradingSession: output.tradingSession ?? "unknown",
      coverage: output.dataQuality.overallCoverage,
      output: output as unknown as Record<string, unknown>,
    });

    for (const level of output.levels) {
      const key = level.id;
      const existing = await db
        .select()
        .from(levelStates)
        .where(
          and(
            eq(levelStates.symbol, symbol),
            eq(levelStates.levelKey, key),
            eq(levelStates.tradingSession, output.tradingSession ?? "unknown"),
          ),
        )
        .limit(1);

      const values = {
        symbol,
        levelKey: key,
        tradingSession: output.tradingSession ?? "unknown",
        kind: level.kind,
        originType: level.originType,
        timeframe: level.timeframe,
        anchor: level.anchor,
        zoneHigh: level.zoneHigh,
        zoneLow: level.zoneLow,
        lifecycle: level.state.lifecycle,
        trend: level.state.trend,
        score: level.score.base,
        coverage: level.score.coverage,
        firstSeenAt: new Date(level.originTime),
        lastUpdatedAt: new Date(output.generatedAt),
      };

      if (existing.length === 0) {
        await db.insert(levelStates).values(values);
        await db.insert(levelEvents).values({
          symbol,
          levelKey: key,
          tradingSession: output.tradingSession ?? "unknown",
          eventType: "level_qualified",
          score: level.score.base,
          payload: {
            originType: level.originType,
            zone: { high: level.zoneHigh, low: level.zoneLow },
            reason: level.reason,
            pillars: {
              pa: level.score.pillars.pa.awarded,
              buyerSeller: level.score.pillars.buyerSeller.awarded,
              options: level.score.pillars.options.awarded,
              futures: level.score.pillars.futures.awarded,
              volume: level.score.pillars.volume.awarded,
              reaction: level.score.pillars.reaction.awarded,
            },
          },
        });
      } else {
        const prev = existing[0];
        if (prev.lifecycle !== level.state.lifecycle || prev.trend !== level.state.trend) {
          await db.insert(levelEvents).values({
            symbol,
            levelKey: key,
            tradingSession: output.tradingSession ?? "unknown",
            eventType: `${prev.lifecycle}->${level.state.lifecycle}`,
            score: level.score.base,
            payload: { prevTrend: prev.trend, newTrend: level.state.trend, reason: level.reason },
          });
        } else if (prev.score !== null && Math.abs(prev.score - level.score.base) >= 4) {
          await db.insert(levelEvents).values({
            symbol,
            levelKey: key,
            tradingSession: output.tradingSession ?? "unknown",
            eventType: "score_change",
            score: level.score.base,
            payload: { from: prev.score, to: level.score.base, coverage: level.score.coverage },
          });
        }
        await db
          .update(levelStates)
          .set(values)
          .where(eq(levelStates.id, prev.id));
      }
    }

    for (const alert of output.alerts.slice(0, 12)) {
      await db
        .insert(alerts)
        .values({
          symbol,
          tradingSession: output.tradingSession ?? "unknown",
          severity: alert.severity,
          category: alert.category,
          title: alert.title,
          message: alert.message,
          evidence: alert.evidence,
          dedupeKey: alert.dedupeKey,
          at: new Date(alert.at),
        })
        .onConflictDoNothing();
    }

    const lastBasis = output.basis;
    if (lastBasis && output.spot && output.futures) {
      await db.insert(basisSnapshots).values({
        symbol,
        futuresKey: output.futures.key,
        spotLtp: output.spot.ltp,
        futuresLtp: output.futures.ltp,
        basis: lastBasis.basis,
        spotTimestamp: output.spot.sourceTimestamp ? new Date(output.spot.sourceTimestamp) : null,
        futuresTimestamp: output.futures.sourceTimestamp ? new Date(output.futures.sourceTimestamp) : null,
      });
    }
  } catch (err) {
    console.error("[persist] engine output persistence failed", err instanceof Error ? err.message : err);
  }
}

export async function persistOiSnapshots(
  symbol: string,
  expiry: string,
  snaps: Array<{
    strike: number;
    optionType: string;
    ltp: number | null;
    prevClose: number | null;
    iv: number | null;
    delta: number | null;
    gamma: number | null;
    theta: number | null;
    vega: number | null;
    oi: number | null;
    prevOi: number | null;
    volume: number | null;
    bidPrice: number | null;
    askPrice: number | null;
    bidQty: number | null;
    askQty: number | null;
    capturedAt: number;
  }>,
): Promise<void> {
  if (snaps.length === 0) return;
  try {
    await db.insert(oiSnapshots).values(
      snaps.map((s) => ({
        symbol,
        expiry,
        strike: s.strike,
        optionType: s.optionType,
        ltp: s.ltp,
        prevClose: s.prevClose,
        iv: s.iv,
        delta: s.delta,
        gamma: s.gamma,
        theta: s.theta,
        vega: s.vega,
        oi: s.oi,
        prevOi: s.prevOi,
        volume: s.volume,
        bidPrice: s.bidPrice,
        askPrice: s.askPrice,
        bidQty: s.bidQty,
        askQty: s.askQty,
        sourceTimestamp: null,
        capturedAt: new Date(s.capturedAt),
      })),
    );
  } catch (err) {
    console.error("[persist] OI snapshot persistence failed", err instanceof Error ? err.message : err);
  }
}

export async function persistApiEvent(kind: string, status: string, detail: string, statusCode?: number): Promise<void> {
  try {
    await db.insert(apiEvents).values({ kind, status, detail, statusCode: statusCode ?? null });
  } catch {
    // structured logging only — persistence must never block the engine
  }
}

export async function persistBacktestRun(row: {
  symbol: string;
  interval: string;
  fromDate: string;
  toDate: string;
  parameters: Record<string, unknown>;
  results: Record<string, unknown>;
}): Promise<number | null> {
  try {
    const inserted = await db.insert(backtestRuns).values(row).returning({ id: backtestRuns.id });
    return inserted[0]?.id ?? null;
  } catch (err) {
    console.error("[persist] backtest persistence failed", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function recentAlerts(symbol: string, limit = 40) {
  return db.select().from(alerts).where(eq(alerts.symbol, symbol)).orderBy(desc(alerts.at)).limit(limit);
}

export async function recentLevelEvents(symbol: string, limit = 60) {
  return db.select().from(levelEvents).where(eq(levelEvents.symbol, symbol)).orderBy(desc(levelEvents.at)).limit(limit);
}

export async function engineSnapshotCount(): Promise<number> {
  const rows = await db.select({ count: sql<number>`count(*)::int` }).from(engineSnapshots);
  return rows[0]?.count ?? 0;
}

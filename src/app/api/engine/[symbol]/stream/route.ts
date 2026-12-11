import { getAccessToken, getAuthSession } from "@/lib/session";
import { ensureTicker, registerInterest, unregisterInterest, evaluateSymbol, schedulerStatus } from "@/lib/engine/scheduler";
import { getInstrumentState } from "@/lib/engine/store";

export const dynamic = "force-dynamic";

/**
 * GET /api/engine/[symbol]/stream — Server-Sent Events channel that publishes
 * every engine evaluation cycle. The engine publishes only when the output
 * changes structurally or when scores/state move, and each frame carries the
 * authoritative output for that instrument.
 */
export async function GET(request: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }
  const { symbol } = await ctx.params;
  const decoded = decodeURIComponent(symbol);
  const token = await getAccessToken();
  if (!token) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }

  const encoder = new TextEncoder();
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, payload: unknown) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
      };

      send("hello", { symbol: decoded, scheduler: schedulerStatus() });

      registerInterest(decoded, token);
      ensureTicker(token);

      /**
       * Every evaluation cycle is published in full.
       *
       * The previous build compared a signature and fell back to a heartbeat
       * when nothing appeared to change, which left the chart and panels frozen
       * whenever a cycle produced identical scores. Clients need a fresh frame
       * each cycle so they can render the current candle, quote age and cadence
       * countdown even when no structural value moved.
       */
      let lastFrameAt = 0;

      const pushOnce = async () => {
        try {
          const state = getInstrumentState(decoded);
          if (!state.lastOutput) {
            await evaluateSymbol(decoded, token);
            return;
          }
          const nowMs = Date.now();
          const changed = state.lastEvalAt !== null && state.lastEvalAt > lastFrameAt;
          if (changed || nowMs - lastFrameAt >= 10_000) {
            lastFrameAt = nowMs;
            send("engine", state.lastOutput);
          }
        } catch (err) {
          send("error", {
            at: new Date().toISOString(),
            message: err instanceof Error ? err.message : String(err),
          });
        }
      };

      void pushOnce();
      const interval = setInterval(() => void pushOnce(), 10_000);
      const keepAlive = setInterval(() => {
        if (closed) return;
        controller.enqueue(encoder.encode(": keepalive\n\n"));
      }, 15_000);

      request.signal.addEventListener("abort", () => {
        closed = true;
        clearInterval(interval);
        clearInterval(keepAlive);
        unregisterInterest(decoded);
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      closed = true;
      unregisterInterest(decoded);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

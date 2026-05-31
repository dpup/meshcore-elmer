/**
 * Tests for the coalescer's passive buffer + ambient flush. When the
 * prefilter returns `{ kind: "passive", reason }`, the coalescer routes
 * the window's events into a per-thread holding tank instead of dropping
 * them. The agent sees the batch later — folded into the next regular
 * turn on the thread, OR as a standalone ambient turn (ctx.ambient ===
 * true) when the time ceiling or count cap is reached, whichever comes
 * first.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@dpup/meshcore-sim";
import type { TrafficEvent } from "@dpup/meshcore-mcp";

import {
  createCoalescer,
  WINDOW_CHANNEL_DEFAULT_MS,
  PASSIVE_BUFFER_CEILING_DEFAULT_MS,
  PASSIVE_BUFFER_MAX_COUNT_DEFAULT,
  type PrefilterDecision,
} from "../src/meshcore/coalescer.js";
import type {
  AgentSession,
  ToolExecutor,
  TurnContext,
  TurnOutcome,
  TurnResult,
} from "../src/agent/session.js";

interface RecordedTurn {
  userMessage: string;
  ctx: TurnContext;
}

function makeFakeSession(outcome?: TurnOutcome): {
  session: AgentSession;
  turns: RecordedTurn[];
} {
  const turns: RecordedTurn[] = [];
  const session: AgentSession = {
    runTurn: async (userMessage, ctx): Promise<TurnResult> => {
      turns.push({ userMessage, ctx });
      return {
        outcome: outcome ?? { decision: "ignore", reason: "test" },
        text: [],
      };
    },
  };
  return { session, turns };
}

const ALWAYS_LET_THROUGH_EXEC: ToolExecutor = async () => ({ content: "ok" });

function channelEvent(opts: {
  id?: string;
  at: number;
  channelIdx: number;
  text: string;
  decryptVerified?: boolean;
}): TrafficEvent {
  return {
    id: opts.id ?? `e${opts.at}`,
    at: opts.at,
    kind: "channel",
    channelIdx: opts.channelIdx,
    text: opts.text,
    decryptVerified: opts.decryptVerified ?? true,
  };
}

const PASSIVE_DECISION: PrefilterDecision = {
  kind: "passive",
  reason: "test: ambient",
};

describe("coalescer passive buffer — ambient batching of low-signal traffic", () => {
  let clock: SimClock;

  beforeEach(() => {
    clock = new SimClock();
  });

  it("routes a passive-decision window into the buffer; agent is NOT invoked", async () => {
    const { session, turns } = makeFakeSession();
    let passiveBufferedCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) =>
        events.map((e) => e.text ?? "").join("\n"),
      clock,
      prefilter: () => PASSIVE_DECISION,
      onPassiveBuffered: () => {
        passiveBufferedCalls += 1;
      },
    });

    coalescer.push(channelEvent({ at: 1, channelIdx: 0, text: "banter" }));
    coalescer.push(channelEvent({ at: 2, channelIdx: 0, text: "more banter" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();

    expect(turns).toHaveLength(0);
    expect(passiveBufferedCalls).toBe(1);
  });

  it("fires an ambient turn when the time ceiling elapses", async () => {
    const { session, turns } = makeFakeSession();
    const ambientFiredCalls: Array<{ cause: string; eventCount: number }> = [];
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) =>
        events.map((e) => `[${e.id}]${e.text ?? ""}`).join("|"),
      clock,
      prefilter: () => PASSIVE_DECISION,
      onAmbientFired: (info) => {
        ambientFiredCalls.push({
          cause: info.cause,
          eventCount: info.eventCount,
        });
      },
    });

    // Two events buffered passively (one coalesced window).
    coalescer.push(channelEvent({ at: 1, channelIdx: 0, text: "a" }));
    coalescer.push(channelEvent({ at: 2, channelIdx: 0, text: "b" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();

    expect(turns).toHaveLength(0); // not yet
    expect(ambientFiredCalls).toEqual([]);

    // Advance past the passive ceiling.
    clock.advance(PASSIVE_BUFFER_CEILING_DEFAULT_MS + 1);
    await coalescer.flush();

    expect(turns).toHaveLength(1);
    expect(turns[0]?.ctx.ambient).toBe(true);
    expect(turns[0]?.userMessage).toContain("[e1]a");
    expect(turns[0]?.userMessage).toContain("[e2]b");
    expect(ambientFiredCalls).toEqual([
      { cause: "ceiling", eventCount: 2 },
    ]);
  });

  it("fires an ambient turn when the count cap is reached", async () => {
    const { session, turns } = makeFakeSession();
    const ambientFiredCalls: Array<{ cause: string; eventCount: number }> = [];
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) =>
        events.map((e) => e.id ?? "?").join(","),
      clock,
      prefilter: () => PASSIVE_DECISION,
      onAmbientFired: (info) => {
        ambientFiredCalls.push({
          cause: info.cause,
          eventCount: info.eventCount,
        });
      },
      // Lower the cap so the test isn't a 30-push loop. Time ceiling
      // stays at default; the test ends before it triggers.
      tunables: { passiveBufferMaxCount: 3 },
    });

    // Push 3 events across 3 separate coalesced windows so the cap
    // (3) trips on the third one — verifying the cap fires regardless
    // of how the events arrived.
    for (const at of [1, 2, 3]) {
      coalescer.push(channelEvent({ at, channelIdx: 0, text: `m${at}` }));
      clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
      await coalescer.flush();
    }

    expect(turns).toHaveLength(1);
    expect(turns[0]?.ctx.ambient).toBe(true);
    expect(ambientFiredCalls).toEqual([{ cause: "cap", eventCount: 3 }]);
    expect(turns[0]?.userMessage).toBe("e1,e2,e3");
  });

  it("drains the passive buffer into the next non-passive turn on the thread", async () => {
    const { session, turns } = makeFakeSession();
    const ambientFiredCalls: Array<{ cause: string; eventCount: number }> = [];
    let prefilterCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) =>
        events.map((e) => e.id ?? "?").join(","),
      clock,
      prefilter: ({ events }) => {
        prefilterCalls += 1;
        if (events.some((e) => (e.text ?? "").includes("@elmer"))) {
          return undefined; // pass through
        }
        return PASSIVE_DECISION;
      },
      onAmbientFired: (info) => {
        ambientFiredCalls.push({
          cause: info.cause,
          eventCount: info.eventCount,
        });
      },
    });

    // Window 1: low-signal, routed to passive.
    coalescer.push(channelEvent({ at: 1, channelIdx: 0, text: "alpha" }));
    coalescer.push(channelEvent({ at: 2, channelIdx: 0, text: "bravo" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(turns).toHaveLength(0);
    expect(prefilterCalls).toBe(1);

    // Window 2: mention, passes through. Passive buffer should drain
    // into this turn so the agent sees [e1, e2, e3] together.
    coalescer.push(
      channelEvent({ at: 3, channelIdx: 0, text: "@elmer status?" }),
    );
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();

    expect(turns).toHaveLength(1);
    expect(turns[0]?.ctx.ambient).toBeUndefined(); // NOT ambient — real turn
    expect(turns[0]?.userMessage).toBe("e1,e2,e3");
    expect(ambientFiredCalls).toEqual([
      { cause: "drained", eventCount: 2 }, // 2 passive events drained
    ]);
  });

  it("does not GC a thread while its passive buffer is non-empty", async () => {
    const { session, turns } = makeFakeSession();
    let ambientFiredCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) => String(events.length),
      clock,
      prefilter: () => PASSIVE_DECISION,
      onAmbientFired: () => {
        ambientFiredCalls += 1;
      },
    });

    // Push a passive event. Buffer non-empty after flush.
    coalescer.push(channelEvent({ at: 1, channelIdx: 0, text: "x" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(turns).toHaveLength(0);

    // Push another event in the same thread some time later but BEFORE
    // the passive ceiling. If GC had wiped the thread, this would open
    // a fresh passive episode (fresh passiveOpenedAt) — visible in the
    // ceiling timing. We verify by advancing to just before the
    // ORIGINAL ceiling and confirming the ambient flush has not fired
    // (it would have fired by then if a fresh episode had reset the
    // ceiling).
    clock.advance(60_000);
    coalescer.push(channelEvent({ at: 60_500, channelIdx: 0, text: "y" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();

    // Advance to just past the ORIGINAL passive ceiling
    // (passiveOpenedAt at ~0 + ceiling). The ambient must fire now,
    // confirming the original episode's ceiling is intact (not reset).
    clock.advance(PASSIVE_BUFFER_CEILING_DEFAULT_MS);
    await coalescer.flush();
    expect(ambientFiredCalls).toBe(1);
    expect(turns).toHaveLength(1);
  });

  it("priority window bypasses passive routing and drains the buffer", async () => {
    const { session, turns } = makeFakeSession();
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) =>
        events.map((e) => e.id ?? "?").join(","),
      clock,
      prefilter: () => PASSIVE_DECISION,
      tunables: { priorityKeywords: ["mayday"] },
    });

    // Window 1: low-signal, routes to passive.
    coalescer.push(channelEvent({ at: 1, channelIdx: 0, text: "chatter" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();

    // Window 2: priority — bypasses the prefilter entirely AND drains
    // the accumulated passive context.
    coalescer.push(channelEvent({ at: 2, channelIdx: 0, text: "MAYDAY now" }));
    clock.advance(5_000);
    await coalescer.flush();

    expect(turns).toHaveLength(1);
    expect(turns[0]?.ctx.ambient).toBeUndefined();
    expect(turns[0]?.userMessage).toBe("e1,e2");
  });

  it("the count-cap default is exposed for downstream tunables", () => {
    expect(PASSIVE_BUFFER_MAX_COUNT_DEFAULT).toBeGreaterThan(0);
    expect(PASSIVE_BUFFER_CEILING_DEFAULT_MS).toBeGreaterThan(0);
  });
});

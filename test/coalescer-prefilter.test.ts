/**
 * Tests for the coalescer's pre-filter hook + sticky open window. The
 * prefilter lets the bridge cheaply skip `runTurn` on low-signal channel
 * windows (typical use: public-channel banter that doesn't mention the
 * bot or match a watch). Once a real turn runs on a thread, follow-up
 * messages on that thread bypass the prefilter for a configurable
 * sticky open window so conversational context spans the agent's view.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@dpup/meshcore-sim";
import type { TrafficEvent } from "@dpup/meshcore-mcp";

import { createCoalescer } from "../src/meshcore/coalescer.js";
import {
  PREFILTER_OPEN_WINDOW_DEFAULT_MS,
  WINDOW_CHANNEL_DEFAULT_MS,
  WINDOW_DIRECTED_DEFAULT_MS,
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

/** A FakeAgentSession that just records each runTurn and reports ignore. */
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

describe("coalescer prefilter — public-channel chatter is dropped without runTurn", () => {
  let clock: SimClock;

  beforeEach(() => {
    clock = new SimClock();
  });

  afterEach(() => {
    // Sim clock is per-test; nothing to clean.
  });

  it("returns ignore outcome from prefilter ⇒ runTurn is NOT called", async () => {
    const { session, turns } = makeFakeSession();
    let prefilterCalls = 0;
    let prefilteredCount = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) => events.map((e) => e.text ?? "").join("\n"),
      clock,
      prefilter: ({ events }) => {
        prefilterCalls += 1;
        // No event in this window is "interesting" — drop it.
        if (events.some((e) => (e.text ?? "").includes("@elmer"))) {
          return undefined;
        }
        return { decision: "ignore", reason: "prefiltered: not addressed" };
      },
      onPrefiltered: () => {
        prefilteredCount += 1;
      },
    });

    coalescer.push(channelEvent({ at: 1, channelIdx: 0, text: "hello mesh" }));
    coalescer.push(channelEvent({ at: 2, channelIdx: 0, text: "banter" }));

    // Wait past the channel debounce, then flush.
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();

    expect(prefilterCalls).toBe(1);
    expect(prefilteredCount).toBe(1);
    expect(turns).toHaveLength(0);
  });

  it("returns undefined from prefilter ⇒ runTurn IS called and the sticky open window opens", async () => {
    const { session, turns } = makeFakeSession();
    let prefilterCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) => events.map((e) => e.text ?? "").join("\n"),
      clock,
      prefilter: ({ events }) => {
        prefilterCalls += 1;
        if (events.some((e) => (e.text ?? "").includes("@elmer"))) {
          return undefined;
        }
        return { decision: "ignore", reason: "prefiltered: not addressed" };
      },
    });

    // Window 1: a relevant message reaches the agent.
    coalescer.push(
      channelEvent({ at: 1, channelIdx: 0, text: "@elmer status?" }),
    );
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(prefilterCalls).toBe(1);
    expect(turns).toHaveLength(1);

    // Window 2: irrelevant banter arrives WHILE the thread is in its
    // sticky open window — the prefilter must NOT be called, and the
    // agent gets the follow-up.
    coalescer.push(channelEvent({ at: 2, channelIdx: 0, text: "lol ok" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(prefilterCalls).toBe(1); // unchanged — sticky bypassed the prefilter
    expect(turns).toHaveLength(2);
  });

  it("after the sticky open window elapses, the prefilter applies again", async () => {
    const { session, turns } = makeFakeSession();
    let prefilterCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) => events.map((e) => e.text ?? "").join("\n"),
      clock,
      prefilter: ({ events }) => {
        prefilterCalls += 1;
        if (events.some((e) => (e.text ?? "").includes("@elmer"))) {
          return undefined;
        }
        return { decision: "ignore", reason: "prefiltered: not addressed" };
      },
    });

    // Window 1: relevant; runTurn runs; sticky opens.
    coalescer.push(
      channelEvent({ at: 1, channelIdx: 0, text: "@elmer status?" }),
    );
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(turns).toHaveLength(1);
    expect(prefilterCalls).toBe(1);

    // Advance past the open window.
    clock.advance(PREFILTER_OPEN_WINDOW_DEFAULT_MS + 1);

    // Window 2: irrelevant banter — sticky has elapsed, prefilter
    // applies again and drops the window.
    coalescer.push(channelEvent({ at: 100, channelIdx: 0, text: "lol ok" }));
    clock.advance(WINDOW_CHANNEL_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(prefilterCalls).toBe(2);
    expect(turns).toHaveLength(1); // no new turn
  });

  it("does NOT prefilter DM turns — `kind:contact` always reaches the agent", async () => {
    const { session, turns } = makeFakeSession();
    let prefilterCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: e.kind === "contact" ? "contact" : "channel",
        channelIdx: e.channelIdx,
        contactKey: e.sender,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) => events.map((e) => e.text ?? "").join("\n"),
      clock,
      // The bridge's real prefilter returns undefined for non-channel
      // contexts. Here we make sure even an "always drop" prefilter
      // gets to make that call — and the coalescer respects its return
      // value for DMs (returning undefined means "let through").
      prefilter: ({ ctx }) => {
        prefilterCalls += 1;
        if (ctx.kind !== "channel") return undefined;
        return { decision: "ignore", reason: "prefiltered" };
      },
    });

    const dm: TrafficEvent = {
      id: "e1",
      at: 1,
      kind: "contact",
      sender: "f675a8f2c54b",
      text: "ping",
      decryptVerified: true,
    };
    coalescer.push(dm);
    clock.advance(WINDOW_DIRECTED_DEFAULT_MS + 1);
    await coalescer.flush();
    expect(prefilterCalls).toBe(1);
    expect(turns).toHaveLength(1);
  });

  it("priority-lane windows bypass the prefilter entirely", async () => {
    const { session, turns } = makeFakeSession();
    let prefilterCalls = 0;
    const coalescer = createCoalescer({
      session,
      executor: ALWAYS_LET_THROUGH_EXEC,
      buildContext: (e) => ({
        kind: "channel",
        channelIdx: e.channelIdx,
        decryptVerified: e.decryptVerified,
      }),
      formatUserMessage: (events) => events.map((e) => e.text ?? "").join("\n"),
      clock,
      prefilter: () => {
        prefilterCalls += 1;
        return { decision: "ignore", reason: "prefiltered" };
      },
      tunables: { priorityKeywords: ["mayday"] },
    });

    coalescer.push(
      channelEvent({ at: 1, channelIdx: 0, text: "MAYDAY MAYDAY drowning" }),
    );
    // Priority window is short — advance enough.
    clock.advance(5_000);
    await coalescer.flush();
    expect(prefilterCalls).toBe(0); // priority means "skip prefilter"
    expect(turns).toHaveLength(1);
  });
});

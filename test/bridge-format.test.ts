/**
 * Unit tests for the bridge's userMessage formatter — specifically the
 * **ambient window** branch added with the passive-buffer feature.
 * Non-ambient rendering is exercised end-to-end by `bridge.test.ts`,
 * the coalescer tests, and the M3 facade tests; this file pins:
 *
 * - The ambient header signals "no message addressed you directly"
 *   verbatim, so the system-prompt rule the agent reads keys off a
 *   stable string.
 * - Per-event `at=` tags are **relative** when ambient (`5m-ago`,
 *   `now`) rather than absolute timestamps.
 * - Non-ambient calls (omitting ctx or nowMs, or ctx.ambient !== true)
 *   keep the existing format byte-for-byte so the prompt cache stays
 *   warm and existing tests continue to match.
 * - {@link formatRelativeTime} bucketing is sane across all unit
 *   boundaries.
 */

import { describe, expect, it } from "vitest";
import type { TrafficEvent } from "@dpup/meshcore-mcp";

import {
  formatRelativeTime,
  formatUserMessageWindow,
} from "../src/bridge.js";
import type { TurnContext } from "../src/agent/session.js";

function chanEvent(opts: {
  at: number;
  sender?: string;
  text: string;
}): TrafficEvent {
  return {
    id: `e${opts.at}`,
    at: opts.at,
    kind: "channel",
    channelIdx: 3,
    sender: opts.sender,
    text: opts.text,
    decryptVerified: true,
  };
}

describe("formatRelativeTime", () => {
  it("returns 'now' for non-positive deltas", () => {
    expect(formatRelativeTime(0)).toBe("now");
    expect(formatRelativeTime(-50)).toBe("now");
  });

  it("uses seconds under one minute", () => {
    expect(formatRelativeTime(1_000)).toBe("1s-ago");
    expect(formatRelativeTime(59_999)).toBe("59s-ago");
  });

  it("uses minutes under one hour", () => {
    expect(formatRelativeTime(60_000)).toBe("1m-ago");
    expect(formatRelativeTime(12 * 60_000)).toBe("12m-ago");
    expect(formatRelativeTime(59 * 60_000 + 59_000)).toBe("59m-ago");
  });

  it("uses hours under one day", () => {
    expect(formatRelativeTime(60 * 60_000)).toBe("1h-ago");
    expect(formatRelativeTime(23 * 60 * 60_000)).toBe("23h-ago");
  });

  it("uses days at and beyond 24h", () => {
    expect(formatRelativeTime(24 * 60 * 60_000)).toBe("1d-ago");
    expect(formatRelativeTime(7 * 24 * 60 * 60_000)).toBe("7d-ago");
  });

  it("emits no whitespace so the surrounding at=<value> tag stays parseable", () => {
    for (const ms of [0, 999, 1_000, 60_000, 60 * 60_000, 24 * 60 * 60_000]) {
      expect(formatRelativeTime(ms)).not.toMatch(/\s/);
    }
  });
});

describe("formatUserMessageWindow — non-ambient (existing behavior preserved)", () => {
  it("renders a single event with absolute at= tag and no window header", () => {
    const e = chanEvent({ at: 1_500, text: "weather check" });
    const msg = formatUserMessageWindow([e]);
    // Single-event short form: no `window events=` header.
    expect(msg).toBe("channel #3 at=1500 verified=true\nweather check");
  });

  it("renders a multi-event window with `window events=N` header and absolute timestamps", () => {
    const events = [
      chanEvent({ at: 1_000, text: "a" }),
      chanEvent({ at: 2_000, text: "b" }),
    ];
    const msg = formatUserMessageWindow(events);
    expect(msg.startsWith("window events=2\n")).toBe(true);
    expect(msg).toContain("at=1000");
    expect(msg).toContain("at=2000");
    expect(msg).not.toContain("ambient");
  });

  it("ignores ctx and nowMs when ctx.ambient is not true", () => {
    const e = chanEvent({ at: 1_000, text: "x" });
    const ctx: TurnContext = { kind: "channel", channelIdx: 3 };
    expect(formatUserMessageWindow([e], ctx, 999_999)).toBe(
      formatUserMessageWindow([e]),
    );
  });
});

describe("formatUserMessageWindow — ambient branch", () => {
  it("emits the 'no message addressed you directly' header on ambient batches", () => {
    const events = [chanEvent({ at: 100, text: "x" })];
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: 3,
      ambient: true,
    };
    const msg = formatUserMessageWindow(events, ctx, 1_000);
    expect(msg.startsWith(
      "ambient window events=1 — no message addressed you directly",
    )).toBe(true);
  });

  it("renders relative timestamps anchored at nowMs for each event", () => {
    const events = [
      chanEvent({ at: 0, sender: "alice", text: "weather looking grim" }),
      chanEvent({ at: 4 * 60_000, sender: "bob", text: "yeah" }),
      chanEvent({ at: 11 * 60_000 + 30_000, sender: "alice", text: "heading out" }),
    ];
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: 3,
      ambient: true,
    };
    const nowMs = 12 * 60_000;
    const msg = formatUserMessageWindow(events, ctx, nowMs);
    // 12 min ago, 8 min ago, 30 seconds ago (12*60_000 - 11*60_000 - 30_000 = 30_000ms = 30s).
    expect(msg).toContain("at=12m-ago");
    expect(msg).toContain("at=8m-ago");
    expect(msg).toContain("at=30s-ago");
    // No absolute at= values appear.
    expect(msg).not.toContain("at=0 ");
    expect(msg).not.toContain("at=240000");
    // Each event still carries its from= and verified= tags.
    expect(msg).toContain("from=alice");
    expect(msg).toContain("from=bob");
    expect(msg).toContain("verified=true");
  });

  it("treats a missing nowMs as non-ambient (defensive — formatter never throws)", () => {
    const events = [chanEvent({ at: 100, text: "x" })];
    const ctxAmbient: TurnContext = {
      kind: "channel",
      channelIdx: 3,
      ambient: true,
    };
    // ctx.ambient is true but nowMs is undefined ⇒ falls back to the
    // normal format (rather than synthesizing a bogus "now" anchor).
    expect(formatUserMessageWindow(events, ctxAmbient)).toBe(
      formatUserMessageWindow(events),
    );
  });
});

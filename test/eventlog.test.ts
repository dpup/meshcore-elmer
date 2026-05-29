/**
 * M1 unit test — the event log's retention contract (plan §7 "M1", deliverable 3;
 * PRD §4.1 step 3, §7).
 *
 * Asserts the observable behaviour M1 needs: dedupe-by-`id` (a re-record is a
 * no-op), arrival order preserved, `since` windowing on the injected clock,
 * bounded capacity (oldest evicted), and immutable provenance (reads are
 * defensive copies; mutating them never corrupts the log).
 *
 * Time comes from a tiny fake {@link Clock} the test advances by hand — the same
 * injection seam the sim uses, so the log is exercised in virtual time with zero
 * real seconds.
 */

import { describe, expect, it } from "vitest";
import type { Clock, TimerHandle, TrafficEvent } from "@dpup/meshcore-mcp";

import { EventLog } from "../src/meshcore/eventlog.js";

/** A minimal hand-advanced {@link Clock} — only `now()` matters for the log. */
class FakeClock implements Clock {
  constructor(private t = 0) {}
  now(): number {
    return this.t;
  }
  set(t: number): void {
    this.t = t;
  }
  // The log never schedules; these satisfy the interface and must not be used.
  setTimeout(): TimerHandle {
    throw new Error("EventLog must not schedule timers");
  }
  clearTimeout(): void {
    throw new Error("EventLog must not schedule timers");
  }
}

/** Build a verified inbound contact event with the given id/at. */
function evt(id: string, at: number, over: Partial<TrafficEvent> = {}): TrafficEvent {
  return {
    id,
    at,
    kind: "contact",
    decryptVerified: true,
    direction: "in",
    ...over,
  };
}

describe("EventLog (M1)", () => {
  it("records events in arrival order", () => {
    const log = new EventLog(new FakeClock());
    log.record(evt("evt-1", 100));
    log.record(evt("evt-2", 200));
    log.record(evt("evt-3", 300));

    expect(log.recent().map((e) => e.id)).toEqual(["evt-1", "evt-2", "evt-3"]);
    expect(log.size).toBe(3);
  });

  it("dedupes by id — a re-record of the same id is a no-op", () => {
    const log = new EventLog(new FakeClock());
    expect(log.record(evt("evt-1", 100))).toBe(true);
    expect(log.record(evt("evt-2", 200))).toBe(true);
    // Same id re-arrives (e.g. an overlapping pull) — must not double-record.
    expect(log.record(evt("evt-1", 100))).toBe(false);

    expect(log.recent().map((e) => e.id)).toEqual(["evt-1", "evt-2"]);
    expect(log.size).toBe(2);
  });

  it("since() returns events at or after the cutoff, in order", () => {
    const log = new EventLog(new FakeClock());
    log.record(evt("evt-1", 100));
    log.record(evt("evt-2", 200));
    log.record(evt("evt-3", 300));

    expect(log.since(200).map((e) => e.id)).toEqual(["evt-2", "evt-3"]);
    expect(log.since(0).map((e) => e.id)).toEqual(["evt-1", "evt-2", "evt-3"]);
    expect(log.since(301)).toEqual([]);
  });

  it("now() reflects the injected clock — never wall-clock", () => {
    const clock = new FakeClock(1_000);
    const log = new EventLog(clock);
    expect(log.now()).toBe(1_000);
    clock.set(5_000);
    expect(log.now()).toBe(5_000);
  });

  it("is bounded — once at capacity the oldest event is evicted", () => {
    const log = new EventLog(new FakeClock(), { capacity: 2 });
    log.record(evt("evt-1", 100));
    log.record(evt("evt-2", 200));
    log.record(evt("evt-3", 300));

    expect(log.recent().map((e) => e.id)).toEqual(["evt-2", "evt-3"]);
    expect(log.size).toBe(2);
    // The evicted id is forgotten, so it can be recorded afresh later.
    expect(log.record(evt("evt-1", 400))).toBe(true);
    expect(log.recent().map((e) => e.id)).toEqual(["evt-3", "evt-1"]);
  });

  it("hands out defensive copies — mutating a read never corrupts the log", () => {
    const log = new EventLog(new FakeClock());
    log.record(evt("evt-1", 100, { text: "hello" }));

    const read = log.recent();
    const first = read[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    first.text = "tampered";
    first.id = "evt-hacked";

    const reread = log.recent();
    const rereadFirst = reread[0];
    expect(rereadFirst).toBeDefined();
    expect(rereadFirst?.text).toBe("hello");
    expect(rereadFirst?.id).toBe("evt-1");
  });

  it("rejects a non-positive capacity", () => {
    expect(() => new EventLog(new FakeClock(), { capacity: 0 })).toThrow(RangeError);
    expect(() => new EventLog(new FakeClock(), { capacity: -1 })).toThrow(RangeError);
  });
});

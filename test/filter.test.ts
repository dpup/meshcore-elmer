/**
 * M1 unit test — the relevance filter's fixed structural rules (plan §7 "M1",
 * "Filter unit test"; PRD §4.1 step 2, §5.4).
 *
 * A table over **every** `TrafficKind` and **both** `direction`s, asserting
 * exactly which events pass and which are dropped:
 *
 * - **pass:** decrypt-verified `contact` / `channel`, `direction:"in"` (and the
 *   absent-direction default, treated as inbound);
 * - **drop:** `advert` / `raw` / `channelData` (structural noise, never verified),
 *   and any `direction:"out"` (the §5.4 self-echo layer-1 drop) — including an
 *   otherwise-relevant verified contact/channel we transmitted.
 *
 * The `direction:"out"` case is unit-tested here, not in the integration test:
 * the sim cannot emit an outbound event without a send, and that path arrives in
 * M4. The filter is pure, so a synthetic table is the right level for it.
 *
 * Assertions are on the observable boolean result, never internals.
 */

import { describe, expect, it } from "vitest";
import type { TrafficEvent, TrafficKind } from "@dpup/meshcore-mcp";

import { filterRelevant, isRelevant } from "../src/meshcore/filter.js";

/** Build a synthetic {@link TrafficEvent} — only the structural fields matter. */
function evt(over: Partial<TrafficEvent> & Pick<TrafficEvent, "kind">): TrafficEvent {
  return {
    id: over.id ?? "evt-x",
    at: over.at ?? 1_000,
    decryptVerified: over.decryptVerified ?? false,
    ...over,
  };
}

interface Row {
  /** What the row asserts, for the test name. */
  name: string;
  /** The synthetic event. */
  event: TrafficEvent;
  /** Expected {@link isRelevant} result. */
  relevant: boolean;
}

const KINDS: TrafficKind[] = [
  "contact",
  "channel",
  "channelData",
  "advert",
  "raw",
];

const table: Row[] = [
  // --- the keepers: verified human messages, inbound ---
  {
    name: "verified inbound contact message",
    event: evt({ kind: "contact", decryptVerified: true, direction: "in", sender: "ab12" }),
    relevant: true,
  },
  {
    name: "verified inbound channel message",
    event: evt({ kind: "channel", decryptVerified: true, direction: "in", channelIdx: 2 }),
    relevant: true,
  },
  {
    name: "verified contact message with no direction (defaults inbound)",
    event: evt({ kind: "contact", decryptVerified: true }),
    relevant: true,
  },
  {
    name: "verified channel message with no direction (defaults inbound)",
    event: evt({ kind: "channel", decryptVerified: true, channelIdx: 0 }),
    relevant: true,
  },

  // --- structural noise: never verified, always dropped ---
  {
    name: "advert (unverified) inbound",
    event: evt({ kind: "advert", decryptVerified: false, direction: "in" }),
    relevant: false,
  },
  {
    name: "raw datagram (unverified) inbound",
    event: evt({ kind: "raw", decryptVerified: false, direction: "in", rssi: -90 }),
    relevant: false,
  },
  {
    name: "channelData (unverified channel bytes) inbound",
    event: evt({ kind: "channelData", decryptVerified: false, direction: "in", channelIdx: 1 }),
    relevant: false,
  },

  // --- self-echo (§5.4 layer 1): direction:"out" dropped, even when verified ---
  {
    name: "our own outbound verified contact message (self-echo)",
    event: evt({ kind: "contact", decryptVerified: true, direction: "out", sender: "self" }),
    relevant: false,
  },
  {
    name: "our own outbound verified channel message (self-echo)",
    event: evt({ kind: "channel", decryptVerified: true, direction: "out", channelIdx: 2 }),
    relevant: false,
  },

  // --- defensive: a contact/channel marked unverified must not pass on kind alone ---
  {
    name: "contact kind but decryptVerified false (must drop)",
    event: evt({ kind: "contact", decryptVerified: false, direction: "in" }),
    relevant: false,
  },
  {
    name: "channel kind but decryptVerified false (must drop)",
    event: evt({ kind: "channel", decryptVerified: false, direction: "in" }),
    relevant: false,
  },
];

describe("relevance filter — isRelevant() table (M1)", () => {
  for (const row of table) {
    it(`${row.relevant ? "keeps" : "drops"}: ${row.name}`, () => {
      expect(isRelevant(row.event)).toBe(row.relevant);
    });
  }

  it("covers every TrafficKind in the table", () => {
    const covered = new Set(table.map((r) => r.event.kind));
    for (const k of KINDS) {
      expect(covered.has(k)).toBe(true);
    }
  });

  it("covers both directions (in and out) in the table", () => {
    const directions = new Set(table.map((r) => r.event.direction));
    expect(directions.has("in")).toBe(true);
    expect(directions.has("out")).toBe(true);
  });
});

describe("relevance filter — filterRelevant() batch (M1)", () => {
  it("keeps only the relevant events and preserves input order", () => {
    const kept = filterRelevant(table.map((r) => r.event));
    const expected = table.filter((r) => r.relevant).map((r) => r.event);
    expect(kept).toEqual(expected);
  });

  it("returns an empty array for an all-noise batch", () => {
    const noise = [
      evt({ kind: "advert" }),
      evt({ kind: "raw" }),
      evt({ kind: "channelData", channelIdx: 0 }),
    ];
    expect(filterRelevant(noise)).toEqual([]);
  });
});

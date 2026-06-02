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

import {
  createFilter,
  filterRelevant,
  isRelevant,
  isRelevantWithHome,
  isSelfBySender,
} from "../src/meshcore/filter.js";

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

// ---------------------------------------------------------------------------
// M5 — layer-2 self-echo: drop events whose `sender` is a hex prefix of the
// home node's own public key (PRD §5.4, plan §7 "M5"). Covers: full-key
// match, prefix match, no match, missing sender, mixed case.
// ---------------------------------------------------------------------------

describe("layer-2 self-echo — isSelfBySender (M5)", () => {
  const HOME_KEY =
    "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

  it("matches the full home key as sender", () => {
    const e = evt({
      kind: "contact",
      decryptVerified: true,
      sender: HOME_KEY,
    });
    expect(isSelfBySender(e, HOME_KEY)).toBe(true);
  });

  it("matches a hex prefix of the home key as sender (PRD §9.2 — pubKeyPrefix)", () => {
    const e = evt({
      kind: "contact",
      decryptVerified: true,
      sender: HOME_KEY.slice(0, 12),
    });
    expect(isSelfBySender(e, HOME_KEY)).toBe(true);
  });

  it("matches case-insensitively (uppercase sender vs. lowercase home)", () => {
    const e = evt({
      kind: "contact",
      decryptVerified: true,
      sender: HOME_KEY.slice(0, 12).toUpperCase(),
    });
    expect(isSelfBySender(e, HOME_KEY)).toBe(true);
  });

  it("does NOT match an unrelated sender", () => {
    const e = evt({
      kind: "contact",
      decryptVerified: true,
      sender: "deadbeefcafe",
    });
    expect(isSelfBySender(e, HOME_KEY)).toBe(false);
  });

  it("does NOT match when sender is absent", () => {
    const e = evt({
      kind: "channel",
      decryptVerified: true,
      channelIdx: 0,
    });
    expect(isSelfBySender(e, HOME_KEY)).toBe(false);
  });

  it("does NOT match when sender is empty/whitespace", () => {
    const e = evt({
      kind: "contact",
      decryptVerified: true,
      sender: "  ",
    });
    expect(isSelfBySender(e, HOME_KEY)).toBe(false);
  });
});

describe("layer-2 self-echo — isRelevantWithHome + createFilter (M5)", () => {
  const HOME_KEY =
    "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  const OTHER_KEY = "deadbeefcafebabe1234567890abcdef";

  it("layer-1 still applies when no home key is provided", () => {
    const out = evt({
      kind: "contact",
      decryptVerified: true,
      direction: "out",
      sender: "self",
    });
    expect(isRelevantWithHome(out, undefined)).toBe(false);
  });

  it("drops verified inbound contact whose sender prefix-matches home", () => {
    const echo = evt({
      kind: "contact",
      decryptVerified: true,
      direction: "in",
      sender: HOME_KEY.slice(0, 12),
    });
    expect(isRelevant(echo)).toBe(true); // layer-1 passes…
    expect(isRelevantWithHome(echo, HOME_KEY)).toBe(false); // …layer-2 drops.
  });

  it("keeps verified inbound contact from a different sender", () => {
    const real = evt({
      kind: "contact",
      decryptVerified: true,
      direction: "in",
      sender: OTHER_KEY,
    });
    expect(isRelevantWithHome(real, HOME_KEY)).toBe(true);
  });

  it("layer-2 is a no-op when no home key is supplied (M1 contract)", () => {
    const f = createFilter();
    const real = evt({
      kind: "contact",
      decryptVerified: true,
      direction: "in",
      sender: HOME_KEY.slice(0, 12),
    });
    // Without a home key the prefix-match cannot fire — layer-1 keeps it.
    expect(f.predicate(real)).toBe(true);
  });

  it("createFilter({ homePublicKey }) drops layer-2 self-echo in a batch", () => {
    const f = createFilter({ homePublicKey: HOME_KEY });
    const events = [
      evt({
        kind: "contact",
        decryptVerified: true,
        direction: "in",
        sender: OTHER_KEY,
        text: "hi",
      }),
      evt({
        kind: "contact",
        decryptVerified: true,
        direction: "in",
        sender: HOME_KEY.slice(0, 12),
        text: "echo of our own send",
      }),
      evt({
        kind: "channel",
        decryptVerified: true,
        direction: "in",
        channelIdx: 0,
        text: "channel chatter",
      }),
    ];
    const kept = f.filter(events);
    expect(kept.map((e) => e.text)).toEqual(["hi", "channel chatter"]);
  });
});

// ---------------------------------------------------------------------------
// Admin-wire-reply suppression — regression for the production incident
// where SIERRA Mission Outpost's "OK" admin ACK leaked into the contact
// stream, fired a coalesced turn, and the agent cross-wired the DM
// confirmation back to the original operator.
// ---------------------------------------------------------------------------

describe("admin-wire-reply suppression — isRelevant drops device ACK shapes", () => {
  const adminAckCases: { name: string; text: string }[] = [
    { name: "exact 'OK'", text: "OK" },
    { name: "lowercase 'ok'", text: "ok" },
    { name: "mixed-case 'Ok'", text: "Ok" },
    { name: "padded ' OK '", text: " OK " },
    { name: "ERR prefix bare", text: "ERR:" },
    { name: "ERR prefix with detail", text: "ERR: bad state" },
    { name: "ERR lowercase prefix", text: "err: foo" },
  ];

  it.each(adminAckCases)("drops contact event with text=%s", ({ text }) => {
    const event = evt({
      kind: "contact",
      decryptVerified: true,
      direction: "in",
      sender: "dc2bd827c96d",
      text,
    });
    expect(isRelevant(event)).toBe(false);
  });

  const humanCases: { name: string; text: string }[] = [
    { name: "'OK got it'", text: "OK got it" },
    { name: "'ok thanks'", text: "ok thanks" },
    { name: "'OK?'", text: "OK?" },
    { name: "'OKra is great'", text: "OKra is great" },
    { name: "ordinary DM", text: "is the home node ok?" },
    { name: "errand mention", text: "running an errand" },
  ];

  it.each(humanCases)(
    "keeps contact event with human-shaped text=%s",
    ({ text }) => {
      const event = evt({
        kind: "contact",
        decryptVerified: true,
        direction: "in",
        sender: "abcdef123456",
        text,
      });
      expect(isRelevant(event)).toBe(true);
    },
  );

  it("only filters contact-kind events (channel posts of 'OK' are kept)", () => {
    // The leak is companion-protocol-specific to admin replies, which
    // arrive as `kind: "contact"`. A channel post that happens to be
    // "OK" is a human posting; don't drop it.
    const channelOk = evt({
      kind: "channel",
      decryptVerified: true,
      direction: "in",
      channelIdx: 0,
      text: "OK",
    });
    expect(isRelevant(channelOk)).toBe(true);
  });

  it("empty / whitespace-only / undefined text is not specifically dropped by this rule", () => {
    // It still gets dropped by other layers, but `isLikelyAdminWireReply`
    // itself returns false on empty text — proves the filter doesn't
    // false-positive on no-text events.
    const empty = evt({
      kind: "contact",
      decryptVerified: true,
      direction: "in",
      sender: "abc",
      text: "",
    });
    // Empty-string text isn't OK-shaped; the relevance result is true
    // (it passes structural relevance — only the upper layers drop
    // text-empty events).
    expect(isRelevant(empty)).toBe(true);
  });
});

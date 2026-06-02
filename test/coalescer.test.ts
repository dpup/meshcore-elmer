/**
 * M5 acceptance tests — the conversation-policy coalescer (PRD §5; plan §7
 * "M5"). All seven scenarios from the M5 brief, driven entirely on virtual
 * time via {@link SimClock.advance} — no `await new Promise(r =>
 * setTimeout(r, ...))` waits anywhere.
 *
 * The harness here is the smaller of the two options: it drives the
 * coalescer directly with synthetic {@link TrafficEvent}s and a
 * {@link FakeAgentSession}, asserting on the fake's recorded turns and the
 * coalescer's observable effects. The seventh scenario — self-echo layer 2
 * — uses the full sim-server harness because the layer-2 drop happens in
 * the ingestion filter, before the coalescer.
 *
 * The coalescer's defaults (PRD §5.6) are deliberately used as-is in these
 * tests: `WINDOW_CHANNEL=30s`, `WINDOW_DIRECTED=12s`, `MAX_WAIT=90s`,
 * `REFRACTORY=120s`, `PRIORITY_WINDOW=3s`. The numbers in each assertion
 * trace directly back to those defaults.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  at,
  channel,
  contact,
  defineWorld,
  deriveNodeKey,
  node,
  scenario,
  SimClock,
} from "@dpup/meshcore-sim";
import type { Scenario } from "@dpup/meshcore-sim";
import type { TrafficEvent } from "@dpup/meshcore-mcp";

import { Bridge, buildContextFromEvent, formatUserMessageWindow } from "../src/bridge.js";
import { createTools } from "../src/agent/tools.js";
import {
  CHANNEL_BURST_TOKENS_DEFAULT,
  createCoalescer,
  MAX_WAIT_DEFAULT_MS,
  PRIORITY_WINDOW_DEFAULT_MS,
  WINDOW_CHANNEL_DEFAULT_MS,
  WINDOW_DIRECTED_DEFAULT_MS,
} from "../src/meshcore/coalescer.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import type { TurnOutcome } from "../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

// ---------------------------------------------------------------------------
// Direct coalescer harness — a SimClock + FakeAgentSession + synthetic events.
// ---------------------------------------------------------------------------

/** A constant DM sender (hex prefix; PRD §9.2). */
const ALICE_PUBKEY = "ab12cd34ef56";

/** Build a synthetic verified DM event from "alice" with monotonic ids. */
function dmEvent(seq: number, at: number, text: string): TrafficEvent {
  return {
    id: `evt-${seq}`,
    at,
    kind: "contact",
    decryptVerified: true,
    direction: "in",
    sender: ALICE_PUBKEY,
    text,
  };
}

/** Build a synthetic verified channel event on slot 3. */
function channelEvent(seq: number, at: number, text: string): TrafficEvent {
  return {
    id: `evt-${seq}`,
    at,
    kind: "channel",
    decryptVerified: true,
    direction: "in",
    channelIdx: 3,
    text,
  };
}

/**
 * Build a {@link Harness} that drives a coalescer directly: a {@link SimClock},
 * a {@link FakeAgentSession}, and a minimal stub executor passed straight to
 * {@link createCoalescer}. The coalescer itself owns the §5.4 refractory
 * wrap (it dispatches through an internal wrapper before reaching the inner
 * executor) — so the harness does **not** wrap the executor; it hands the
 * raw stub in exactly as `src/index.ts` does in production.
 *
 * Tests `push()` synthetic events, `clock.advance()` virtual time, then
 * `await flush()` to ensure the turn chain has fully resolved before
 * assertions.
 */
interface Harness {
  clock: SimClock;
  session: FakeAgentSession;
  /** Records every `send_mesh_message` call the inner executor saw. */
  sendCalls: { target: string; text: string }[];
  /** The `report_outcome` recordings. */
  recordedOutcomes: TurnOutcome[];
  /** Push an event into the coalescer. */
  push: (event: TrafficEvent) => void;
  /** Drain any open window and quiesce the turn chain. */
  flush: () => Promise<void>;
  /** Get whether `canTransmit` is currently true for a thread. */
  canTransmit: (threadKey: string) => boolean;
}

function makeHarness(opts?: {
  priorityKeywords?: string[];
  channelBurstTokens?: number;
  channelRefillIntervalMs?: number;
}): Harness {
  const clock = new SimClock();
  const session = new FakeAgentSession();
  const sendCalls: { target: string; text: string }[] = [];
  const recordedOutcomes: TurnOutcome[] = [];

  // Minimal executor that mimics the tool facade's wire for our scripted
  // tools: `send_mesh_message` records into sendCalls and returns a
  // non-error content (so the coalescer's internal noteTransmit fires);
  // `report_outcome` is captured into recordedOutcomes; everything else is
  // a stub error. The coalescer wraps this internally with its refractory
  // gate — the harness hands the raw executor in just like production does.
  const executor = async (
    name: string,
    input: unknown,
  ): Promise<{ content: string; outcome?: TurnOutcome }> => {
    if (name === "send_mesh_message") {
      const i = (input ?? {}) as { target?: string; text?: string };
      sendCalls.push({ target: i.target ?? "", text: i.text ?? "" });
      return { content: `sent kind=contact text=${JSON.stringify(i.text ?? "")}` };
    }
    if (name === "report_outcome") {
      const i = (input ?? {}) as { decision?: string; reason?: string };
      const outcome: TurnOutcome = {
        decision: (i.decision as TurnOutcome["decision"]) ?? "ignore",
        reason: i.reason ?? "",
      };
      recordedOutcomes.push(outcome);
      return { content: "ok", outcome };
    }
    return { content: `error: unstubbed tool ${name}` };
  };

  const coalescer = createCoalescer({
    session,
    executor,
    buildContext: (event) => buildContextFromEvent(event),
    formatUserMessage: (events) => formatUserMessageWindow(events),
    clock,
    tunables: {
      priorityKeywords: opts?.priorityKeywords ?? [],
      channelBurstTokens: opts?.channelBurstTokens,
      channelRefillIntervalMs: opts?.channelRefillIntervalMs,
    },
  });

  return {
    clock,
    session,
    sendCalls,
    recordedOutcomes,
    push: (event) => coalescer.push(event),
    flush: async () => {
      await coalescer.flush();
    },
    canTransmit: (threadKey) => coalescer.canTransmit(threadKey),
  };
}

/**
 * Advance the SimClock by `ms` and flush microtasks between fine slices so
 * scheduled callbacks (and the awaited continuation of fired turns) settle
 * before the next slice. Mirrors the sim-server helper's strategy.
 */
async function advance(clock: SimClock, ms: number): Promise<void> {
  const step = 250;
  let elapsed = 0;
  while (elapsed < ms) {
    const slice = Math.min(step, ms - elapsed);
    clock.advance(slice);
    elapsed += slice;
    for (let i = 0; i < 32; i++) await Promise.resolve();
  }
  for (let i = 0; i < 32; i++) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// 1. Burst coalescing — three DMs in 5s ⇒ ONE turn with all three texts.
// ---------------------------------------------------------------------------

describe("M5 coalescer — burst coalescing into one turn (PRD §5.2)", () => {
  it("three DMs within 5s on one thread fire exactly one turn whose userMessage contains all three texts", async () => {
    const h = makeHarness();
    // Script one turn ending in `reply` so refractory arms.
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: ALICE_PUBKEY, text: "ack" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "burst handled" },
          },
        ],
        outcome: { decision: "reply", reason: "burst handled" },
      }),
    );

    // Three messages from alice over 5 virtual seconds.
    h.push(dmEvent(1, 0, "hello"));
    await advance(h.clock, 2_000);
    h.push(dmEvent(2, 2_000, "are you there"));
    await advance(h.clock, 3_000);
    h.push(dmEvent(3, 5_000, "respond please"));
    // Now advance past WINDOW_DIRECTED (12s) from the last event so the
    // debounce fires (since we last pushed at virtual t=5s, advance another
    // 13s and the 12s debounce will have elapsed at t=17s).
    await advance(h.clock, WINDOW_DIRECTED_DEFAULT_MS + 1_000);
    await h.flush();

    // Exactly one turn ran — all three texts were inside its userMessage.
    expect(h.session.turns).toHaveLength(1);
    const userMessage = h.session.turns[0]?.userMessage ?? "";
    expect(userMessage).toContain("hello");
    expect(userMessage).toContain("are you there");
    expect(userMessage).toContain("respond please");

    // Recorded outcome is the scripted one.
    expect(h.recordedOutcomes).toEqual([
      { decision: "reply", reason: "burst handled" },
    ]);
    expect(h.sendCalls).toEqual([{ target: ALICE_PUBKEY, text: "ack" }]);
  });
});

// ---------------------------------------------------------------------------
// 2. MAX_WAIT cap — steady drip every (WINDOW_DIRECTED-1)s never relaxes the
// debounce; the window must fire at MAX_WAIT after the first event.
// ---------------------------------------------------------------------------

describe("M5 coalescer — MAX_WAIT cap under a steady drip (PRD §5.2)", () => {
  it("a message every (WINDOW_DIRECTED-1)s on one thread fires at MAX_WAIT (90s) from the first event", async () => {
    const h = makeHarness();
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "no need to reply" },
          },
        ],
        outcome: { decision: "ignore", reason: "no need to reply" },
      }),
    );

    // Each event arrives (WINDOW_DIRECTED-1)=11s after the previous one, so
    // the debounce timer keeps resetting forever. The first event lands at
    // virtual t=0; MAX_WAIT (90s) is the cap.
    const drip = WINDOW_DIRECTED_DEFAULT_MS - 1_000;
    let seq = 1;
    let t = 0;
    h.push(dmEvent(seq++, t, "drip-1"));
    // Drive enough drips to span > MAX_WAIT, asserting the turn fires
    // strictly before debounce would on its own.
    while (t < MAX_WAIT_DEFAULT_MS - drip) {
      await advance(h.clock, drip);
      t += drip;
      h.push(dmEvent(seq++, t, `drip-${seq - 1}`));
      // No turn should have fired yet — assert continuously.
      expect(h.session.turns).toHaveLength(0);
    }

    // Now advance to just past MAX_WAIT from the first event.
    const remaining = MAX_WAIT_DEFAULT_MS - t + 500;
    await advance(h.clock, remaining);
    await h.flush();

    // Exactly one turn ran — the MAX_WAIT cap fired even though debounce
    // had been continuously reset.
    expect(h.session.turns).toHaveLength(1);
    // The userMessage contains every drip up to the cap.
    const userMessage = h.session.turns[0]?.userMessage ?? "";
    expect(userMessage).toContain("drip-1");
    expect(userMessage).toContain(`drip-${seq - 1}`);
    expect(h.recordedOutcomes).toEqual([
      { decision: "ignore", reason: "no need to reply" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. `hold` re-arms — first turn returns hold; another event later; second
// turn fires with the original messages PLUS the new one; second turn's
// scripted outcome (`reply`) drives transmit.
// ---------------------------------------------------------------------------

describe("M5 coalescer — `hold` re-arms the buffer (PRD §5.3)", () => {
  it("hold preserves the buffer; the next event joins it; the second turn sees all three messages", async () => {
    const h = makeHarness();
    // Turn 1: returns `hold` after seeing two messages — script no tool
    // calls except `report_outcome` so the buffer fires once.
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: { decision: "hold", reason: "looks like more is coming" },
          },
        ],
        outcome: { decision: "hold", reason: "looks like more is coming" },
      }),
    );
    // Turn 2: reply with a send.
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: ALICE_PUBKEY, text: "thanks for the context" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "now we can answer" },
          },
        ],
        outcome: { decision: "reply", reason: "now we can answer" },
      }),
    );

    h.push(dmEvent(1, 0, "first part"));
    await advance(h.clock, 2_000);
    h.push(dmEvent(2, 2_000, "second part"));
    // Trigger turn 1 by advancing past WINDOW_DIRECTED. The debounce fires
    // at t=2_000+WINDOW_DIRECTED=14_000; this advance takes us to t=15_000
    // so turn 1's hold-rebuffer-and-arm chain has resolved.
    await advance(h.clock, WINDOW_DIRECTED_DEFAULT_MS + 1_000);

    // After turn 1, exactly one turn has fired. We deliberately do NOT
    // call `flush()` here — `flush` is documented to drain every open
    // window, and a `hold`-re-armed thread is an open window. A live
    // check between turns asserts what the coalescer chose autonomously.
    expect(h.session.turns).toHaveLength(1);
    expect(h.recordedOutcomes).toEqual([
      { decision: "hold", reason: "looks like more is coming" },
    ]);
    // No transmission happened in turn 1 — `hold` does not send.
    expect(h.sendCalls).toEqual([]);

    // A new event lands while the thread is `hold`-re-armed. The hold-arm
    // restarted the debounce against virtual t≈14s, so a fresh push at
    // t=16s resets the debounce again and the second turn fires after
    // WINDOW_DIRECTED.
    h.push(dmEvent(3, 16_000, "here is the rest"));
    // Advance past the new debounce → second window fires.
    await advance(h.clock, WINDOW_DIRECTED_DEFAULT_MS + 1_000);
    await h.flush();

    expect(h.session.turns).toHaveLength(2);
    const turn2UserMessage = h.session.turns[1]?.userMessage ?? "";
    // The second turn's userMessage contains the original two PLUS the new.
    expect(turn2UserMessage).toContain("first part");
    expect(turn2UserMessage).toContain("second part");
    expect(turn2UserMessage).toContain("here is the rest");

    expect(h.recordedOutcomes).toEqual([
      { decision: "hold", reason: "looks like more is coming" },
      { decision: "reply", reason: "now we can answer" },
    ]);
    expect(h.sendCalls).toEqual([
      { target: ALICE_PUBKEY, text: "thanks for the context" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 4. Channel burst budget (PRD §5.4 reframed as a leaky-bucket): a thread
// can transmit up to `CHANNEL_BURST_TOKENS_DEFAULT` (3) times in quick
// succession; the (burst+1)th transmit is blocked at the executor; after one
// `CHANNEL_REFILL_INTERVAL_DEFAULT_MS` (60 s) passes, a token refills and
// the next transmit unblocks. Channel-only by design — DMs are not budgeted
// (scenario 4b below).
// ---------------------------------------------------------------------------

describe("M5 coalescer — channel burst budget throttles sustained transmission (PRD §5.4)", () => {
  it("burst of channel transmits up to capacity is fine; the next is blocked; one refill interval later it unblocks", async () => {
    // Use a long refill interval so the burst phase drains the bucket
    // cleanly — the per-event window cadence (WINDOW_CHANNEL ≈ 30 s) would
    // otherwise straddle the default 60 s refill and let the bucket sneak
    // a token back mid-burst. The default refill rate is exercised by the
    // production-wiring regression in test/bridge-refractory.test.ts.
    const refillMs = 10 * 60 * 1000; // 10 minutes
    const h = makeHarness({ channelRefillIntervalMs: refillMs });
    // Use one channel event per turn; the script replies each time. Drive
    // CAPACITY + 1 turns to drain and overshoot, then advance one refill
    // interval and drive one more to confirm the unblock.
    const cap = CHANNEL_BURST_TOKENS_DEFAULT;
    for (let n = 0; n < cap + 2; n++) {
      h.session.script(
        scriptTurn({
          tools: [
            {
              name: "send_mesh_message",
              input: { target: "#3", text: `reply ${n + 1}` },
            },
            { name: "report_outcome", input: { decision: "reply", reason: "answered" } },
          ],
          outcome: { decision: "reply", reason: "answered" },
        }),
      );
    }

    // Burst: CAPACITY transmits all succeed. Drive each turn by pushing an
    // event and advancing past WINDOW_CHANNEL + 1 s.
    for (let n = 0; n < cap; n++) {
      h.push(channelEvent(n + 1, n * 60_000, `hello ${n + 1}`));
      await advance(h.clock, WINDOW_CHANNEL_DEFAULT_MS + 1_000);
      await h.flush();
    }
    expect(h.session.turns).toHaveLength(cap);
    expect(h.sendCalls).toHaveLength(cap);
    expect(h.sendCalls.map((c) => c.text)).toEqual(
      Array.from({ length: cap }, (_, i) => `reply ${i + 1}`),
    );
    // Bucket is now empty.
    expect(h.canTransmit("channel:3")).toBe(false);

    // (CAPACITY + 1)th transmit attempt — drive another event quickly so the
    // bucket hasn't refilled. Send must be blocked at the executor seam.
    h.push(channelEvent(cap + 1, cap * 60_000 + 1_000, "still talking"));
    await advance(h.clock, WINDOW_CHANNEL_DEFAULT_MS + 1_000);
    await h.flush();

    expect(h.session.turns).toHaveLength(cap + 1);
    expect(h.sendCalls).toHaveLength(cap); // no new transmit
    const blockedTurn = h.session.turns[cap];
    const blockedSend = blockedTurn?.calls.find(
      (c) => c.name === "send_mesh_message",
    );
    expect(blockedSend?.result?.content).toMatch(
      /^error: send_mesh_message blocked by refractory/,
    );

    // Wait one full refill interval, then a fresh window — one token should
    // have refilled, so the next transmit goes through.
    await advance(h.clock, refillMs);
    h.push(channelEvent(cap + 2, cap * 60_000 + refillMs + 2_000, "after refill"));
    await advance(h.clock, WINDOW_CHANNEL_DEFAULT_MS + 1_000);
    await h.flush();

    expect(h.session.turns).toHaveLength(cap + 2);
    expect(h.sendCalls).toHaveLength(cap + 1);
    const refilledSend = h.session.turns[cap + 1]?.calls.find(
      (c) => c.name === "send_mesh_message",
    );
    expect(refilledSend?.result?.content).not.toMatch(/^error:/);
    // And the bucket is empty again — one token was just consumed.
    expect(h.canTransmit("channel:3")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4b. **DMs are NOT refractory-bound** — refractory in PRD §5.4 is about
// shared-airtime channels. A 1-1 direct message is the operator addressing
// the bot and expects responses to flow. The coalescer must let two
// consecutive DM replies on the same thread go through without blocking the
// second.
// ---------------------------------------------------------------------------

describe("M5 coalescer — direct messages are not refractory-bound (PRD §5.4 nuance)", () => {
  it("two DM replies within REFRACTORY both transmit; canTransmit stays true", async () => {
    const h = makeHarness();
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: ALICE_PUBKEY, text: "first reply" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "answered" },
          },
        ],
        outcome: { decision: "reply", reason: "answered" },
      }),
    );
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: ALICE_PUBKEY, text: "second reply" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "follow-up" },
          },
        ],
        outcome: { decision: "reply", reason: "follow-up" },
      }),
    );

    h.push(dmEvent(1, 0, "anyone there"));
    await advance(h.clock, WINDOW_DIRECTED_DEFAULT_MS + 1_000);
    await h.flush();

    expect(h.session.turns).toHaveLength(1);
    expect(h.sendCalls).toEqual([
      { target: ALICE_PUBKEY, text: "first reply" },
    ]);
    // DM thread — no refractory armed.
    expect(h.canTransmit(`contact:${ALICE_PUBKEY}`)).toBe(true);

    // A follow-up DM well inside what *would* be REFRACTORY on a channel.
    h.push(dmEvent(2, 20_000, "how's my signal"));
    await advance(h.clock, WINDOW_DIRECTED_DEFAULT_MS + 1_000);
    await h.flush();

    expect(h.session.turns).toHaveLength(2);
    // The second send went through — both replies transmitted.
    expect(h.sendCalls).toEqual([
      { target: ALICE_PUBKEY, text: "first reply" },
      { target: ALICE_PUBKEY, text: "second reply" },
    ]);
    const turn2 = h.session.turns[1];
    const sendCall = turn2?.calls.find((c) => c.name === "send_mesh_message");
    expect(sendCall?.result?.content).not.toMatch(/^error:/);
  });
});

// ---------------------------------------------------------------------------
// 5. Priority lane bypasses the window — a DM whose text contains a priority
// keyword fires after PRIORITY_WINDOW (3s), well under WINDOW_DIRECTED.
// Bonus: a priority message during refractory still transmits.
// ---------------------------------------------------------------------------

describe("M5 coalescer — priority lane bypasses the window (PRD §5.5)", () => {
  it("priority-keyword channel post fires after PRIORITY_WINDOW; bucket is bypassed even when empty", async () => {
    // Channel thread because the burst budget only applies to channels. We
    // first drain the bucket with CAPACITY routine transmits, then assert
    // that a priority message still transmits even though `canTransmit` is
    // false for non-priority traffic.
    const cap = CHANNEL_BURST_TOKENS_DEFAULT;
    // Long refill so the burst phase actually drains the bucket (the
    // default 60 s would refill mid-burst as the per-event window straddles
    // each interval). Priority bypass is exercised AT-empty-bucket below.
    const h = makeHarness({
      priorityKeywords: ["mayday", "emergency"],
      channelRefillIntervalMs: 10 * 60 * 1000,
    });

    // CAPACITY routine reply turns to drain the bucket.
    for (let n = 0; n < cap; n++) {
      h.session.script(
        scriptTurn({
          tools: [
            { name: "send_mesh_message", input: { target: "#3", text: "ok" } },
            { name: "report_outcome", input: { decision: "reply", reason: "routine" } },
          ],
          outcome: { decision: "reply", reason: "routine" },
        }),
      );
    }
    // The priority turn that must still transmit.
    h.session.script(
      scriptTurn({
        tools: [
          { name: "send_mesh_message", input: { target: "#3", text: "copy your mayday, going hot" } },
          { name: "report_outcome", input: { decision: "reply", reason: "emergency override" } },
        ],
        outcome: { decision: "reply", reason: "emergency override" },
      }),
    );

    for (let n = 0; n < cap; n++) {
      h.push(channelEvent(n + 1, n * 60_000, `routine ${n + 1}`));
      await advance(h.clock, WINDOW_CHANNEL_DEFAULT_MS + 1_000);
      await h.flush();
    }
    expect(h.session.turns).toHaveLength(cap);
    // The bucket is now empty (regular traffic would be blocked).
    expect(h.canTransmit("channel:3")).toBe(false);

    // A priority-keyword event arrives while the bucket is empty.
    h.push(channelEvent(cap + 1, cap * 60_000 + 1_000, "MAYDAY MAYDAY, taking on water"));
    // Advance only PRIORITY_WINDOW (3 s) — well under WINDOW_CHANNEL (30 s).
    await advance(h.clock, PRIORITY_WINDOW_DEFAULT_MS + 500);
    await h.flush();

    // The turn fired well before WINDOW_CHANNEL would have closed.
    expect(h.session.turns).toHaveLength(cap + 1);
    // The send went through — priority bypassed the empty bucket.
    const prioritySend = h.session.turns[cap]?.calls.find(
      (c) => c.name === "send_mesh_message",
    );
    expect(prioritySend?.result?.content).not.toMatch(/^error:/);
    expect(h.sendCalls[h.sendCalls.length - 1]?.text).toBe(
      "copy your mayday, going hot",
    );
  });

  it("priority-keyword DM (no prior refractory) fires after PRIORITY_WINDOW only", async () => {
    const h = makeHarness({ priorityKeywords: ["emergency"] });
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "noted" },
          },
        ],
        outcome: { decision: "ignore", reason: "noted" },
      }),
    );
    h.push(dmEvent(1, 0, "emergency at the dam"));
    // Advance only just past PRIORITY_WINDOW.
    await advance(h.clock, PRIORITY_WINDOW_DEFAULT_MS + 500);
    await h.flush();
    expect(h.session.turns).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 6. Crosstalk absorption — two messages on a channel (a question, then a
// human answer in-window) and the scripted agent emits `ignore`; nothing
// transmits. WINDOW_CHANNEL (30s) governs.
// ---------------------------------------------------------------------------

describe("M5 coalescer — crosstalk absorption on a channel (PRD §5.2)", () => {
  it("a question + human answer in one window ⇒ ignore; no transmit", async () => {
    const h = makeHarness();
    h.session.script(
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: {
              decision: "ignore",
              reason: "humans resolved it themselves",
            },
          },
        ],
        outcome: {
          decision: "ignore",
          reason: "humans resolved it themselves",
        },
      }),
    );

    h.push(channelEvent(1, 0, "what is the repeater status?"));
    await advance(h.clock, 5_000);
    h.push(channelEvent(2, 5_000, "it came back up 10 minutes ago"));
    // Advance past WINDOW_CHANNEL (30s) from the last event.
    await advance(h.clock, WINDOW_CHANNEL_DEFAULT_MS + 1_000);
    await h.flush();

    expect(h.session.turns).toHaveLength(1);
    const userMessage = h.session.turns[0]?.userMessage ?? "";
    // Both messages are inside one userMessage.
    expect(userMessage).toContain("what is the repeater status?");
    expect(userMessage).toContain("it came back up 10 minutes ago");
    // No transmit.
    expect(h.sendCalls).toEqual([]);
    expect(h.recordedOutcomes).toEqual([
      { decision: "ignore", reason: "humans resolved it themselves" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 7. Self-echo layer 2 — a contact event whose `sender` prefix-matches the
// home pubkey is dropped by the filter. Driven through the full sim-server
// harness, because layer-2 lives in the ingestion filter (before the
// coalescer). No turn fires, no event in the event log.
// ---------------------------------------------------------------------------

function selfEchoWorld() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/**
 * Two contact-message events: one from "home" (the home node itself, simulating
 * a layer-2 self-echo on the wire) and one from "alice". The home-from-alice
 * filter must drop the home-from-home echo and keep the alice one.
 *
 * The sim does not naturally produce a message *from* the home node arriving
 * inbound; we use the verified `kind:"message"` from "home" to simulate the
 * adversarial scenario: an event whose sender prefix-matches the home key.
 */
function selfEchoScenario(): Scenario {
  return scenario([
    at("1s", { kind: "message", from: "home", text: "self-echo from home" }),
    at("2s", { kind: "message", from: "alice", text: "real human question" }),
  ]);
}

describe("M5 coalescer — self-echo layer 2 (PRD §5.4)", () => {
  let harness: SimServer | undefined;
  let client: MeshcoreMcpClient | undefined;
  let bridge: Bridge | undefined;

  afterEach(async () => {
    if (bridge !== undefined) {
      await bridge.stop();
      bridge = undefined;
    }
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (harness !== undefined) {
      await harness.cleanup();
      harness = undefined;
    }
  });

  it("a contact event whose sender prefix-matches the home pubkey is dropped by the filter — no turn, no log entry", async () => {
    harness = await makeSimServer({
      world: selfEchoWorld(),
      scenario: selfEchoScenario(),
    });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    const eventLog = new EventLog(harness.clock);
    const recordedOutcomes: TurnOutcome[] = [];
    const recorder = Bridge.createRecorder();
    const { executor } = createTools({
      mcp,
      eventLog,
      recordOutcome: (outcome) => {
        recordedOutcomes.push(outcome);
        recorder.recordOutcome(outcome);
      },
      homeNodeName: "test-home",
    });

    // Only one scripted turn — for the real alice message. If layer 2 fails,
    // the FakeAgentSession will throw "no scripted turns remaining" on the
    // second turn, which surfaces clearly.
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "noted alice's question" },
          },
        ],
        outcome: { decision: "ignore", reason: "noted alice's question" },
      }),
    ]);

    const errors: unknown[] = [];
    // Pre-resolve the home pubkey from the sim's deterministic derivation so
    // we can pin the layer-2 drop deterministically.
    const homeKey = deriveNodeKey("home");

    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
    });

    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      sink: coalescer,
      homePublicKey: homeKey,
      onError: (err) => {
        errors.push(err);
      },
    });
    recorder.attach(bridge);

    await bridge.start();
    // Drive past both events plus the directed window so any coalesced
    // turn would fire.
    await harness.advance(`${5_000 + WINDOW_DIRECTED_DEFAULT_MS}ms`);
    await harness.flush();
    await bridge.flush();

    // Exactly one turn fired — for alice — not the home self-echo.
    expect(session.turns).toHaveLength(1);
    expect(session.turns[0]?.userMessage ?? "").toContain(
      "real human question",
    );
    expect(session.turns[0]?.userMessage ?? "").not.toContain(
      "self-echo from home",
    );

    // The event log holds only the alice event — the home self-echo never
    // made it past the filter.
    const logged = eventLog.recent();
    expect(logged.map((e) => e.text)).toEqual(["real human question"]);
    expect(logged.some((e) => e.text === "self-echo from home")).toBe(false);

    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 8. Autonomous-turn `send_mesh_message` regression — the autonomous ctx
// (`{kind: "autonomous"}`) carries no thread, but the SEND's target does. The
// coalescer must derive the channel thread key from the SEND input so:
//   (a) the channel's leaky-bucket budget decrements (no airtime free pass),
//   (b) the recipient thread's prefilter sticky window opens (operator replies
//       reach the agent without being dropped as ambient chatter).
// ---------------------------------------------------------------------------

describe("M5 coalescer — autonomous-turn send derives thread key from target (PRD §5.4 / prefilter)", () => {
  it("an autonomous turn that sends `#5` decrements channel:5 bucket and opens the channel:5 prefilter sticky window", async () => {
    const clock = new SimClock();
    const session = new FakeAgentSession();
    const sendCalls: { target: string; text: string }[] = [];
    const prefilterCalls: { threadKey: string }[] = [];

    const executor = async (
      name: string,
      input: unknown,
    ): Promise<{ content: string; outcome?: TurnOutcome }> => {
      if (name === "send_mesh_message") {
        const i = (input ?? {}) as { target?: string; text?: string };
        sendCalls.push({ target: i.target ?? "", text: i.text ?? "" });
        return {
          content: `sent kind=channel text=${JSON.stringify(i.text ?? "")}`,
        };
      }
      if (name === "report_outcome") {
        const i = (input ?? {}) as { decision?: string; reason?: string };
        const outcome: TurnOutcome = {
          decision: (i.decision as TurnOutcome["decision"]) ?? "ignore",
          reason: i.reason ?? "",
        };
        return { content: "ok", outcome };
      }
      return { content: `error: unstubbed tool ${name}` };
    };

    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock,
      // A prefilter that always drops — so a subsequent ambient channel:5
      // event will reach the agent ONLY if the sticky window opened on the
      // autonomous send. Without the fix, the prefilter drops the reply.
      prefilter: ({ ctx }) => {
        const key =
          ctx.kind === "channel" ? `channel:${ctx.channelIdx}` : "?";
        prefilterCalls.push({ threadKey: key });
        return { decision: "ignore", reason: "prefiltered" };
      },
    });

    // The autonomous turn: send `#5`, then ignore. The send carries no ctx
    // thread (autonomous), so the fix must read the channel index from the
    // SEND target.
    session.script(
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: "#5", text: "autonomous announce" },
          },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "announced" },
          },
        ],
        outcome: { decision: "ignore", reason: "announced" },
      }),
    );

    // Drive the autonomous turn.
    await coalescer.runAutonomousTurn("scheduled tick");
    for (let i = 0; i < 32; i++) await Promise.resolve();

    // The send went through (it isn't blocked — bucket starts full).
    expect(sendCalls).toEqual([
      { target: "#5", text: "autonomous announce" },
    ]);

    // (a) Bucket on channel:5 decremented. The default capacity is
    //     CHANNEL_BURST_TOKENS_DEFAULT; after one consume we still have
    //     >=1 token, so canTransmit is still true — but consuming
    //     `cap - 1` more transmits MUST drain it, proving the autonomous
    //     send actually drew from the same bucket as coalesced traffic.
    expect(coalescer.canTransmit("channel:5")).toBe(true);
    const cap = CHANNEL_BURST_TOKENS_DEFAULT;
    // Drain the bucket from inside the coalescer by issuing further
    // autonomous sends. (cap - 1) more transmits ⇒ bucket empty.
    for (let n = 1; n < cap; n++) {
      session.script(
        scriptTurn({
          tools: [
            {
              name: "send_mesh_message",
              input: { target: "#5", text: `again ${n}` },
            },
            {
              name: "report_outcome",
              input: { decision: "ignore", reason: "still going" },
            },
          ],
          outcome: { decision: "ignore", reason: "still going" },
        }),
      );
      await coalescer.runAutonomousTurn(`tick ${n}`);
      for (let i = 0; i < 32; i++) await Promise.resolve();
    }
    expect(sendCalls).toHaveLength(cap);
    expect(coalescer.canTransmit("channel:5")).toBe(false);

    // (b) Sticky prefilter window on channel:5 opened. An ambient
    //     non-priority message on channel:5 within the sticky window
    //     must reach the agent (one more scripted turn) instead of being
    //     prefiltered into ignore. If the sticky window did NOT open,
    //     the prefilter would short-circuit the window and no further
    //     scripted turn would consume.
    session.script(
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "saw reply" },
          },
        ],
        outcome: { decision: "ignore", reason: "saw reply" },
      }),
    );
    const turnsBefore = session.turns.length;
    const prefilterBefore = prefilterCalls.length;
    coalescer.push({
      id: "reply-1",
      at: clock.now(),
      kind: "channel",
      decryptVerified: true,
      direction: "in",
      channelIdx: 5,
      text: "got it, thanks",
    });
    await advance(clock, WINDOW_CHANNEL_DEFAULT_MS + 1_000);
    await coalescer.flush();

    // A real turn ran (prefilter was skipped, sticky window held).
    expect(session.turns).toHaveLength(turnsBefore + 1);
    expect(prefilterCalls.length).toBe(prefilterBefore);
    expect(session.turns[turnsBefore]?.ctx.kind).toBe("channel");
  });

  it("an autonomous turn that sends to a contact name does NOT throw and the send proceeds (refractory/sticky skipped — out of scope)", async () => {
    // Contact targets aren't parseable to a thread key (we'd need name
    // resolution against the home contact book). The fix's pragmatic
    // scope: skip refractory + sticky for autonomous DMs. The send
    // itself must still go through unchanged.
    const clock = new SimClock();
    const session = new FakeAgentSession();
    const sendCalls: { target: string; text: string }[] = [];

    const executor = async (
      name: string,
      input: unknown,
    ): Promise<{ content: string; outcome?: TurnOutcome }> => {
      if (name === "send_mesh_message") {
        const i = (input ?? {}) as { target?: string; text?: string };
        sendCalls.push({ target: i.target ?? "", text: i.text ?? "" });
        return { content: `sent kind=contact text=${JSON.stringify(i.text ?? "")}` };
      }
      if (name === "report_outcome") {
        const i = (input ?? {}) as { decision?: string; reason?: string };
        const outcome: TurnOutcome = {
          decision: (i.decision as TurnOutcome["decision"]) ?? "ignore",
          reason: i.reason ?? "",
        };
        return { content: "ok", outcome };
      }
      return { content: `error: unstubbed tool ${name}` };
    };

    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock,
    });

    session.script(
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: "alice", text: "are you ok?" },
          },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "asked" },
          },
        ],
        outcome: { decision: "ignore", reason: "asked" },
      }),
    );

    await coalescer.runAutonomousTurn("check on alice");
    for (let i = 0; i < 32; i++) await Promise.resolve();

    expect(sendCalls).toEqual([{ target: "alice", text: "are you ok?" }]);
  });
});

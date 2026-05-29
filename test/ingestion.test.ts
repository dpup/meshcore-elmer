/**
 * M1 integration acceptance test — inbound ingestion end-to-end over the
 * sim-backed `meshcore-mcp` stack (plan §7 "M1 — Done when", "Acceptance tests";
 * PRD §4.1).
 *
 * Drives a real `@dpup/meshcore-mcp` server (via {@link makeSimServer}) with a
 * scenario producing a **mix** of traffic — a verified contact message, a
 * verified channel message, an `advert`, and an **unverified** channel datagram
 * (`channelData`) — as the virtual clock advances. The bridge's full M1 pipeline
 * (subscribe → notify-then-pull → dedupe-by-`id` → filter → event log) runs over
 * the same MCP client it uses in production; only the transport differs (plan §4).
 *
 * Asserts the M1 contract on **observable results**:
 * - the event log holds **exactly** the verified contact/channel messages —
 *   advert and channelData filtered out;
 * - in **arrival order**, with **no repeated `id`** (deduped);
 * - and that advancing the `SimClock` in steps **replays them in virtual time**
 *   (zero real seconds) — asserted by measuring wall-clock elapsed.
 *
 * A second test pins the **dedupe** guarantee directly: overlapping pulls / a
 * second notification round must not double-record an event.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  at,
  channel,
  contact,
  defineWorld,
  node,
  scenario,
} from "@dpup/meshcore-sim";
import type { Scenario } from "@dpup/meshcore-sim";

import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import { startIngestion } from "../src/meshcore/ingestion.js";
import type { Ingestion } from "../src/meshcore/ingestion.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/**
 * A world with a home node, a contact (alice), and a public channel at slot 3 so
 * a verified channel message has somewhere to land.
 */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("Alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/**
 * A mixed timeline: a verified contact DM, a verified channel message, an advert,
 * and an unverified channel datagram — spread across ~6s so the fine-step advance
 * stamps each near its own fire time.
 */
function mixedScenario(): Scenario {
  return scenario([
    at("1s", { kind: "message", from: "alice", text: "anyone copy on net?" }),
    at("2s", { kind: "channelMessage", channel: 3, from: "alice", text: "weather check" }),
    at("3s", { kind: "advert", nodeId: "alice" }),
    // verified:false → an unverified channelData datagram (no decoded text) — dropped.
    at("4s", { kind: "channelMessage", channel: 3, text: "garbled", verified: false, snr: 5 }),
  ]);
}

describe("inbound ingestion over the sim-backed stack (M1)", () => {
  let harness: SimServer | undefined;
  let client: MeshcoreMcpClient | undefined;
  let ingestion: Ingestion | undefined;

  afterEach(async () => {
    if (ingestion !== undefined) {
      await ingestion.stop();
      ingestion = undefined;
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

  it("logs exactly the verified messages, deduped, in arrival order — in virtual time", async () => {
    harness = await makeSimServer({ world: world(), scenario: mixedScenario() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // Start ingestion on the harness's SimClock, then drive the timeline.
    ingestion = await startIngestion({ client: mcp, clock: harness.clock });

    const wallStart = performance.now();
    // Advance past the whole scenario in fine virtual-time steps; each step's
    // microtask flush lets the notify-then-pull pump run and settle.
    await harness.advance("6s");
    // Let the final serialized pull/listener settle.
    await harness.flush();
    const wallElapsed = performance.now() - wallStart;

    const events = ingestion.eventLog.recent();

    // Exactly the two verified human messages — advert + channelData filtered.
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.kind)).toEqual(["contact", "channel"]);
    expect(events.every((e) => e.decryptVerified)).toBe(true);
    expect(events.map((e) => e.text)).toEqual([
      "anyone copy on net?",
      "weather check",
    ]);

    // No advert / channelData leaked in.
    expect(events.some((e) => e.kind === "advert")).toBe(false);
    expect(events.some((e) => e.kind === "channelData")).toBe(false);

    // No repeated id (deduped), and arrival order is non-decreasing by `at`.
    const ids = events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    const ats = events.map((e) => e.at);
    for (let i = 1; i < ats.length; i++) {
      const prev = ats[i - 1] as number;
      const cur = ats[i] as number;
      expect(cur).toBeGreaterThanOrEqual(prev);
    }

    // 6 virtual seconds replayed in well under a real second — proving the sim
    // drove this in virtual time, not real time.
    expect(wallElapsed).toBeLessThan(2_000);
  });

  it("does not double-record across overlapping pulls / repeated notifications (dedupe)", async () => {
    harness = await makeSimServer({
      world: world(),
      scenario: scenario([
        at("1s", { kind: "message", from: "alice", text: "one" }),
        at("2s", { kind: "message", from: "alice", text: "two" }),
      ]),
    });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    ingestion = await startIngestion({ client: mcp, clock: harness.clock });

    // Drive the two messages, then advance again through an idle span: the idle
    // advance produces no new traffic, so a re-pull (cursor re-includes the
    // same-`at` tail) must surface nothing new — the dedupe guarantee.
    await harness.advance("3s");
    await harness.flush();

    const afterFirst = ingestion.eventLog.recent().map((e) => e.id);
    expect(afterFirst).toHaveLength(2);
    expect(new Set(afterFirst).size).toBe(2);

    // Force additional notification/pull rounds by advancing quiet time; some
    // pulls re-window the existing tail (at >= cursor), exercising the overlap.
    await harness.advance("3s");
    await harness.flush();

    const afterSecond = ingestion.eventLog.recent().map((e) => e.id);
    // Still exactly the same two events — no duplicates introduced.
    expect(afterSecond).toEqual(afterFirst);
    expect(new Set(afterSecond).size).toBe(afterSecond.length);
  });
});

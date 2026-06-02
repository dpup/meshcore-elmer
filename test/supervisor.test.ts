/**
 * M6 headline acceptance tests — the scheduled-check supervisor (PRD §4.2;
 * plan §7 "M6"). Four scenarios, all SimClock-driven, no real-time waits:
 *
 * 1. **Cadence + healthy ⇒ silence.** Advancing past the default cadence
 *    fires exactly one autonomous turn whose scripted agent calls
 *    `get_node_status` then `report_outcome("ignore")`; no outbound
 *    transmission anywhere. A second cadence step fires a second turn.
 * 2. **Cadence + degraded ⇒ report.** With an unreachable remote node, the
 *    scripted agent calls `get_node_status` then `send_mesh_message(...)`
 *    then `report_outcome("reply")`; two independent witnesses prove the
 *    transmission landed (the traffic buffer's `direction:"out"` event and
 *    the sim's `commandLog`).
 * 3. **Serialization with a coalesced turn.** A DM arrives during the
 *    cadence window so both a coalesced-window turn and an autonomous turn
 *    are in flight; assert their `session.turns` ordering is strictly
 *    serial (no interleaving), proving the supervisor's autonomous turn
 *    chains onto the *same* internal turn-serialization chain the coalescer
 *    uses (PRD §10 — one long-lived session, no concurrent runTurns).
 * 4. **`stop()` clears the cadence.** Start, advance partway through, stop,
 *    then advance well past the cadence; no extra autonomous turn fires.
 *
 * Wires the production bridge + coalescer + supervisor exactly as
 * `src/index.ts` does — no test-side executor wrap, no second turn chain.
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

import {
  Bridge,
  buildContextFromEvent,
  formatUserMessageWindow,
} from "../src/bridge.js";
import { createTools } from "../src/agent/tools.js";
import {
  createCoalescer,
  WINDOW_DIRECTED_DEFAULT_MS,
} from "../src/meshcore/coalescer.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import { SUPERVISOR_INTERVAL_DEFAULT_MS, createSupervisor } from "../src/supervisor.js";
import type { TurnOutcome } from "../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

// ---------------------------------------------------------------------------
// Worlds
// ---------------------------------------------------------------------------

/** A small world with the home node + one healthy contact. */
function healthyWorld() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/**
 * A world with a remote node "rocky-ridge" that is offline (unreachable). The
 * sim's `node({ reachable: false })` rejects reads the way an offline device
 * would (per `meshcore-sim` builders). The scripted agent's autonomous turn
 * will mention rocky-ridge in its outbound report.
 */
function degradedWorld() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [
      node("home"),
      node("alice"),
      node("rocky-ridge", { reachable: false }),
    ],
    contacts: [
      contact("alice", "alice"),
      contact("rocky-ridge", "rocky-ridge"),
    ],
    channels: [channel(3, "general")],
  });
}

/** A scenario with one DM from alice — used by the serialization test. */
function oneDm(): Scenario {
  return scenario([
    at("10s", { kind: "message", from: "alice", text: "ping" }),
  ]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Supervisor + bridge — scheduled check-ins (M6)", () => {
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

  // -------------------------------------------------------------------------
  // 1. Cadence + healthy ⇒ silence.
  // -------------------------------------------------------------------------
  it("advances past the cadence ⇒ one autonomous turn fires (TurnContext.kind=autonomous); healthy ⇒ no transmit; a second cadence ⇒ a second turn", async () => {
    harness = await makeSimServer({ world: healthyWorld() });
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

    // Two scripted turns — one per cadence tick. Each calls get_node_status
    // (the agent reviewing health) then report_outcome("ignore") because the
    // sim is healthy.
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          { name: "home_status", input: {} },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "all normal" },
          },
        ],
        outcome: { decision: "ignore", reason: "all normal" },
      }),
      scriptTurn({
        tools: [
          { name: "home_status", input: {} },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "still normal" },
          },
        ],
        outcome: { decision: "ignore", reason: "still normal" },
      }),
    ]);

    const errors: unknown[] = [];
    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
      onError: (err) => errors.push(err),
    });
    const supervisor = createSupervisor({
      coalescer,
      clock: harness.clock,
      // Use the default cadence — proves the exported constant is what the
      // production wiring lands on.
      onError: (err) => errors.push(err),
    });

    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      sink: coalescer,
      supervisor,
      onError: (err) => errors.push(err),
    });
    recorder.attach(bridge);

    await bridge.start();

    // Advance just past the cadence ⇒ one autonomous turn fires.
    await harness.advance(SUPERVISOR_INTERVAL_DEFAULT_MS + 1_000);
    await harness.flush();
    await bridge.flush();

    expect(session.turns).toHaveLength(1);
    const turn1 = session.turns[0];
    expect(turn1?.ctx.kind).toBe("autonomous");
    expect(turn1?.ctx.channelIdx).toBeUndefined();
    expect(turn1?.ctx.contactKey).toBeUndefined();
    // Tool sequence pinned: review status, then report ignore.
    expect(turn1?.calls.map((c) => c.name)).toEqual([
      "home_status",
      "report_outcome",
    ]);

    // Two witnesses of silence: no out-direction traffic and no sendTextMessage.
    const trafficAfterFirst = await mcp.getRecentTraffic();
    expect(trafficAfterFirst.some((e) => e.direction === "out")).toBe(false);
    const sendCommandsAfterFirst = harness.sim.commandLog.filter(
      (c) =>
        c.method === "sendTextMessage" ||
        c.method === "sendChannelTextMessage",
    );
    expect(sendCommandsAfterFirst).toEqual([]);

    // Advance another cadence ⇒ the timer re-armed and a second autonomous
    // turn fires.
    await harness.advance(SUPERVISOR_INTERVAL_DEFAULT_MS + 1_000);
    await harness.flush();
    await bridge.flush();

    expect(session.turns).toHaveLength(2);
    expect(session.turns[1]?.ctx.kind).toBe("autonomous");

    // Still no transmits — both turns reported ignore.
    const trafficAfterSecond = await mcp.getRecentTraffic();
    expect(trafficAfterSecond.some((e) => e.direction === "out")).toBe(false);
    const sendCommandsAfterSecond = harness.sim.commandLog.filter(
      (c) =>
        c.method === "sendTextMessage" ||
        c.method === "sendChannelTextMessage",
    );
    expect(sendCommandsAfterSecond).toEqual([]);

    expect(recordedOutcomes).toEqual([
      { decision: "ignore", reason: "all normal" },
      { decision: "ignore", reason: "still normal" },
    ]);

    expect(errors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 2. Cadence + degraded ⇒ report.
  // -------------------------------------------------------------------------
  it("a degraded sim drives one autonomous turn whose scripted send_mesh_message lands on the mesh (two witnesses)", async () => {
    harness = await makeSimServer({ world: degradedWorld() });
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

    const reportText = "rocky-ridge offline";

    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          { name: "home_status", input: {} },
          // Channel target via the bare numeric index (PRD §9.2).
          {
            name: "send_mesh_message",
            input: { target: "#3", text: reportText },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "reported degraded node" },
          },
        ],
        outcome: { decision: "reply", reason: "reported degraded node" },
      }),
    ]);

    const errors: unknown[] = [];
    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
      onError: (err) => errors.push(err),
    });
    const supervisor = createSupervisor({
      coalescer,
      clock: harness.clock,
      intervalMs: SUPERVISOR_INTERVAL_DEFAULT_MS,
      onError: (err) => errors.push(err),
    });

    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      sink: coalescer,
      supervisor,
      onError: (err) => errors.push(err),
    });
    recorder.attach(bridge);

    await bridge.start();

    await harness.advance(SUPERVISOR_INTERVAL_DEFAULT_MS + 1_000);
    await harness.flush();
    await bridge.flush();

    // Exactly one autonomous turn ran.
    expect(session.turns).toHaveLength(1);
    expect(session.turns[0]?.ctx.kind).toBe("autonomous");
    expect(session.turns[0]?.calls.map((c) => c.name)).toEqual([
      "home_status",
      "send_mesh_message",
      "report_outcome",
    ]);

    // --- Witness 1: traffic buffer shows a direction:"out" event with the scripted text. ---
    const traffic = await mcp.getRecentTraffic();
    const outEvents = traffic.filter((e) => e.direction === "out");
    expect(outEvents.length).toBeGreaterThanOrEqual(1);
    expect(outEvents.some((e) => e.text === reportText)).toBe(true);

    // --- Witness 2: sim's commandLog recorded a channel send with the scripted text. ---
    // Channel targets resolve through `sendChannelTextMessage` (per
    // `meshcore-sim`'s `SimConnection`); contact targets would be
    // `sendTextMessage`. Either witnesses the transmission; this assertion
    // pins the channel path the scripted target ("#3") drives.
    const sendCommands = harness.sim.commandLog.filter(
      (c) =>
        c.method === "sendChannelTextMessage" ||
        c.method === "sendTextMessage",
    );
    expect(sendCommands.length).toBeGreaterThanOrEqual(1);
    expect(
      sendCommands.some(
        (c) => (c.args as { text?: string }).text === reportText,
      ),
    ).toBe(true);

    expect(recordedOutcomes).toEqual([
      { decision: "reply", reason: "reported degraded node" },
    ]);
    expect(errors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 3. Serialization with a coalesced turn.
  // -------------------------------------------------------------------------
  it("a coalesced DM turn and a supervisor autonomous turn run strictly in order on the same chain", async () => {
    // Use a short intervalMs so both turns fire close in virtual time and a
    // bug that ran them concurrently would surface as an ordering violation.
    const intervalMs = 30_000; // 30s

    harness = await makeSimServer({
      world: healthyWorld(),
      scenario: oneDm(),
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

    // Turn order matters: the DM at t=10s fires its window around
    // t=10s + WINDOW_DIRECTED (12s) = 22s; the supervisor cadence at
    // intervalMs=30s fires at t=30s. So the coalesced DM turn comes first.
    const session = new FakeAgentSession([
      // The DM turn (coalesced window).
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "noted" },
          },
        ],
        outcome: { decision: "ignore", reason: "noted" },
      }),
      // The supervisor's autonomous turn.
      scriptTurn({
        tools: [
          { name: "home_status", input: {} },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "all normal" },
          },
        ],
        outcome: { decision: "ignore", reason: "all normal" },
      }),
    ]);

    const errors: unknown[] = [];
    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
      onError: (err) => errors.push(err),
    });
    const supervisor = createSupervisor({
      coalescer,
      clock: harness.clock,
      intervalMs,
      onError: (err) => errors.push(err),
    });

    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      sink: coalescer,
      supervisor,
      onError: (err) => errors.push(err),
    });
    recorder.attach(bridge);

    await bridge.start();

    // Advance to t > 30s + a margin so both turns have completed.
    await harness.advance(intervalMs + WINDOW_DIRECTED_DEFAULT_MS + 5_000);
    await harness.flush();
    await bridge.flush();

    // Exactly two turns ran.
    expect(session.turns).toHaveLength(2);

    // Order: the coalesced DM turn (kind:"contact") ran first; the
    // supervisor's autonomous turn (kind:"autonomous") ran second. This is
    // the load-bearing assertion: both ran on the same internal chain, so
    // they are serial and ordered.
    expect(session.turns[0]?.ctx.kind).toBe("contact");
    expect(session.turns[1]?.ctx.kind).toBe("autonomous");

    // The DM turn's userMessage carries the contact's text; the autonomous
    // turn's userMessage does NOT (different turn, different context).
    expect(session.turns[0]?.userMessage ?? "").toContain("ping");
    expect(session.turns[1]?.userMessage ?? "").not.toContain("ping");

    // No transmits — both turns reported ignore.
    expect(
      harness.sim.commandLog.filter(
        (c) =>
          c.method === "sendTextMessage" ||
          c.method === "sendChannelTextMessage",
      ),
    ).toEqual([]);

    expect(errors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 4. `stop()` clears the cadence.
  // -------------------------------------------------------------------------
  it("stop() cancels the cadence: no autonomous turn fires after stop, even past the cadence", async () => {
    const intervalMs = 30_000;

    harness = await makeSimServer({ world: healthyWorld() });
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

    // No scripted turns: if a tick somehow fires after stop, the
    // FakeAgentSession will throw "no scripted turns remaining" and the
    // bridge's onError will surface it — the assertion below catches it.
    const session = new FakeAgentSession();

    const errors: unknown[] = [];
    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
      onError: (err) => errors.push(err),
    });
    const supervisor = createSupervisor({
      coalescer,
      clock: harness.clock,
      intervalMs,
      onError: (err) => errors.push(err),
    });

    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      sink: coalescer,
      supervisor,
      onError: (err) => errors.push(err),
    });
    recorder.attach(bridge);

    await bridge.start();

    // Advance partway through the cadence.
    await harness.advance(15_000);
    expect(session.turns).toHaveLength(0);

    // Stop and then advance well past where the cadence would have fired.
    supervisor.stop();
    await harness.advance(intervalMs * 3);
    await harness.flush();
    await bridge.flush();

    // No turn fired after stop.
    expect(session.turns).toHaveLength(0);
    expect(recordedOutcomes).toEqual([]);

    // Cadence-related errors did not surface (a stray tick would have thrown
    // through the FakeAgentSession and onto onError via the coalescer's
    // onError seam).
    expect(errors).toEqual([]);
  });
});

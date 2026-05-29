/**
 * Regression test for the M5 refractory-enforcement defect (PRD §5.4).
 *
 * This test wires the **production** bridge + coalescer exactly the way
 * `src/index.ts` does: the bridge takes the raw executor + the coalescer as
 * `sink`; there is no test-side executor wrap. If the bridge's wiring fails
 * to thread the coalescer's refractory gate through the executor seam (the
 * defect the M5 verifier caught — `BridgeInputs.coalescer` was used only on
 * the fallback trivial-sink path, and the production path with
 * `sink: coalescer` never wrapped the executor), this test fails because
 * the **second** `send_mesh_message` reaches the device after a `reply`
 * just armed refractory.
 *
 * The test drives:
 *
 * 1. A DM from alice → wait past WINDOW_DIRECTED → the coalescer fires one
 *    turn whose script calls `send_mesh_message` then `report_outcome(reply)`.
 *    Refractory is now armed on `contact:<aliceKey>`.
 * 2. A second DM from alice → wait past WINDOW_DIRECTED → the coalescer
 *    fires a second turn whose script calls `send_mesh_message` again.
 *
 * Asserts:
 *
 * - The second `send_mesh_message` returns an error-shaped `ToolResult`
 *   prefixed with `"error: send_mesh_message blocked by refractory ..."`.
 * - The sim's `commandLog` records **exactly one** `sendTextMessage` call —
 *   the first reply got through, the second was blocked at the executor
 *   seam and never reached the device.
 *
 * No `wrappedExecutor` / holder pattern: the harness gives the bridge the
 * raw `executor` from `createTools(...)` and the raw `coalescer` from
 * `createCoalescer(...)`. Everything else is the production wiring.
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
import type { TurnOutcome } from "../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/** A small world with a single contact "alice" we can DM the home node from. */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/** Two DMs from alice, the second well inside the refractory window. */
function twoDms(): Scenario {
  return scenario([
    at("1s", { kind: "message", from: "alice", text: "first ping" }),
    // The second arrives 20s after the first — well under REFRACTORY (120s).
    // It also arrives after the first window's debounce closes (the first
    // window fires at t ≈ 1s + WINDOW_DIRECTED = 13s).
    at("30s", { kind: "message", from: "alice", text: "second ping" }),
  ]);
}

describe("Bridge + coalescer — production wiring enforces refractory (M5 regression)", () => {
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

  it("a second DM within REFRACTORY produces a refractory-blocked send and ONE sendTextMessage on the sim", async () => {
    harness = await makeSimServer({ world: world(), scenario: twoDms() });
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
    });

    // Two scripted turns. Each tries to send_mesh_message + report reply.
    // If refractory is enforced at the executor seam, the second turn's
    // send returns error-shaped; the second `report_outcome(reply)` then
    // does NOT arm a new refractory (transmittedThisTurn stays false).
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          { name: "send_mesh_message", input: { target: "alice", text: "ack 1" } },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "first reply" },
          },
        ],
        outcome: { decision: "reply", reason: "first reply" },
      }),
      scriptTurn({
        tools: [
          { name: "send_mesh_message", input: { target: "alice", text: "ack 2" } },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "tried again" },
          },
        ],
        outcome: { decision: "reply", reason: "tried again" },
      }),
    ]);

    // Production wiring: coalescer wraps internally; bridge takes raw
    // executor + coalescer as `sink`. No test-side executor wrap.
    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
    });

    const errors: unknown[] = [];
    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      sink: coalescer,
      onError: (err) => {
        errors.push(err);
      },
    });
    recorder.attach(bridge);

    await bridge.start();

    // Advance past the first DM + WINDOW_DIRECTED so the first turn fires.
    // First DM is at t=1s; window closes at t = 1s + 12s = 13s.
    await harness.advance(`${2_000 + WINDOW_DIRECTED_DEFAULT_MS}ms`);
    await harness.flush();
    await bridge.flush();

    // First turn ran; it sent "ack 1" and armed refractory.
    expect(session.turns).toHaveLength(1);

    // Advance to the second DM (scenario at t=30s) + its window (12s).
    // We're currently at ~14s; advance another 30s to clear t=44s comfortably.
    await harness.advance(`${30_000 + WINDOW_DIRECTED_DEFAULT_MS}ms`);
    await harness.flush();
    await bridge.flush();

    // Second turn ran — the scripted send_mesh_message was attempted.
    expect(session.turns).toHaveLength(2);

    // --- Assertion 1: second turn's send_mesh_message was refractory-blocked. ---
    const turn2 = session.turns[1];
    const secondSendCall = turn2?.calls.find(
      (c) => c.name === "send_mesh_message",
    );
    expect(secondSendCall).toBeDefined();
    expect(secondSendCall?.result?.content).toMatch(
      /^error: send_mesh_message blocked by refractory/,
    );

    // --- Assertion 2: the sim recorded EXACTLY ONE sendTextMessage. ---
    // The first reply got out; the second was blocked at the executor seam
    // and never reached `meshcore-mcp.send_message`, so the SimConnection
    // never saw a second `sendTextMessage` command.
    const sendCommands = harness.sim.commandLog.filter(
      (c) => c.method === "sendTextMessage",
    );
    expect(sendCommands).toHaveLength(1);
    expect(sendCommands[0]?.args).toMatchObject({ text: "ack 1" });

    expect(errors).toEqual([]);
  });
});

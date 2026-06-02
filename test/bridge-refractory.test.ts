/**
 * Regression test for the production-wiring defect (M5) — the executor seam
 * carries the coalescer's channel-budget gate end-to-end.
 *
 * Originally the M5 verifier caught that `BridgeInputs.coalescer` was used
 * only on the fallback trivial-sink path; the production path with
 * `sink: coalescer` never wrapped the executor, so the second
 * `send_mesh_message` could reach the device after a `reply` had just
 * spent the bot's per-thread budget. This test wires the bridge + coalescer
 * exactly the way `src/index.ts` does (raw executor, `sink: coalescer`, no
 * test-side wrap) and proves the gate still bites.
 *
 * We use a **one-token bucket** via tunables so the regression is sharp —
 * the first channel transmit drains the bucket, the second must be blocked.
 * The bucket model itself (3-token burst, 1-token refill per minute) is
 * tested in `test/coalescer.test.ts`; this test only cares that the wiring
 * carries the executor wrap.
 *
 * Channel-only by design — DMs are exempt (PRD §5.4 reframed); that case is
 * pinned by the "DMs are not budgeted" test in `test/coalescer.test.ts`.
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
  WINDOW_CHANNEL_DEFAULT_MS,
} from "../src/meshcore/coalescer.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import type { TurnOutcome } from "../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/**
 * A small world with one contact + a channel. The channel is what we test
 * refractory against — PRD §5.4 / coalescer.ts arms refractory only on
 * channel threads (shared LoRa airtime), not DMs (1-1 conversations).
 */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/** Two channel posts, the second after the first window has fired. */
function twoChannelPosts(): Scenario {
  return scenario([
    at("1s", {
      kind: "channelMessage",
      from: "alice",
      channel: 3,
      text: "first ping",
    }),
    // The second arrives 70 s after the first — after the first window
    // closes (window fires at t ≈ 1 s + WINDOW_CHANNEL = 31 s).
    at("70s", {
      kind: "channelMessage",
      from: "alice",
      channel: 3,
      text: "second ping",
    }),
  ]);
}

describe("Bridge + coalescer — production wiring enforces the channel transmit budget (M5 regression)", () => {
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

  it("with a 1-token channel budget, the second channel send is blocked at the executor seam and the sim records ONE channel send", async () => {
    harness = await makeSimServer({ world: world(), scenario: twoChannelPosts() });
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

    // Two scripted turns. Each tries to send_mesh_message + report reply.
    // With a 1-token budget, turn 1 spends the bucket and turn 2's send
    // must be blocked at the executor seam.
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          { name: "send_mesh_message", input: { target: "#3", text: "ack 1" } },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "first reply" },
          },
        ],
        outcome: { decision: "reply", reason: "first reply" },
      }),
      scriptTurn({
        tools: [
          { name: "send_mesh_message", input: { target: "#3", text: "ack 2" } },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "tried again" },
          },
        ],
        outcome: { decision: "reply", reason: "tried again" },
      }),
    ]);

    // Production wiring: coalescer wraps internally; bridge takes raw
    // executor + coalescer as `sink`. No test-side executor wrap. We pin
    // a 1-token bucket so the test is sharp — turn 1 drains, turn 2 blocks.
    const coalescer = createCoalescer({
      session,
      executor,
      buildContext: (event) => buildContextFromEvent(event),
      formatUserMessage: (events) => formatUserMessageWindow(events),
      clock: harness.clock,
      // Huge refill interval so the second turn lands well before any token
      // could replenish — the only way the second send goes through is if
      // the production wiring fails to enforce the gate.
      tunables: { channelBurstTokens: 1, channelRefillIntervalMs: 60 * 60 * 1000 },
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

    // Advance past the first channel post + WINDOW_CHANNEL so the first turn
    // fires. First post is at t=1s; window closes at t = 1s + 30s = 31s.
    await harness.advance(`${2_000 + WINDOW_CHANNEL_DEFAULT_MS}ms`);
    await harness.flush();
    await bridge.flush();

    // First turn ran; it sent "ack 1" and emptied the 1-token bucket.
    expect(session.turns).toHaveLength(1);

    // Advance to the second post (scenario at t=70s) + its window (30s).
    // We're currently at ~32s; advance another 70s to clear t=102s comfortably.
    await harness.advance(`${70_000 + WINDOW_CHANNEL_DEFAULT_MS}ms`);
    await harness.flush();
    await bridge.flush();

    // Second turn ran — the scripted send_mesh_message was attempted.
    expect(session.turns).toHaveLength(2);

    // --- Assertion 1: second turn's send_mesh_message was budget-blocked. ---
    const turn2 = session.turns[1];
    const secondSendCall = turn2?.calls.find(
      (c) => c.name === "send_mesh_message",
    );
    expect(secondSendCall).toBeDefined();
    expect(secondSendCall?.result?.content).toMatch(
      /^error: send_mesh_message blocked by refractory/,
    );

    // --- Assertion 2: the sim recorded EXACTLY ONE channel send. ---
    // The first reply got out; the second was blocked at the executor seam
    // and never reached `meshcore-mcp.send_message`, so the SimConnection
    // never saw a second `sendChannelTextMessage` command.
    const sendCommands = harness.sim.commandLog.filter(
      (c) => c.method === "sendChannelTextMessage",
    );
    expect(sendCommands).toHaveLength(1);
    expect(sendCommands[0]?.args).toMatchObject({ text: "ack 1" });

    expect(errors).toEqual([]);
  });
});

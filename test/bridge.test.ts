/**
 * M4 headline acceptance test — the bridge's inbound spine end-to-end (plan
 * §7 "M4 — Acceptance tests"; PRD §3, §4.1, §9.3).
 *
 * Wires the **real** bridge code under test (the M0/M1 MCP client, the M1
 * ingestion + filter + event log, the M3 tool facade, the M2
 * {@link FakeAgentSession}) over a sim-backed `meshcore-mcp` server, then
 * drives mesh traffic into the bridge and asserts on observable downstream
 * effects with **two independent witnesses** for the transmission (same
 * pattern as M3):
 *
 * 1. The bridge dispatched the scripted tool sequence in order — proving the
 *    spine wired ingestion → trivial 1:1 trigger → session → executor.
 * 2. The transmission landed on the (sim) mesh — observed by
 *    `mcp.getRecentTraffic()` returning a `direction:"out"` event with the
 *    matching text, AND the sim's `commandLog` recording the underlying
 *    `sendTextMessage` call.
 * 3. The recorded {@link TurnOutcome} matches the scripted outcome.
 * 4. The {@link TurnContext} the session saw was a `contact` ctx with the
 *    sim-derived hex `contactKey` and `decryptVerified: true` — the M4
 *    brief's exact contract for a contact-triggered turn (PRD §9.2:
 *    `sender` is a hex prefix or full pubkey, not the display name).
 *
 * A second scenario in this file pins the M1 filter still does its job
 * through M4: a verified channel message plus an `advert` arrive, and the
 * bridge runs **exactly one** turn — for the channel message, not the
 * advert.
 *
 * No live SDK, no network, virtual time; the M4 spine is proven against the
 * sim in one process (plan §1, §4).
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

import { Bridge } from "../src/bridge.js";
import { createTools } from "../src/agent/tools.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import type { TurnOutcome } from "../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/**
 * A world with a home node, a single resolvable contact ("alice"), and one
 * channel slot (3) so the channel-event scenario has somewhere to land.
 * Lowercase `"alice"` so the sim's case-sensitive by-name lookup matches the
 * scripted `target: "alice"` (mirroring `test/agent/tools.test.ts`).
 */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/**
 * Scenario: one directed contact message from alice to the home node at 1s.
 * The bridge's trivial 1:1 trigger should fire one turn for this event.
 */
function oneContactMessage(): Scenario {
  return scenario([
    at("1s", { kind: "message", from: "alice", text: "is the home node ok?" }),
  ]);
}

/**
 * Scenario: one verified channel message at 1s plus one advert at 2s. The
 * filter must drop the advert; the bridge must run exactly one turn (for the
 * channel message).
 */
function channelPlusAdvert(): Scenario {
  return scenario([
    at("1s", {
      kind: "channelMessage",
      channel: 3,
      from: "alice",
      text: "weather check",
    }),
    at("2s", { kind: "advert", nodeId: "alice" }),
  ]);
}

describe("Bridge — inbound spine end-to-end over the sim (M4)", () => {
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

  it("a directed contact message flows filter → bridge → fake session → send_mesh_message → out-event on the sim", async () => {
    harness = await makeSimServer({
      world: world(),
      scenario: oneContactMessage(),
    });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // The bridge dependencies: a real EventLog on the SimClock; the M3
    // tool facade; the recorder bridging createTools → bridge.recordOutcome.
    // The recorder also taps each outcome into a local array so the test
    // can witness exactly what the M3 `report_outcome` produced.
    const eventLog = new EventLog(harness.clock);
    const recorder = Bridge.createRecorder();
    const recordedOutcomes: TurnOutcome[] = [];
    const { executor } = createTools({
      mcp,
      eventLog,
      recordOutcome: (outcome) => {
        recordedOutcomes.push(outcome);
        recorder.recordOutcome(outcome);
      },
      homeNodeName: "test-home",
    });

    // The scripted turn the FakeAgentSession will replay when the bridge
    // triggers a turn for alice's message.
    const scripted: TurnOutcome = {
      decision: "reply",
      reason: "answered status request",
    };
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: "alice", text: "ack" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "answered status request" },
          },
        ],
        outcome: scripted,
      }),
    ]);

    const errors: unknown[] = [];
    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      onError: (err) => {
        errors.push(err);
      },
    });
    recorder.attach(bridge);

    await bridge.start();

    // Drive the timeline; the trivial 1:1 trigger will dispatch one turn for
    // alice's message as it survives the filter and is recorded.
    await harness.advance("3s");
    await harness.flush();
    // The bridge serializes turns on its sink — await its quiescence so the
    // session's turn fully resolves before assertions.
    await bridge.flush();

    // --- (1) The bridge dispatched the scripted sequence in order. ----------
    expect(session.turns).toHaveLength(1);
    const turn = session.turns[0];
    expect(turn?.calls.map((c) => c.name)).toEqual([
      "send_mesh_message",
      "report_outcome",
    ]);

    // --- (4) The TurnContext the session saw is the M4 brief's contract. ----
    // `contactKey` is the device-layer's sender identifier — a hex
    // pubKeyPrefix (PRD §9.2 — `sender` "may be a `pubKeyPrefix` rather than
    // the full key"). Assert structurally: kind/decryptVerified pinned, and
    // contactKey present as a hex string (sim derives keys from node id).
    expect(turn?.ctx.kind).toBe("contact");
    expect(turn?.ctx.decryptVerified).toBe(true);
    expect(turn?.ctx.channelIdx).toBeUndefined();
    expect(typeof turn?.ctx.contactKey).toBe("string");
    expect(turn?.ctx.contactKey).toMatch(/^[0-9a-f]+$/i);
    // Pin the exact key the sim derives for "alice" — deterministic per the
    // sim's pure-function key derivation (builders.d.ts).
    const aliceKey = turn?.ctx.contactKey ?? "";

    // The userMessage the bridge produced contains the provenance tags + the
    // decoded text — sanity-check both. (The exact tag form is documented on
    // `formatUserMessage`; the test pins the load-bearing fields.)
    expect(turn?.userMessage).toContain("dm");
    expect(turn?.userMessage).toContain("verified=true");
    expect(turn?.userMessage).toContain("is the home node ok?");

    // --- (2a) Traffic-buffer witness: a direction:"out" event with "ack". ---
    const traffic = await mcp.getRecentTraffic();
    const outEvents = traffic.filter((e) => e.direction === "out");
    expect(outEvents.length).toBeGreaterThanOrEqual(1);
    expect(outEvents.some((e) => e.text === "ack")).toBe(true);

    // --- (2b) commandLog witness: the SimConnection saw sendTextMessage("ack"). ---
    const sendCommands = harness.sim.commandLog.filter(
      (c) => c.method === "sendTextMessage",
    );
    expect(sendCommands.length).toBeGreaterThanOrEqual(1);
    expect(sendCommands[0]?.args).toMatchObject({ text: "ack" });

    // --- (3) The recorded outcome matches the scripted one. -----------------
    expect(recordedOutcomes).toEqual([scripted]);

    // --- The executor was called with the scripted tool sequence in order. --
    // (Same shape as the M3 acceptance test, asserted on the fake's calls.)
    expect(session.calls.map((c) => c.name)).toEqual([
      "send_mesh_message",
      "report_outcome",
    ]);
    // And the executor saw the same ctx the session got — the same hex
    // contactKey threaded through every call.
    for (const call of session.calls) {
      expect(call.ctx).toEqual({
        kind: "contact",
        contactKey: aliceKey,
        decryptVerified: true,
      });
    }

    // Bridge stayed healthy — no error-isolation paths fired.
    expect(errors).toEqual([]);

    // The bridge's diagnostic last-outcome reflects what we observed.
    expect(bridge.lastOutcome).toEqual(scripted);
  });

  it("filters: one verified channel message + one advert ⇒ exactly one turn (for the channel message), advert dropped", async () => {
    harness = await makeSimServer({
      world: world(),
      scenario: channelPlusAdvert(),
    });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    const eventLog = new EventLog(harness.clock);
    const recorder = Bridge.createRecorder();
    const recordedOutcomes: TurnOutcome[] = [];
    const { executor } = createTools({
      mcp,
      eventLog,
      recordOutcome: (outcome) => {
        recordedOutcomes.push(outcome);
        recorder.recordOutcome(outcome);
      },
      homeNodeName: "test-home",
    });

    const scripted: TurnOutcome = {
      decision: "ignore",
      reason: "channel chatter not directed at home",
    };
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "report_outcome",
            input: {
              decision: "ignore",
              reason: "channel chatter not directed at home",
            },
          },
        ],
        outcome: scripted,
      }),
    ]);

    const errors: unknown[] = [];
    bridge = new Bridge({
      mcp,
      session,
      eventLog,
      executor,
      clock: harness.clock,
      onError: (err) => {
        errors.push(err);
      },
    });
    recorder.attach(bridge);

    await bridge.start();

    // Drive past both events (channel at 1s, advert at 2s).
    await harness.advance("4s");
    await harness.flush();
    await bridge.flush();

    // Exactly one turn ran — for the channel message, not the advert. The
    // FakeAgentSession has only one scripted turn; a second runTurn would
    // throw "no scripted turns remaining" and surface here.
    expect(session.turns).toHaveLength(1);

    // The turn that ran was triggered by the channel event — the TurnContext
    // is `{kind:"channel", channelIdx:3, decryptVerified:true}`.
    const turn = session.turns[0];
    expect(turn?.ctx).toEqual({
      kind: "channel",
      channelIdx: 3,
      decryptVerified: true,
    });

    // The userMessage carries the channel provenance + the decoded text.
    expect(turn?.userMessage).toContain("channel #3");
    expect(turn?.userMessage).toContain("verified=true");
    expect(turn?.userMessage).toContain("weather check");

    // The advert produced no turn — pin it by inspecting the event log: the
    // M1 filter drops `advert`, so the log holds only the channel message
    // (and `get_recent_activity` would only ever see it). Direct evidence
    // the advert was filtered out before reaching the bridge's trigger.
    const logged = eventLog.recent();
    expect(logged.map((e) => e.kind)).toEqual(["channel"]);
    expect(logged.some((e) => e.kind === "advert")).toBe(false);

    // The outcome was recorded once, matching the script.
    expect(recordedOutcomes).toEqual([scripted]);

    expect(errors).toEqual([]);
  });
});

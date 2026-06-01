/**
 * M3 headline acceptance test — the custom tool facade end-to-end (plan §7 "M3
 * — Done when"; PRD §7).
 *
 * Wires the **real** bridge code under test (the M0/M1 MCP client, the M1 event
 * log, the M3 tool facade, the M2 {@link FakeAgentSession}) over a sim-backed
 * `meshcore-mcp` server, then drives one scripted turn through it and asserts
 * on observable downstream effects:
 *
 * 1. the executor was invoked for each scripted tool in order, with the right
 *    {@link TurnContext};
 * 2. `get_node_status`'s {@link ToolResult.content} summarizes the home node
 *    using a real device field (the node name);
 * 3. `send_mesh_message` actually **transmitted** on the sim — observed via
 *    `mcp.getRecentTraffic(...)` returning a `direction:"out"` event with the
 *    matching text, plus the sim's `commandLog` recording the underlying
 *    `sendTextMessage` call (this is the load-bearing "not a no-op" assertion);
 * 4. `report_outcome` was recorded — the `recordOutcome` callback saw the
 *    decoded outcome, and the returned {@link TurnResult.outcome} matches the
 *    scripted outcome.
 *
 * No live SDK, no network, virtual time; the M3 seam is proven against the
 * sim in one process (plan §1, §4).
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  channel,
  contact,
  defineWorld,
  node,
} from "@dpup/meshcore-sim";

import { createTools } from "../../src/agent/tools.js";
import { EventLog } from "../../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../../src/meshcore/mcp-client.js";
import type {
  TurnContext,
  TurnOutcome,
} from "../../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "../helpers/fake-session.js";
import { makeSimServer } from "../helpers/sim-server.js";
import type { SimServer } from "../helpers/sim-server.js";

/**
 * Seeded world: a home node plus a single resolvable contact. The contact's
 * display name is **lowercase `"alice"`** so the M3 brief's scripted target
 * (`{ target: "alice" }`) resolves directly through the device layer's
 * by-name lookup (`findContactByName` is case-sensitive in the sim).
 */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
  });
}

/** A DM-trigger context — the facade tests don't need the admin gate to fire. */
const contactCtx: TurnContext = {
  kind: "contact",
  contactKey: "alice",
  decryptVerified: true,
};

describe("createTools — end-to-end through FakeAgentSession over the sim (M3)", () => {
  let harness: SimServer | undefined;
  let client: MeshcoreMcpClient | undefined;

  afterEach(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (harness !== undefined) {
      await harness.cleanup();
      harness = undefined;
    }
  });

  it("dispatches a scripted turn, transmits on the sim, and records the outcome", async () => {
    harness = await makeSimServer({ world: world() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // The bridge dependencies: a real EventLog on the SimClock, the recorded
    // outcomes the test asserts against, and the facade itself.
    const eventLog = new EventLog(harness.clock);
    const recordedOutcomes: TurnOutcome[] = [];
    const { tools, executor } = createTools({
      mcp,
      eventLog,
      recordOutcome: (outcome) => {
        recordedOutcomes.push(outcome);
      },
    });

    // The facade registers exactly the seventeen tools (PRD §7 plus
    // the operator-DM extension: join_channel + join_hashtag_channel +
    // set_node_password + forget_node_password, plus the get_channels
    // read tool, plus the meshcore-mcp 0.1.5+ contact-management
    // surface: export/import/remove/share/reset_path).
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "admin_command",
        "export_contact",
        "forget_node_password",
        "get_channels",
        "get_contacts",
        "get_node_status",
        "get_recent_activity",
        "get_telemetry",
        "import_contact",
        "join_channel",
        "join_hashtag_channel",
        "remove_contact",
        "report_outcome",
        "reset_path",
        "send_mesh_message",
        "set_node_password",
        "share_contact",
      ].sort(),
    );

    // The exact scripted turn from the M3 brief.
    const scripted: TurnOutcome = {
      decision: "reply",
      reason: "responded to status request",
    };
    const fake = new FakeAgentSession([
      scriptTurn({
        tools: [
          { name: "get_node_status", input: {} },
          {
            name: "send_mesh_message",
            input: { target: "alice", text: "node ok" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "responded to status request" },
          },
        ],
        outcome: scripted,
      }),
    ]);

    const result = await fake.runTurn(
      "alice asked: is the home node ok?",
      contactCtx,
      executor,
    );

    // (1) The executor was invoked for each scripted tool in order, with the
    //     supplied TurnContext threaded into every call.
    expect(fake.calls.map((c) => c.name)).toEqual([
      "get_node_status",
      "send_mesh_message",
      "report_outcome",
    ]);
    for (const call of fake.calls) {
      expect(call.ctx).toEqual(contactCtx);
    }

    // (2) get_node_status's ToolResult.content summarizes the home node using
    //     a real device-side field — not a stubbed string. The facade emits
    //     `kind=home` and `node=<name>`; assert on both. The exact home name
    //     varies by the sim's display convention (plan §7 M0), so just assert
    //     a non-empty `node=` clause is present.
    const statusCall = fake.calls[0];
    expect(statusCall?.result?.content).toBeDefined();
    const statusContent = statusCall?.result?.content ?? "";
    expect(statusContent).toContain("kind=home");
    expect(statusContent).toMatch(/\bnode=\S+/);
    expect(statusContent).toContain("reachable=true");

    // (3) send_mesh_message actually transmitted on the sim — two independent
    //     witnesses: (a) the device layer's traffic buffer (a real out-event
    //     reflecting the send), and (b) the sim's own commandLog (the
    //     SimConnection.sendTextMessage call). Either alone could be a no-op;
    //     both together prove the path went all the way through.

    // (a) traffic-buffer witness: an out-event with text "node ok".
    const traffic = await mcp.getRecentTraffic();
    const outEvents = traffic.filter((e) => e.direction === "out");
    expect(outEvents.length).toBeGreaterThanOrEqual(1);
    expect(outEvents.some((e) => e.text === "node ok")).toBe(true);

    // (b) commandLog witness: the SimConnection received the underlying
    //     sendTextMessage call, naming alice's contact resolution.
    const sendCommands = harness.sim.commandLog.filter(
      (c) => c.method === "sendTextMessage",
    );
    expect(sendCommands.length).toBeGreaterThanOrEqual(1);
    // Sim records the resolved target — assert the call carried our text.
    const sendCommand = sendCommands[0];
    expect(sendCommand?.args).toMatchObject({ text: "node ok" });

    // The send_mesh_message executor result names what was transmitted.
    const sendResultContent = fake.calls[1]?.result?.content ?? "";
    expect(sendResultContent).toContain("sent kind=contact");
    expect(sendResultContent).toContain("\"node ok\"");

    // (4) report_outcome was recorded — both via the injected recordOutcome
    //     callback AND surfaced as the TurnResult.outcome (the dual-capture
    //     M3 wires for the ManagedAgentSession adapter — PRD §7, plan §6 #4).
    expect(recordedOutcomes).toEqual([scripted]);
    expect(result.outcome).toEqual(scripted);

    // The report_outcome executor returned the ack content + surfaced the
    // outcome via ToolResult.outcome (the alternate capture path).
    const reportCall = fake.calls[2];
    expect(reportCall?.result?.content).toBe("ok");
    expect(reportCall?.result?.outcome).toEqual(scripted);
  });

  it("get_channels enumerates slots by name and index — and never echoes the secret", async () => {
    // Spin up a world with a couple of named channel slots, including a
    // private one with a known-distinguishable secret. The agent's view
    // of `get_channels` must contain the index + name for each slot AND
    // must NOT contain any character of any secret — operator authority
    // does not entitle the agent to read channel keys, and this is the
    // single load-bearing tool surface for that guarantee.
    const knownSecret = "deadbeefcafebabe0123456789abcdef";
    const channelsWorld = defineWorld({
      homeNodeId: "home",
      nodes: [node("home"), node("alice")],
      contacts: [contact("alice", "alice")],
      channels: [
        channel(0, "general"),
        channel(1, "elmer-admin", { kind: "private", secret: knownSecret }),
      ],
    });
    harness = await makeSimServer({ world: channelsWorld });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    const { executor } = createTools({
      mcp,
      eventLog: new EventLog(harness.clock),
      recordOutcome: () => {},
    });

    const slots = await mcp.getChannels();
    expect(slots.length).toBe(2);

    const ctx: import("../../src/agent/session.js").TurnContext = {
      kind: "autonomous",
    };
    const result = await executor("get_channels", {}, ctx);
    expect(result.content).not.toMatch(/^error:/);
    expect(result.content).toContain("index=0");
    expect(result.content).toContain('"general"');
    expect(result.content).toContain("index=1");
    expect(result.content).toContain('"elmer-admin"');
    // Secret-leak guard: the known private secret must not appear, in
    // any form, on the agent's tool result.
    expect(result.content).not.toContain(knownSecret);
    // And for every slot the sim reports a non-empty secret on, that
    // secret must not appear either.
    for (const slot of slots) {
      if (slot.secret.length > 0) {
        expect(result.content).not.toContain(slot.secret);
      }
    }
  });

  it("send_mesh_message rejects text over the configured messageMaxChars cap", async () => {
    // The MeshCore mobile client caps DM text at 142 chars; over-cap sends
    // get silently dropped or time out on the wire and look like opaque
    // device errors to the agent. Pre-flighting the length at the bridge
    // turns that into a clear, actionable error result the agent can act
    // on (shrink the reply + retry).
    harness = await makeSimServer({ world: world() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    const { tools, executor } = createTools({
      mcp,
      eventLog: new EventLog(harness.clock),
      recordOutcome: () => {},
      messageMaxChars: 30,
    });

    // The tool description names the configured cap so the agent sees it
    // at prompt time, not just when the call fails.
    const sendDef = tools.find((t) => t.name === "send_mesh_message");
    expect(sendDef?.description).toContain("30");

    const ctx: import("../../src/agent/session.js").TurnContext = {
      kind: "contact",
      contactKey: "alice",
      decryptVerified: true,
    };

    // Right at the cap: passes (no device-level error here — the sim
    // resolves "alice" and returns a sent digest).
    const ok = await executor(
      "send_mesh_message",
      { target: "alice", text: "x".repeat(30) },
      ctx,
    );
    expect(ok.content).not.toMatch(/^error:/);

    // One char over: rejected at the bridge with the limit, the actual
    // length, and a hint to shorten.
    const over = await executor(
      "send_mesh_message",
      { target: "alice", text: "x".repeat(31) },
      ctx,
    );
    expect(over.content).toMatch(/^error:/);
    expect(over.content).toContain("31 chars");
    expect(over.content).toContain("30-char");
    expect(over.content).toMatch(/tighten|shorten/i);

    // And nothing went out on the wire for the over-cap call (only the
    // 30-char ok call produced a sendTextMessage on the sim).
    const sendCommands = harness.sim.commandLog.filter(
      (c) => c.method === "sendTextMessage",
    );
    expect(sendCommands).toHaveLength(1);
  });
});

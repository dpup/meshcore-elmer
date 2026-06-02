/**
 * M3 unit tests — focused, deterministic checks on the executor seam (plan §7
 * "M3 — Acceptance tests"). These don't need the sim — they exercise the
 * dispatch surface itself: unknown tool names, the event-log read path,
 * input validation. The end-to-end behaviour against the sim is covered in
 * `tools.test.ts`.
 *
 * What's pinned here:
 *
 * 1. An unknown tool name returns an error-shaped {@link ToolResult} —
 *    **does not throw** across the boundary (PRD §9.3).
 * 2. `get_recent_activity` reads from the {@link EventLog} (NOT
 *    `meshcore-mcp` directly — PRD §7 note) and the summary reflects the
 *    log's contents (event ids and texts).
 * 3. The `input_schema`s reject malformed input via an error-shaped
 *    {@link ToolResult}: `send_mesh_message` without `target` or `text`;
 *    `admin_command` without `target_node` or `command`; `get_telemetry`
 *    without `contact`; `report_outcome` with a bad `decision`.
 */

import { describe, expect, it } from "vitest";
import type { Clock, TimerHandle, TrafficEvent } from "@dpup/meshcore-mcp";

import { createTools } from "../../src/agent/tools.js";
import { EventLog } from "../../src/meshcore/eventlog.js";
import type { MeshcoreMcpClient } from "../../src/meshcore/mcp-client.js";
import type { NodeHealth } from "@dpup/meshcore-mcp";
import type { TurnContext, TurnOutcome } from "../../src/agent/session.js";

/** A minimal hand-advanced {@link Clock} — only `now()` is read here. */
class FakeClock implements Clock {
  constructor(private t = 0) {}
  now(): number {
    return this.t;
  }
  set(t: number): void {
    this.t = t;
  }
  setTimeout(): TimerHandle {
    throw new Error("the executor must not schedule timers");
  }
  clearTimeout(): void {
    throw new Error("the executor must not schedule timers");
  }
}

/** A canonical channel-trigger context — threaded through every dispatch. */
const channelCtx: TurnContext = {
  kind: "channel",
  channelIdx: 2,
  decryptVerified: true,
};

/**
 * Build a stub {@link MeshcoreMcpClient} that returns the supplied
 * {@link NodeHealth} from `getNodeHealth()`. Everything else traps so
 * an unintended call surfaces loudly.
 */
function mcpWithHealth(health: NodeHealth): MeshcoreMcpClient {
  const trap = (): never => {
    throw new Error("unexpected mcp call in this test");
  };
  return {
    getNodeHealth: async () => health,
    surveyMesh: trap,
    sendMessage: trap,
    admin: trap,
    getRecentTraffic: trap,
  } as unknown as MeshcoreMcpClient;
}

/** A {@link MeshcoreMcpClient} stand-in that throws if a device method is reached. */
function unreachableMcp(): MeshcoreMcpClient {
  const trap = (): never => {
    throw new Error(
      "test invariant: this test must not reach the mcp client — failed input " +
        "validation should short-circuit before any device call",
    );
  };
  // The executor only reads these methods; cast through `unknown` keeps the
  // narrowing local without an `any`.
  return {
    getNodeHealth: trap,
    surveyMesh: trap,
    sendMessage: trap,
    admin: trap,
    getRecentTraffic: trap,
  } as unknown as MeshcoreMcpClient;
}

/** Build a verified inbound contact event. */
function evt(
  id: string,
  at: number,
  over: Partial<TrafficEvent> = {},
): TrafficEvent {
  return {
    id,
    at,
    kind: "contact",
    decryptVerified: true,
    direction: "in",
    ...over,
  };
}

describe("createTools executor — focused per-tool unit tests (M3)", () => {
  it("an unknown tool name returns an error-shaped ToolResult — does not throw", async () => {
    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog: new EventLog(new FakeClock()),
      recordOutcome: () => undefined,
      homeNodeName: "test-home",
    });

    // Must resolve to a ToolResult — never throw across the boundary.
    const result = await executor("not_a_real_tool", {}, channelCtx);
    expect(result.content).toMatch(/^error:/i);
    expect(result.content).toContain("not_a_real_tool");
  });

  it("get_recent_activity reads from EventLog and the summary reflects the log's contents", async () => {
    const clock = new FakeClock(10_000);
    const eventLog = new EventLog(clock);
    // Three events, one of which carries text.
    eventLog.record(
      evt("evt-1", 9_000, { sender: "alice", text: "anyone copy?" }),
    );
    eventLog.record(
      evt("evt-2", 9_500, { sender: "bob", text: "loud and clear" }),
    );
    eventLog.record(
      evt("evt-3", 9_900, { kind: "channel", channelIdx: 3, text: "weather check" }),
    );

    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog,
      recordOutcome: () => undefined,
      homeNodeName: "test-home",
    });

    // No `since` → summary covers every retained event.
    const all = await executor("recent_activity", {}, channelCtx);
    expect(all.content).toContain("events=3");
    expect(all.content).toContain("evt-1");
    expect(all.content).toContain("evt-2");
    expect(all.content).toContain("evt-3");
    expect(all.content).toContain("anyone copy?");
    expect(all.content).toContain("weather check");

    // Relative `since` resolved against the event log's clock — clock=10_000,
    // "1s" cutoff is 9_000; both `evt-1` (9_000) and later events qualify.
    // `2s` cutoff is 8_000; same. A tiny `100ms` window covers only evt-3.
    const narrow = await executor(
      "recent_activity",
      { since: "1s" },
      channelCtx,
    );
    expect(narrow.content).toContain("events=3");

    // An ISO timestamp greater than every event's `at` returns "no recent activity".
    const future = await executor(
      "recent_activity",
      { since: new Date(99_999_999_999).toISOString() },
      channelCtx,
    );
    expect(future.content).toContain("no recent activity");
  });

  it("get_recent_activity rejects malformed `since` via an error ToolResult", async () => {
    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog: new EventLog(new FakeClock()),
      recordOutcome: () => undefined,
      homeNodeName: "test-home",
    });

    const bad = await executor(
      "recent_activity",
      { since: "not-a-duration-or-iso" },
      channelCtx,
    );
    expect(bad.content).toMatch(/^error:/i);
    expect(bad.content).toContain("since");
  });

  it("send_mesh_message rejects missing target/text via an error ToolResult — never throws", async () => {
    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog: new EventLog(new FakeClock()),
      recordOutcome: () => undefined,
      homeNodeName: "test-home",
    });

    // Missing both fields.
    const noFields = await executor("send_mesh_message", {}, channelCtx);
    expect(noFields.content).toMatch(/^error:/i);
    expect(noFields.content).toContain("target");

    // Missing text.
    const noText = await executor(
      "send_mesh_message",
      { target: "alice" },
      channelCtx,
    );
    expect(noText.content).toMatch(/^error:/i);
    expect(noText.content).toContain("text");

    // Missing target.
    const noTarget = await executor(
      "send_mesh_message",
      { text: "hello" },
      channelCtx,
    );
    expect(noTarget.content).toMatch(/^error:/i);
    expect(noTarget.content).toContain("target");

    // Non-boolean confirm.
    const badConfirm = await executor(
      "send_mesh_message",
      { target: "alice", text: "hi", confirm: "yes" },
      channelCtx,
    );
    expect(badConfirm.content).toMatch(/^error:/i);
    expect(badConfirm.content).toContain("confirm");
  });

  it("admin_command rejects missing target_node/command via an error ToolResult", async () => {
    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog: new EventLog(new FakeClock()),
      recordOutcome: () => undefined,
      homeNodeName: "test-home",
    });

    const noNode = await executor(
      "remote_admin",
      { command: "reboot" },
      channelCtx,
    );
    expect(noNode.content).toMatch(/^error:/i);
    expect(noNode.content).toContain("node");

    const noCommand = await executor(
      "remote_admin",
      { node: "home" },
      channelCtx,
    );
    expect(noCommand.content).toMatch(/^error:/i);
    expect(noCommand.content).toContain("command");
  });

  it("get_telemetry rejects missing contact via an error ToolResult", async () => {
    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog: new EventLog(new FakeClock()),
      recordOutcome: () => undefined,
      homeNodeName: "test-home",
    });

    const empty = await executor("remote_status", {}, channelCtx);
    expect(empty.content).toMatch(/^error:/i);
    expect(empty.content).toContain("node");
  });

  it("report_outcome rejects bad input and never reaches the recorder on failure", async () => {
    const recorded: TurnOutcome[] = [];
    const { executor } = createTools({
      mcp: unreachableMcp(),
      eventLog: new EventLog(new FakeClock()),
      recordOutcome: (o) => {
        recorded.push(o);
      },
      homeNodeName: "test-home",
    });

    const badDecision = await executor(
      "report_outcome",
      { decision: "maybe", reason: "unsure" },
      channelCtx,
    );
    expect(badDecision.content).toMatch(/^error:/i);
    expect(badDecision.content).toContain("decision");
    expect(badDecision.outcome).toBeUndefined();
    expect(recorded).toEqual([]);

    const noReason = await executor(
      "report_outcome",
      { decision: "ignore" },
      channelCtx,
    );
    expect(noReason.content).toMatch(/^error:/i);
    expect(noReason.content).toContain("reason");
    expect(recorded).toEqual([]);

    // A well-formed call passes through.
    const good = await executor(
      "report_outcome",
      { decision: "ignore", reason: "silence is golden" },
      channelCtx,
    );
    expect(good.content).toBe("ok");
    expect(good.outcome).toEqual({
      decision: "ignore",
      reason: "silence is golden",
    });
    expect(recorded).toEqual([
      { decision: "ignore", reason: "silence is golden" },
    ]);
  });

  describe("contact-management facade tools (meshcore-mcp 0.1.5+ wrap)", () => {
    /**
     * Stub MCP client that records each contact-tool call and returns
     * a deterministic structured result. Every non-contact method
     * traps so the test catches an unexpected dispatch.
     */
    function recordingContactMcp(): {
      mcp: MeshcoreMcpClient;
      calls: Array<{ method: string; args: unknown }>;
    } {
      const calls: Array<{ method: string; args: unknown }> = [];
      const trap = (): never => {
        throw new Error("unexpected mcp call");
      };
      const mcp = {
        exportContact: async (target?: string) => {
          calls.push({ method: "exportContact", args: { target } });
          return {
            name: target ?? "home",
            publicKey: "abcd1234",
            advertHex: "deadbeefcafe",
          };
        },
        importContact: async (advertHex: string) => {
          calls.push({ method: "importContact", args: { advertHex } });
          return { imported: true as const, lengthBytes: advertHex.length / 2 };
        },
        removeContact: async (target: string) => {
          calls.push({ method: "removeContact", args: { target } });
          return { name: target, publicKey: "fffffff1" };
        },
        shareContact: async (target: string) => {
          calls.push({ method: "shareContact", args: { target } });
          return { name: target, publicKey: "fffffff2" };
        },
        resetContactPath: async (target: string) => {
          calls.push({ method: "resetContactPath", args: { target } });
          return { name: target, publicKey: "fffffff3" };
        },
        getNodeHealth: trap,
        surveyMesh: trap,
        sendMessage: trap,
        admin: trap,
        getRecentTraffic: trap,
      } as unknown as MeshcoreMcpClient;
      return { mcp, calls };
    }

    function makeExec(mcp: MeshcoreMcpClient): {
      executor: import("../../src/agent/session.js").ToolExecutor;
    } {
      const { executor } = createTools({
        mcp,
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      return { executor };
    }

    it("export-contact: forwards optional target; returns name + pubkey + advert hex", async () => {
      const { mcp, calls } = recordingContactMcp();
      const { executor } = makeExec(mcp);
      const r = await executor(
        "home_admin",
        { action: "export-contact", params: { target: "alice" } },
        channelCtx,
      );
      expect(r.content).toContain('exported "alice"');
      expect(r.content).toContain("pubkey=abcd1234");
      expect(r.content).toContain("advert_bytes=6"); // deadbeefcafe = 6 bytes
      expect(r.content).toContain("advert_hex=deadbeefcafe");
      expect(calls).toEqual([
        { method: "exportContact", args: { target: "alice" } },
      ]);
    });

    it("export-contact: omitted target → home node", async () => {
      const { mcp, calls } = recordingContactMcp();
      const { executor } = makeExec(mcp);
      const r = await executor(
        "home_admin",
        { action: "export-contact" },
        channelCtx,
      );
      expect(r.content).toContain('exported "home"');
      expect(calls).toEqual([
        { method: "exportContact", args: { target: undefined } },
      ]);
    });

    it("import-contact: validates even-length hex; forwards to MCP", async () => {
      const { mcp, calls } = recordingContactMcp();
      const { executor } = makeExec(mcp);

      // Missing advertHex.
      const missing = await executor(
        "home_admin",
        { action: "import-contact", params: {} },
        channelCtx,
      );
      expect(missing.content).toMatch(/^error:/);
      expect(missing.content).toContain("advertHex");
      expect(calls).toEqual([]);

      // Odd-length hex.
      const odd = await executor(
        "home_admin",
        { action: "import-contact", params: { advertHex: "abc" } },
        channelCtx,
      );
      expect(odd.content).toMatch(/^error:/);
      expect(odd.content).toContain("even-length hex");
      expect(calls).toEqual([]);

      // Non-hex chars.
      const notHex = await executor(
        "home_admin",
        { action: "import-contact", params: { advertHex: "xyzz" } },
        channelCtx,
      );
      expect(notHex.content).toMatch(/^error:/);

      // Valid call.
      const ok = await executor(
        "home_admin",
        { action: "import-contact", params: { advertHex: "deadbeef" } },
        channelCtx,
      );
      expect(ok.content).toContain("imported contact from 4 advert bytes");
      expect(calls).toEqual([
        { method: "importContact", args: { advertHex: "deadbeef" } },
      ]);
    });

    it("remove-contact: requires target; dispatches and summarizes", async () => {
      const { mcp, calls } = recordingContactMcp();
      const { executor } = makeExec(mcp);
      const empty = await executor(
        "home_admin",
        { action: "remove-contact", params: {} },
        channelCtx,
      );
      expect(empty.content).toMatch(/^error:/);
      expect(calls).toEqual([]);
      const ok = await executor(
        "home_admin",
        { action: "remove-contact", params: { target: "rocky-ridge" } },
        channelCtx,
      );
      expect(ok.content).toContain('removed "rocky-ridge"');
      expect(ok.content).toContain("pubkey=fffffff1");
      expect(calls).toEqual([
        { method: "removeContact", args: { target: "rocky-ridge" } },
      ]);
    });

    it("share-contact: requires target; dispatches and summarizes", async () => {
      const { mcp, calls } = recordingContactMcp();
      const { executor } = makeExec(mcp);
      const ok = await executor(
        "home_admin",
        { action: "share-contact", params: { target: "rocky-ridge" } },
        channelCtx,
      );
      expect(ok.content).toContain('shared "rocky-ridge"');
      expect(calls).toEqual([
        { method: "shareContact", args: { target: "rocky-ridge" } },
      ]);
    });

    it("reset-path: requires target; dispatches and summarizes", async () => {
      const { mcp, calls } = recordingContactMcp();
      const { executor } = makeExec(mcp);
      const ok = await executor(
        "home_admin",
        { action: "reset-path", params: { target: "rocky-ridge" } },
        channelCtx,
      );
      expect(ok.content).toContain('cleared cached path to "rocky-ridge"');
      expect(calls).toEqual([
        { method: "resetContactPath", args: { target: "rocky-ridge" } },
      ]);
    });
  });

  describe("get_node_status surfacing of meshcore-mcp 0.1.6+ home fields", () => {
    // The 0.1.6 read-tier "what hardware am I on?" answer lives on
    // `NodeHealth`, not on the admin command surface. These tests pin
    // that the summarizer emits the new fields so the agent doesn't
    // need to make admin calls (which are remote-only) to learn home
    // identity / config.

    function baseHomeHealth(over: Partial<NodeHealth> = {}): NodeHealth {
      return {
        kind: "home",
        node: "rocky-ridge",
        reachable: true,
        role: 1 as unknown as NodeHealth["role"],
        ...over,
      };
    }

    it("emits firmware (model + build + protocol) when present", async () => {
      const { executor } = createTools({
        mcp: mcpWithHealth(
          baseHomeHealth({
            firmware: {
              protocolVersion: 1,
              buildDate: "19 Feb 2025",
              manufacturerModel: "Heltec V3",
            },
          }),
        ),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      const r = await executor("home_status", {}, channelCtx);
      expect(r.content).toContain('firmware="Heltec V3"');
      expect(r.content).toContain('build="19 Feb 2025"');
      expect(r.content).toContain("proto=1");
    });

    it("emits radio including cr + maxTxPower (new fields surfaced)", async () => {
      const { executor } = createTools({
        mcp: mcpWithHealth(
          baseHomeHealth({
            radio: {
              freqMhz: 915,
              bwKhz: 250,
              sf: 11,
              cr: 5,
              txPower: 14,
              maxTxPower: 22,
            },
          }),
        ),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      const r = await executor("home_status", {}, channelCtx);
      expect(r.content).toContain("radio=915MHz/BW250kHz/SF11/CR4_5/14dBm(max=22)");
    });

    it("emits location (2-decimal lat/lon) when present", async () => {
      const { executor } = createTools({
        mcp: mcpWithHealth(
          baseHomeHealth({ location: { lat: 37.5031, lon: -122.2563 } }),
        ),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      const r = await executor("home_status", {}, channelCtx);
      expect(r.content).toContain("location=37.50,-122.26");
    });

    it("emits auto_add_contacts and device_time_ms when present", async () => {
      const { executor } = createTools({
        mcp: mcpWithHealth(
          baseHomeHealth({
            autoAddContacts: true,
            deviceTimeMs: 1_780_000_000_000,
          }),
        ),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      const r = await executor("home_status", {}, channelCtx);
      expect(r.content).toContain("auto_add_contacts=true");
      expect(r.content).toContain("device_time_ms=1780000000000");
    });

    it("emits stats=[...] with only the fields that are present", async () => {
      const { executor } = createTools({
        mcp: mcpWithHealth(
          baseHomeHealth({
            stats: {
              packetsReceived: 1234,
              packetsSent: 567,
              noiseFloor: -110,
              lastRssi: -85,
              lastSnr: 7,
            },
          }),
        ),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      const r = await executor("home_status", {}, channelCtx);
      expect(r.content).toContain(
        "stats=[rx=1234,tx=567,noise=-110,last_rssi=-85,last_snr=7]",
      );
    });

    it("omits each optional block entirely when absent (the bare minimum still works)", async () => {
      // No firmware, no location, no autoAddContacts, no stats, no
      // deviceTimeMs — should produce a compact summary with only the
      // load-bearing fields.
      const { executor } = createTools({
        mcp: mcpWithHealth(baseHomeHealth()),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        homeNodeName: "test-home",
      });
      const r = await executor("home_status", {}, channelCtx);
      expect(r.content).toContain("kind=home");
      expect(r.content).toContain("node=rocky-ridge");
      expect(r.content).toContain("reachable=true");
      expect(r.content).not.toContain("firmware=");
      expect(r.content).not.toContain("location=");
      expect(r.content).not.toContain("auto_add_contacts=");
      expect(r.content).not.toContain("device_time_ms=");
      expect(r.content).not.toContain("stats=");
    });
  });

  describe("reply→send invariant gate", () => {
    it("rejects decision='reply' when turnHadSuccessfulSend returns false; outcome is not recorded", async () => {
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        turnHadSuccessfulSend: () => false,
        homeNodeName: "test-home",
      });

      const result = await executor(
        "report_outcome",
        {
          decision: "reply",
          reason: "answered the operator",
        },
        channelCtx,
      );
      // Error-shaped result back to the agent.
      expect(result.content).toMatch(/^error:/);
      expect(result.content).toContain("no successful send_mesh_message");
      expect(result.content).toContain("send_mesh_message");
      // Actionable guidance for both correction paths.
      expect(result.content).toContain("send_mesh_message now");
      expect(result.content).toMatch(/ignore|hold/);
      // Outcome MUST NOT be surfaced on either capture path (return value
      // OR `recordOutcome` callback), otherwise the audit log would show
      // a `reply` the agent didn't actually transmit.
      expect(result.outcome).toBeUndefined();
      expect(recorded).toEqual([]);
    });

    it("allows decision='reply' when turnHadSuccessfulSend returns true", async () => {
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        turnHadSuccessfulSend: () => true,
        homeNodeName: "test-home",
      });

      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "operator question answered" },
        channelCtx,
      );
      expect(result.content).toBe("ok");
      expect(result.outcome).toEqual({
        decision: "reply",
        reason: "operator question answered",
      });
      expect(recorded).toEqual([
        { decision: "reply", reason: "operator question answered" },
      ]);
    });

    it("allows decision='ignore' regardless of turnHadSuccessfulSend (no send required)", async () => {
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        turnHadSuccessfulSend: () => false,
        homeNodeName: "test-home",
      });

      const result = await executor(
        "report_outcome",
        { decision: "ignore", reason: "nothing to say" },
        channelCtx,
      );
      expect(result.content).toBe("ok");
      expect(recorded).toEqual([
        { decision: "ignore", reason: "nothing to say" },
      ]);
    });

    it("allows decision='hold' regardless of turnHadSuccessfulSend", async () => {
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        turnHadSuccessfulSend: () => false,
        homeNodeName: "test-home",
      });

      const result = await executor(
        "report_outcome",
        { decision: "hold", reason: "waiting for more context" },
        channelCtx,
      );
      expect(result.content).toBe("ok");
      expect(recorded).toEqual([
        { decision: "hold", reason: "waiting for more context" },
      ]);
    });

    it("when turnHadSuccessfulSend is undefined (legacy / M3 unit tests), reply is allowed without the gate", async () => {
      // The gate is disabled when no callback is supplied so the existing
      // M3 facade tests (which don't construct a coalescer + bridge wire-
      // up) don't have to thread the flag through every fixture.
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        homeNodeName: "test-home",
      });

      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "legacy path" },
        channelCtx,
      );
      expect(result.content).toBe("ok");
      expect(recorded).toEqual([
        { decision: "reply", reason: "legacy path" },
      ]);
    });
  });

  describe("reply-target invariant gate (DM turns)", () => {
    /**
     * Regression for the production cross-wiring bug: a device admin-
     * reply ("OK" from SIERRA Mission Outpost) leaked into the contact
     * stream as a DM turn. The agent assumed the DM was follow-up
     * context for the prior operator request and sent the same
     * confirmation back to the original operator (NOT the dc2bd827
     * sender). Reply→send only checked "did a send happen"; this gate
     * adds "did a send go to the current turn's sender" for DM turns.
     */
    const dmCtx: TurnContext = {
      kind: "contact",
      contactKey: "dc2bd827c96d", // simulated remote node pubkey prefix
      decryptVerified: true,
    };

    it("rejects reply on a DM turn when no send_mesh_message targeted the DM's sender", async () => {
      // Agent sent to someone ELSE (the cross-wired case).
      const sentTo = new Set<string>(["f675a8f2c54b"]);
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        turnHadSuccessfulSend: () => true,
        turnReplyTargets: () => sentTo,
        homeNodeName: "test-home",
      });
      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "thought the DM was follow-up" },
        dmCtx,
      );
      expect(result.content).toMatch(/^error:/);
      expect(result.content).toContain("no send_mesh_message");
      expect(result.content).toContain("targeted the DM sender");
      // Names the actual sender so the agent can correct.
      expect(result.content).toContain("dc2bd827c96d");
      // Lists where it sent so the agent can see the cross-wiring.
      expect(result.content).toContain("f675a8f2c54b");
      // Suggests both correction paths.
      expect(result.content).toMatch(/ignore|send_mesh_message/);
      // Outcome MUST NOT be recorded — same shape as the reply→send gate.
      expect(result.outcome).toBeUndefined();
      expect(recorded).toEqual([]);
    });

    it("allows reply when one send targeted the DM sender (hex prefix match)", async () => {
      // Agent sent to the actual DM sender + also to another contact.
      const sentTo = new Set<string>(["f675a8f2c54b", "dc2bd827c96d"]);
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: (o) => {
          recorded.push(o);
        },
        turnHadSuccessfulSend: () => true,
        turnReplyTargets: () => sentTo,
        homeNodeName: "test-home",
      });
      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "answered the DM" },
        dmCtx,
      );
      expect(result.content).toBe("ok");
      expect(recorded).toEqual([
        { decision: "reply", reason: "answered the DM" },
      ]);
    });

    it("accepts a hex prefix shorter than contactKey (bidirectional match)", async () => {
      // ctx.contactKey is the full prefix; agent might have sent to a
      // shorter prefix. Real-world example: contactKey "abc123def456"
      // and the agent sent to "abc123" (still resolves to same contact).
      const sentTo = new Set<string>(["dc2bd827"]); // shorter than ctx
      const recorded: TurnOutcome[] = [];
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        turnHadSuccessfulSend: () => true,
        turnReplyTargets: () => sentTo,
        homeNodeName: "test-home",
      });
      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "ok" },
        dmCtx,
      );
      expect(result.content).toBe("ok");
      void recorded;
    });

    it("accepts a non-hex target (display name); presumed resolvable", async () => {
      // A display-name send (`target: "alice"`) is accepted on faith —
      // the bridge can't cheaply prove it resolves to the same contact
      // as contactKey here, and a wrong-display-name send is a
      // different failure mode (audit-grep-able). What this gate
      // catches is the structural "didn't even try to reply to the
      // sender" pattern.
      const sentTo = new Set<string>(["alice"]);
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        turnHadSuccessfulSend: () => true,
        turnReplyTargets: () => sentTo,
        homeNodeName: "test-home",
      });
      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "replied to alice by name" },
        dmCtx,
      );
      expect(result.content).toBe("ok");
    });

    it("does NOT gate channel turns (operators on channels may be DM'd legitimately)", async () => {
      // ctx.kind="channel"; ctx.contactKey is undefined. The reply-
      // target invariant only applies to contact turns.
      const sentTo = new Set<string>(["someone_else"]);
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        turnHadSuccessfulSend: () => true,
        turnReplyTargets: () => sentTo,
        homeNodeName: "test-home",
      });
      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "channel reply" },
        channelCtx,
      );
      expect(result.content).toBe("ok");
    });

    it("does NOT gate when turnReplyTargets callback is omitted (legacy / M3 unit tests)", async () => {
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        turnHadSuccessfulSend: () => true,
        homeNodeName: "test-home",
      });
      const result = await executor(
        "report_outcome",
        { decision: "reply", reason: "no gate wired" },
        dmCtx,
      );
      expect(result.content).toBe("ok");
    });

    it("does NOT gate ignore/hold decisions on DM turns regardless of targets", async () => {
      const sentTo = new Set<string>(); // no sends at all
      const { executor } = createTools({
        mcp: unreachableMcp(),
        eventLog: new EventLog(new FakeClock()),
        recordOutcome: () => undefined,
        turnHadSuccessfulSend: () => false,
        turnReplyTargets: () => sentTo,
        homeNodeName: "test-home",
      });
      const ignoreR = await executor(
        "report_outcome",
        { decision: "ignore", reason: "nothing to say" },
        dmCtx,
      );
      expect(ignoreR.content).toBe("ok");
      const holdR = await executor(
        "report_outcome",
        { decision: "hold", reason: "wait for more" },
        dmCtx,
      );
      expect(holdR.content).toBe("ok");
    });
  });
});

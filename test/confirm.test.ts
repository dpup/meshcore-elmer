/**
 * M7 headline acceptance tests — the confirmation flow primitive (PRD §4.3;
 * plan §7 "M7"). Five scenarios, all driving the **production wiring** the
 * `src/index.ts` entrypoint composes: the M3 facade executor wrapped by
 * `withConfirmation(...)`, then dropped into the M5 coalescer as `executor`,
 * then handed to the bridge as `sink`. No test-side custom executor wrap.
 *
 * The dispatch order at a tool call is therefore (per `src/confirm.ts`'s
 * docstring): refractory check → confirmation check → inner facade
 * executor. The coalescer's refractory check is upstream; this file does
 * not exercise it (M5 covers it). The five scenarios here exercise the
 * confirmation seam alone, with scripted confirmers.
 *
 * 1. **Deny path.** A scripted confirmer returns
 *    `{ approved: false, reason: "operator declined" }`. The
 *    `admin_command(target_node:"home", command:"reboot")` returns an
 *    error-shaped `ToolResult` mentioning the reason; the sim's
 *    `commandLog` has no `reboot`; the confirmer was called exactly once
 *    with the right name/ctx and a non-empty preview.
 *
 * 2. **Approve path.** Same script, scripted confirmer returns
 *    `{ approved: true }`. The sim observes the reboot; the
 *    `admin_command` result is the device's success digest (M3 summary
 *    string), not an error.
 *
 * 3. **Non-gated pass-through.** A turn whose script calls
 *    `send_mesh_message(...)` then `report_outcome("reply")`. The
 *    `defaultClassifier` does **not** classify this as gated (PRD §4.3 +
 *    M7 invariant on `confirm.ts`). The confirmer is never called; the
 *    send lands on the mesh (two witnesses, M3/M4 pattern).
 *
 * 4. **Fail-closed on confirmer throw.** A scripted confirmer that throws.
 *    The wrap returns an error-shaped `ToolResult`; the sim's `commandLog`
 *    never sees a `reboot`; the throw was routed through `onError`. The
 *    bridge cadence survives (no errors leak into the bridge's `onError`).
 *
 * 5. **Preview comes from `ADMIN_COMMANDS["reboot"].preview(home, {})`.**
 *    Assert the surfaced `preview` string equals what the device-layer's
 *    own registry produces — proves the bridge isn't synthesizing its own
 *    preview text (PRD §8.4 "MUST NOT contact the device").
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
import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import {
  Bridge,
  buildContextFromEvent,
  formatUserMessageWindow,
} from "../src/bridge.js";
import { createTools } from "../src/agent/tools.js";
import {
  defaultClassifier,
  defaultPreviewBuilder,
  withConfirmation,
} from "../src/confirm.js";
import type {
  Confirmer,
  ConfirmationRequest,
} from "../src/confirm.js";
import {
  WINDOW_DIRECTED_DEFAULT_MS,
  createCoalescer,
} from "../src/meshcore/coalescer.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import type { TurnOutcome } from "../src/agent/session.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

// ---------------------------------------------------------------------------
// World & scenarios
// ---------------------------------------------------------------------------

/**
 * A small world with the home node + one resolvable contact "alice", a
 * channel slot (3) for the channel-event harness. `node("home")` advertises
 * `name: "home"` (the M7 classifier matches on this string).
 */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "general")],
  });
}

/** One DM from alice — the trigger for both the deny and approve admin scenarios. */
function oneDm(): Scenario {
  return scenario([
    at("1s", { kind: "message", from: "alice", text: "reboot please" }),
  ]);
}

/** One DM from alice — the trigger for the non-gated send_mesh_message scenario. */
function oneDmForSend(): Scenario {
  return scenario([
    at("1s", { kind: "message", from: "alice", text: "are you there?" }),
  ]);
}

// ---------------------------------------------------------------------------
// Test harness wiring helper — mirrors src/index.ts production composition.
// ---------------------------------------------------------------------------

interface Wiring {
  /** What `defaultClassifier` was built around — the sim's home node name. */
  homeNodeName: string;
  /** The bridge under test (already started). */
  bridge: Bridge;
  /** The fake session the bridge runs turns against. */
  session: FakeAgentSession;
  /** Errors the bridge reported through its `onError` hook. */
  bridgeErrors: unknown[];
  /** Errors the confirmation wrap reported through its `onError` hook. */
  confirmErrors: unknown[];
  /** Decoded outcomes the bridge's recorder observed, in order. */
  recordedOutcomes: TurnOutcome[];
}

/**
 * Compose the production stack against the sim harness with a scripted
 * {@link Confirmer}. Mirrors `src/index.ts` step-for-step: createTools →
 * surveyMesh → withConfirmation → createCoalescer with `executor:
 * guardedExecutor` → Bridge with `sink: coalescer`. No test-side custom
 * executor wrap.
 */
async function wireProductionStack(
  harness: SimServer,
  mcp: MeshcoreMcpClient,
  scripted: FakeAgentSession,
  confirmer: Confirmer,
): Promise<Wiring> {
  const eventLog = new EventLog(harness.clock);
  const recorder = Bridge.createRecorder();
  const recordedOutcomes: TurnOutcome[] = [];

  // The home node name comes from the same surveyMesh src/index.ts uses.
  // Resolved before createTools so the M3 facade routes home_admin actions
  // (e.g. action="reboot") against the actual sim home node.
  const homeNodeName = await mcp
    .surveyMesh()
    .then((s) => s.home.name);

  const { executor } = createTools({
    mcp,
    eventLog,
    recordOutcome: (outcome) => {
      recordedOutcomes.push(outcome);
      recorder.recordOutcome(outcome);
    },
    homeNodeName,
  });

  const confirmErrors: unknown[] = [];
  const guardedExecutor = withConfirmation(executor, {
    confirmer,
    classifier: defaultClassifier({ homeNodeName }),
    previewBuilder: defaultPreviewBuilder(),
    onError: (err) => confirmErrors.push(err),
  });

  const bridgeErrors: unknown[] = [];
  const coalescer = createCoalescer({
    session: scripted,
    executor: guardedExecutor,
    buildContext: (event) => buildContextFromEvent(event),
    formatUserMessage: (events) => formatUserMessageWindow(events),
    clock: harness.clock,
    onError: (err) => bridgeErrors.push(err),
  });

  const bridge = new Bridge({
    mcp,
    session: scripted,
    eventLog,
    executor: guardedExecutor,
    clock: harness.clock,
    sink: coalescer,
    onError: (err) => bridgeErrors.push(err),
  });
  recorder.attach(bridge);
  await bridge.start();

  return {
    homeNodeName,
    bridge,
    session: scripted,
    bridgeErrors,
    confirmErrors,
    recordedOutcomes,
  };
}

/** Advance past the directed-window debounce so the coalescer fires the turn. */
async function settleOneTurn(harness: SimServer, bridge: Bridge): Promise<void> {
  // Scenario events fire at t=1s; window closes at t=1s + WINDOW_DIRECTED.
  await harness.advance(`${2_000 + WINDOW_DIRECTED_DEFAULT_MS}ms`);
  await harness.flush();
  await bridge.flush();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Confirmation flow — production wiring (M7)", () => {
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
  // 1. Deny path
  // -------------------------------------------------------------------------
  it("denied admin_command returns an error-shaped ToolResult, sim never sees reboot, confirmer called exactly once with the right preview", async () => {
    harness = await makeSimServer({ world: world(), scenario: oneDm() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // Outcome `ignore` — the coalescer clears the buffer with no re-arm.
    // (Choosing `hold` here would re-fire the window after debounce and
    // need a second scripted turn — orthogonal to what this test asserts.)
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "remote_admin",
            input: { node: "home", command: "reboot" },
          },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "denied — stood down" },
          },
        ],
        outcome: { decision: "ignore", reason: "denied — stood down" },
      }),
    ]);

    const confirmCalls: ConfirmationRequest[] = [];
    const confirmer: Confirmer = async (req) => {
      confirmCalls.push(req);
      return { approved: false, reason: "operator declined" };
    };

    const wired = await wireProductionStack(harness, mcp, session, confirmer);
    bridge = wired.bridge;

    await settleOneTurn(harness, bridge);

    // One turn ran; its scripted tool list ran in order.
    expect(session.turns).toHaveLength(1);
    const turn = session.turns[0];
    expect(turn?.calls.map((c) => c.name)).toEqual([
      "remote_admin",
      "report_outcome",
    ]);

    // admin_command's executor result was the deny error string.
    const adminCall = turn?.calls.find((c) => c.name === "remote_admin");
    expect(adminCall?.result?.content).toMatch(/^error: remote_admin denied:/);
    expect(adminCall?.result?.content).toContain("operator declined");

    // The confirmer was called exactly once for the gated call, with the
    // right toolName, the right ctx (contact-kind from the DM), and a
    // non-empty preview.
    expect(confirmCalls).toHaveLength(1);
    const req = confirmCalls[0];
    expect(req?.toolName).toBe("remote_admin");
    expect(req?.ctx.kind).toBe("contact");
    expect(typeof req?.preview).toBe("string");
    expect((req?.preview ?? "").length).toBeGreaterThan(0);

    // The sim NEVER saw a reboot — the deny short-circuited before `mcp.admin`
    // was ever called.
    const rebootCommands = harness.sim.commandLog.filter(
      (c) => c.method === "reboot",
    );
    expect(rebootCommands).toEqual([]);

    // Bridge cadence survived; no errors leaked through the bridge's onError
    // (the confirmer didn't throw, so no confirm errors either).
    expect(wired.bridgeErrors).toEqual([]);
    expect(wired.confirmErrors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 2. Approve path
  // -------------------------------------------------------------------------
  it("approved home_admin reboot reaches the device, sim records reboot, ToolResult is the success digest", async () => {
    // Home reboots now flow through the `home_admin` multiplexer
    // (action: "reboot") — `remote_admin` rejects calls targeting the
    // home node. The M7 defaultClassifier predates this split and only
    // gates `remote_admin`; `home_admin` is NOT yet wrapped by M7
    // confirmation in this test (M8's withAdminAuthz is the gate for
    // home_admin in production). What this test still pins is the
    // end-to-end device dispatch: the home reboot action reaches
    // `client.reboot()` on the sim and the agent sees the M3 admin
    // success digest as the ToolResult.
    harness = await makeSimServer({ world: world(), scenario: oneDm() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "home_admin",
            input: { action: "reboot" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "executed approved reboot" },
          },
        ],
        outcome: { decision: "reply", reason: "executed approved reboot" },
      }),
    ]);

    // The classifier does not gate home_admin, so the confirmer should
    // not be called — wire one anyway to capture any accidental hit.
    const confirmCalls: ConfirmationRequest[] = [];
    const confirmer: Confirmer = async (req) => {
      confirmCalls.push(req);
      return { approved: true };
    };

    const wired = await wireProductionStack(harness, mcp, session, confirmer);
    bridge = wired.bridge;

    await settleOneTurn(harness, bridge);

    expect(session.turns).toHaveLength(1);
    const turn = session.turns[0];
    expect(turn?.calls.map((c) => c.name)).toEqual([
      "home_admin",
      "report_outcome",
    ]);

    // home_admin's executor result is the M3 admin success digest —
    // NOT an error. It includes `command=reboot` and `tier=destructive`
    // from the AdminResult per `tools.ts:summarizeAdminResult`.
    const adminCall = turn?.calls.find((c) => c.name === "home_admin");
    const content = adminCall?.result?.content ?? "";
    expect(content.startsWith("error:")).toBe(false);
    expect(content).toContain("command=reboot");
    expect(content).toContain("tier=destructive");

    // The M7 classifier doesn't gate home_admin — the confirmer should
    // not have been asked. M8's withAdminAuthz is the production gate.
    expect(confirmCalls).toEqual([]);

    // The sim DID see the reboot — `mcp.admin(...)` reached the device via
    // the home path (`client.reboot()`).
    const rebootCommands = harness.sim.commandLog.filter(
      (c) => c.method === "reboot",
    );
    expect(rebootCommands.length).toBeGreaterThanOrEqual(1);

    expect(wired.bridgeErrors).toEqual([]);
    expect(wired.confirmErrors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 3. Non-gated call passes through
  // -------------------------------------------------------------------------
  it("send_mesh_message is NOT classified as gated — confirmer never called, send lands on the mesh (two witnesses)", async () => {
    harness = await makeSimServer({
      world: world(),
      scenario: oneDmForSend(),
    });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "send_mesh_message",
            input: { target: "alice", text: "ack" },
          },
          {
            name: "report_outcome",
            input: { decision: "reply", reason: "answered query" },
          },
        ],
        outcome: { decision: "reply", reason: "answered query" },
      }),
    ]);

    // A confirmer that, if called, would fail the test by tagging the call
    // — but the M7 default classifier should never invoke it for
    // send_mesh_message.
    const confirmCalls: ConfirmationRequest[] = [];
    const confirmer: Confirmer = async (req) => {
      confirmCalls.push(req);
      return { approved: true };
    };

    const wired = await wireProductionStack(harness, mcp, session, confirmer);
    bridge = wired.bridge;

    await settleOneTurn(harness, bridge);

    expect(session.turns).toHaveLength(1);

    // The confirmer was never called — defaultClassifier returned false.
    expect(confirmCalls).toEqual([]);

    // Witness 1: a `direction:"out"` traffic event with text "ack".
    const traffic = await mcp.getRecentTraffic();
    const outEvents = traffic.filter((e) => e.direction === "out");
    expect(outEvents.some((e) => e.text === "ack")).toBe(true);

    // Witness 2: the sim recorded a sendTextMessage with the matching text.
    const sendCommands = harness.sim.commandLog.filter(
      (c) => c.method === "sendTextMessage",
    );
    expect(sendCommands.length).toBeGreaterThanOrEqual(1);
    expect(sendCommands[0]?.args).toMatchObject({ text: "ack" });

    expect(wired.bridgeErrors).toEqual([]);
    expect(wired.confirmErrors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 4. Fail-closed on confirmer throw
  // -------------------------------------------------------------------------
  it("a thrown confirmer fails closed: gated call returns error-shaped ToolResult, sim never sees reboot, throw routed through onError", async () => {
    harness = await makeSimServer({ world: world(), scenario: oneDm() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // Outcome `ignore` — see the deny-path test's note for why hold would
    // need a second scripted turn (the coalescer re-arms on hold).
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "remote_admin",
            input: { node: "home", command: "reboot" },
          },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "fail-closed — stood down" },
          },
        ],
        outcome: { decision: "ignore", reason: "fail-closed — stood down" },
      }),
    ]);

    const thrown = new Error("approval channel offline");
    const confirmer: Confirmer = async () => {
      throw thrown;
    };

    const wired = await wireProductionStack(harness, mcp, session, confirmer);
    bridge = wired.bridge;

    await settleOneTurn(harness, bridge);

    expect(session.turns).toHaveLength(1);
    const turn = session.turns[0];
    const adminCall = turn?.calls.find((c) => c.name === "remote_admin");
    expect(adminCall?.result?.content).toMatch(/^error: remote_admin denied:/);
    expect(adminCall?.result?.content).toContain("approval channel offline");

    // The sim NEVER saw a reboot — fail-closed kept the call off the device.
    const rebootCommands = harness.sim.commandLog.filter(
      (c) => c.method === "reboot",
    );
    expect(rebootCommands).toEqual([]);

    // The throw was routed through the confirmation wrap's onError.
    expect(wired.confirmErrors).toEqual([thrown]);

    // The bridge's own onError was not asked to swallow a turn-level throw —
    // the wrap absorbed the throw and returned an error-shaped result.
    expect(wired.bridgeErrors).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 5. Preview comes from ADMIN_COMMANDS["reboot"].preview(home, {}).
  // -------------------------------------------------------------------------
  it("the surfaced preview is verbatim what ADMIN_COMMANDS['reboot'].preview(homeNodeName, {}) produces — no bridge-side paraphrase, no device round-trip", async () => {
    harness = await makeSimServer({ world: world(), scenario: oneDm() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // Outcome `ignore` — see the deny-path test's note.
    const session = new FakeAgentSession([
      scriptTurn({
        tools: [
          {
            name: "remote_admin",
            input: { node: "home", command: "reboot" },
          },
          {
            name: "report_outcome",
            input: { decision: "ignore", reason: "preview-pin only" },
          },
        ],
        outcome: { decision: "ignore", reason: "preview-pin only" },
      }),
    ]);

    const confirmCalls: ConfirmationRequest[] = [];
    const confirmer: Confirmer = async (req) => {
      confirmCalls.push(req);
      return { approved: false, reason: "preview-pinning only" };
    };

    const wired = await wireProductionStack(harness, mcp, session, confirmer);
    bridge = wired.bridge;

    // Capture a baseline against the device-layer registry BEFORE driving
    // the turn — pure, no device contact (PRD §8.4).
    const rebootDef = ADMIN_COMMANDS["reboot"];
    expect(rebootDef).toBeDefined();
    // The registry's preview accepts the inferred params shape; reboot's
    // schema is an empty object — pass `{}` as the M7 default does for an
    // omitted `params` field.
    const expected = (rebootDef as { preview: (n: string, p: unknown) => string }).preview(
      wired.homeNodeName,
      {},
    );

    await settleOneTurn(harness, bridge);

    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]?.preview).toBe(expected);
  });
});

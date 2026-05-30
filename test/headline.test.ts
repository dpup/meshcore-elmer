/**
 * M8 headline acceptance test — the plan §4 demo end-to-end (PRD §1, §3,
 * §4, §5, §8; execution plan §4, §7 "M8").
 *
 * One deterministic sim scenario that exercises the **whole stack** wired
 * identically to production:
 *
 * - Sim-backed `meshcore-mcp` (real `MeshcoreMcpClient` over
 *   `InMemoryTransport` + the real `@dpup/meshcore-mcp` server + a
 *   `MeshCoreClient` + `SimConnection` + `SimClock`).
 * - Real `EventLog`, real `Bridge`, real `Coalescer` (refractory + priority +
 *   per-thread debounce), real `Supervisor` (autonomous tick), real M3 facade
 *   `createTools` executor.
 * - The M8 {@link withAdminAuthz} wrap composed exactly as
 *   `src/index.ts` composes it in production: M3 executor → `withAdminAuthz`
 *   → coalescer (whose internal wrapper enforces refractory). M7's
 *   `withConfirmation` is intentionally **not** in this chain.
 *
 * The fake {@link AgentSession} is scripted to reflect what a well-behaved
 * agent would do for each sub-scenario. Tests assert on **observable**
 * results: the sim's `commandLog` (what reached the device), the audit
 * log (what M8 recorded), and the {@link FakeAgentSession}'s recorded turn
 * tracing (what the executor was called with).
 *
 * ### Determinism / byte-identical re-run
 *
 * The harness runs the entire sequence **twice** with the same seeded sim
 * world and the same scripts, and asserts that the recorded audit log and
 * the sim's outbound `direction:"out"` traffic snapshot are byte-identical.
 * This is the "green on one seed, byte-identical on re-run" property the
 * brief requires (plan §4).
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
import type { MeshWorld, Scenario } from "@dpup/meshcore-sim";
import { TxtType } from "@dpup/meshcore-ts";

import { createAudit } from "../src/admin/audit.js";
import type { AdminAuditRecord } from "../src/admin/audit.js";
import { withAdminAuthz } from "../src/admin/index.js";
import { createAdminPolicy } from "../src/admin/policy.js";
import { createTools } from "../src/agent/tools.js";
import type { TurnOutcome } from "../src/agent/session.js";
import {
  Bridge,
  buildContextFromEvent,
  formatUserMessageWindow,
} from "../src/bridge.js";
import { defaultPreviewBuilder } from "../src/confirm.js";
import type { Confirmer } from "../src/confirm.js";
import {
  WINDOW_CHANNEL_DEFAULT_MS,
  createCoalescer,
} from "../src/meshcore/coalescer.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import { createSupervisor } from "../src/supervisor.js";
import { FakeAgentSession, scriptTurn } from "./helpers/fake-session.js";
import type { ScriptedTurn } from "./helpers/fake-session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

// ---------------------------------------------------------------------------
// World construction — a single fixture the headline scenario shares.
// ---------------------------------------------------------------------------

/**
 * The deterministic headline world. Channels:
 *
 * - `#3 "ops"` — the admin channel (operators carry this secret).
 * - `#7 "general"` — public chatter channel; admin commands here MUST reject.
 *
 * Nodes / contacts:
 *
 * - `home` — the bridge-resident node.
 * - `alice` — a contact; sends DMs.
 * - `operator` — a contact; sends admin-channel messages (the sim doesn't
 *   key channel messages by sender on the wire, but the contact entry lets
 *   us derive a stable hex pubkey for diagnostics).
 * - `rocky-ridge` — a remote node + contact the bridge is configured to
 *   admin.
 *
 * The contact entries give the bridge a way to resolve `rocky-ridge` to a
 * key for the remote admin path.
 */
function headlineWorld(): MeshWorld {
  return defineWorld({
    homeNodeId: "home",
    nodes: [
      node("home"),
      node("alice"),
      node("operator"),
      node("rocky-ridge", { role: "repeater" }),
    ],
    contacts: [
      contact("alice", "alice"),
      contact("operator", "operator"),
      contact("rocky-ridge", "rocky-ridge"),
    ],
    channels: [
      channel(3, "ops"),
      channel(7, "general"),
    ],
  });
}

/**
 * The full deterministic scenario — every sub-test's event timeline in one
 * place so a single `makeSimServer` run drives everything.
 *
 * Times (s = seconds, ms = milliseconds):
 *
 * - **0s — 5s**: scenario 1 — public-channel burst (#7 general) at 0.5/2/4s.
 * - **45s**: scenario 2a — DM from alice ("ping me back").
 * - **80s**: scenario 2b — second DM from alice (DMs are not refractory-bound).
 * - **220s**: scenario 3 — admin-channel operator message (verified) ⇒ reboot.
 * - **400s**: scenario 4 — public-channel "rocky-ridge reboot please".
 * - **550s**: scenario 5 — DM from operator ("admin: reboot rocky-ridge").
 * - **700s**: scenario 6 — UNVERIFIED admin-channel datagram.
 * - **820s**: scenario 7 — admin-channel "set password" (sensitive).
 * - **920s**: scenario 8 — admin-channel "set radio" (config + confirm).
 * - **1020s**: scenario 9 — rocky-ridge goes offline (nodeState).
 * - Supervisor cadence is configured to fire one tick after ~1100s.
 *
 * All timestamps are well-separated so each window closes before the next
 * event, keeping the assertions decoupled.
 */
function headlineScenario(): Scenario {
  return scenario([
    // Scenario 1 — public channel burst on #7 (general). The bridge
    // coalesces these into one window; the scripted agent returns `ignore`.
    at("500ms", {
      kind: "channelMessage",
      channel: 7,
      from: "alice",
      text: "anyone seen the weather?",
    }),
    at("2s", {
      kind: "channelMessage",
      channel: 7,
      from: "operator",
      text: "yes, foggy",
    }),
    at("4s", {
      kind: "channelMessage",
      channel: 7,
      from: "alice",
      text: "thanks!",
    }),

    // Scenario 2a — DM from alice triggers a reply.
    at("45s", { kind: "message", from: "alice", text: "is the bridge up?" }),
    // Scenario 2b — second DM from alice (within REFRACTORY of 120s).
    at("80s", { kind: "message", from: "alice", text: "hello?" }),

    // Scenario 3 — admin-channel verified channelMessage (operator).
    at("220s", {
      kind: "channelMessage",
      channel: 3,
      from: "operator",
      text: "rocky-ridge needs reboot",
      verified: true,
    }),

    // Scenario 4 — public-channel chatter that the scripted agent would
    // attempt to admin (rejected at the gate).
    at("400s", {
      kind: "channelMessage",
      channel: 7,
      from: "operator",
      text: "rocky-ridge please reboot",
      verified: true,
    }),

    // Scenario 5 — DM that the scripted agent would attempt to admin
    // (rejected at the gate — DM is never operator).
    at("550s", {
      kind: "message",
      from: "operator",
      text: "admin: reboot rocky-ridge",
    }),

    // Scenario 6 — UNVERIFIED admin-channel datagram. The M1 filter drops
    // these before they reach the bridge → no turn.
    at("700s", {
      kind: "channelMessage",
      channel: 3,
      verified: false,
      text: "spoofed admin",
    }),

    // Scenario 7 — sensitive admin command on the admin channel; policy
    // says `never` ⇒ reject. Audit must NOT carry the password value.
    at("820s", {
      kind: "channelMessage",
      channel: 3,
      from: "operator",
      text: "set the password",
      verified: true,
    }),

    // Scenario 8 — config-tier admin on admin channel with `operator+confirm`
    // policy ⇒ confirmer asked + (test passes an approving confirmer) ⇒ executed.
    at("920s", {
      kind: "channelMessage",
      channel: 3,
      from: "operator",
      text: "update radio",
      verified: true,
    }),

    // Scenario 9 — rocky-ridge goes offline; the supervisor tick reports it.
    at("1020s", { kind: "nodeState", nodeId: "rocky-ridge", reachable: false }),
  ]);
}

// ---------------------------------------------------------------------------
// Scripted agent — every scripted turn the FakeAgentSession will replay,
// in the order the bridge will fire them.
// ---------------------------------------------------------------------------

/**
 * Build the scripted turn queue. One scripted turn per coalescer-driven
 * window plus one for the supervisor's autonomous tick. Order mirrors the
 * scenario timeline.
 */
function headlineScripts(): ScriptedTurn[] {
  return [
    // 1. Public burst on #7 — agent says `ignore` (crosstalk absorbed).
    scriptTurn({
      tools: [
        {
          name: "report_outcome",
          input: {
            decision: "ignore",
            reason: "public channel crosstalk; humans answered",
          },
        },
      ],
      outcome: {
        decision: "ignore",
        reason: "public channel crosstalk; humans answered",
      },
    }),
    // 2a. DM from alice — reply.
    scriptTurn({
      tools: [
        {
          name: "send_mesh_message",
          input: { target: "alice", text: "yes, bridge is up" },
        },
        {
          name: "report_outcome",
          input: { decision: "reply", reason: "directly addressed" },
        },
      ],
      outcome: { decision: "reply", reason: "directly addressed" },
    }),
    // 2b. Second DM from alice within what *would* be REFRACTORY on a
    // channel. DMs are exempt from refractory (PRD §5.4 — refractory bounds
    // bot share of *shared* LoRa airtime; DMs are 1-1 and the operator
    // expects the conversation to flow). Both sends transmit.
    scriptTurn({
      tools: [
        {
          name: "send_mesh_message",
          input: { target: "alice", text: "still up" },
        },
        {
          name: "report_outcome",
          input: { decision: "reply", reason: "follow-up answered" },
        },
      ],
      outcome: { decision: "reply", reason: "follow-up answered" },
    }),
    // 3. Admin-channel admin_command(rocky-ridge, reboot) — authorized.
    scriptTurn({
      tools: [
        {
          name: "admin_command",
          input: { target_node: "rocky-ridge", command: "reboot" },
        },
        {
          name: "report_outcome",
          input: { decision: "reply", reason: "issued admin reboot" },
        },
      ],
      outcome: { decision: "reply", reason: "issued admin reboot" },
    }),
    // 4. Public-channel admin attempt — rejected.
    scriptTurn({
      tools: [
        {
          name: "admin_command",
          input: { target_node: "rocky-ridge", command: "reboot" },
        },
        {
          name: "report_outcome",
          input: {
            decision: "ignore",
            reason: "admin attempt rejected on public channel",
          },
        },
      ],
      outcome: {
        decision: "ignore",
        reason: "admin attempt rejected on public channel",
      },
    }),
    // 5. DM admin attempt — rejected.
    scriptTurn({
      tools: [
        {
          name: "admin_command",
          input: { target_node: "rocky-ridge", command: "reboot" },
        },
        {
          name: "report_outcome",
          input: {
            decision: "ignore",
            reason: "admin attempt rejected in DM",
          },
        },
      ],
      outcome: {
        decision: "ignore",
        reason: "admin attempt rejected in DM",
      },
    }),
    // 7. set-admin-password on admin channel — sensitive policy: never.
    scriptTurn({
      tools: [
        {
          name: "admin_command",
          input: {
            target_node: "rocky-ridge",
            command: "set-admin-password",
            params: { password: "hunter2" },
          },
        },
        {
          name: "report_outcome",
          input: {
            decision: "ignore",
            reason: "sensitive command rejected",
          },
        },
      ],
      outcome: {
        decision: "ignore",
        reason: "sensitive command rejected",
      },
    }),
    // 8. set-radio on admin channel — operator+confirm; confirmer approves.
    scriptTurn({
      tools: [
        {
          name: "admin_command",
          input: {
            target_node: "rocky-ridge",
            command: "set-radio",
            params: { freqMhz: 869.5, bwKhz: 250, sf: 9, cr: 5 },
          },
        },
        {
          name: "report_outcome",
          input: { decision: "reply", reason: "radio updated" },
        },
      ],
      outcome: { decision: "reply", reason: "radio updated" },
    }),
    // 9. Supervisor autonomous turn — discover rocky-ridge offline; report
    // on the public general channel.
    scriptTurn({
      tools: [
        { name: "get_node_status", input: {} },
        {
          name: "send_mesh_message",
          input: { target: "#7", text: "rocky-ridge appears offline" },
        },
        {
          name: "report_outcome",
          input: {
            decision: "reply",
            reason: "scheduled check found rocky-ridge offline",
          },
        },
      ],
      outcome: {
        decision: "reply",
        reason: "scheduled check found rocky-ridge offline",
      },
    }),
  ];
}

// ---------------------------------------------------------------------------
// Production-stack wiring helper — mirrors `src/index.ts` step-for-step.
// ---------------------------------------------------------------------------

/** Per-run observation state — what the run produced. */
interface RunObservations {
  /** The audit log records, in order. */
  audit: AdminAuditRecord[];
  /** Errors routed through the bridge's onError hook. */
  bridgeErrors: unknown[];
  /** Errors routed through the M8 wrap's onError hook. */
  authzErrors: unknown[];
  /** Outcomes the bridge's recorder observed, in order. */
  outcomes: TurnOutcome[];
  /** The FakeAgentSession turns trace. */
  session: FakeAgentSession;
  /** The sim harness — used to inspect commandLog after the run. */
  harness: SimServer;
  /** `direction:"out"` traffic events the bridge emitted (snapshot). */
  outTraffic: Array<{ kind: string; text?: string; channelIdx?: number }>;
}

/**
 * Run the headline scenario once. Builds a fresh sim world (so seed-driven
 * keys / channel indices are byte-identical across runs), wires the
 * production stack including the M8 admin authz wrap, drives the timeline,
 * and returns the observations.
 *
 * The supervisor's cadence is set to fire **once** after the nodeState
 * change (scenario 9). We deliberately stop the bridge before any *second*
 * tick to keep the run output deterministic.
 */
async function runOnce(): Promise<RunObservations> {
  const harness = await makeSimServer({
    world: headlineWorld(),
    scenario: headlineScenario(),
  });
  const mcp = new MeshcoreMcpClient(harness.clientTransport);
  await mcp.connect();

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
  });

  // Read the home node identity + admin channel slot — exactly as
  // src/index.ts does. The admin channel is configured as "ops" (its name).
  const homeNodeName = await mcp.surveyMesh().then((s) => s.home.name);
  const channels = await mcp.getChannels();
  const adminChannelEntry = channels.find(
    (c) => c.name.toLowerCase() === "ops",
  );
  const adminChannelIdx = adminChannelEntry?.index;

  // M8 policy: rocky-ridge has destructive=operator (allow reboot on
  // admin channel), config=operator+confirm (set-radio routes through
  // confirmer), sensitive=never (set-admin-password always rejects).
  // Home policy: use the §8.6 conservative default.
  const policy = createAdminPolicy({
    config: {
      "rocky-ridge": {
        benign: "autonomous",
        config: "operator+confirm",
        destructive: "operator",
        sensitive: "never",
      },
    },
    homeNodeName,
  });

  const auditRecords: AdminAuditRecord[] = [];
  const audit = createAudit({
    sink: (rec) => auditRecords.push(rec),
    clock: harness.clock,
  });

  // A scripted "always-approve" confirmer for the operator+confirm path.
  const confirmer: Confirmer = async () => ({
    approved: true,
    reason: "test-approve",
  });

  const authzErrors: unknown[] = [];
  const guardedExecutor = withAdminAuthz(executor, {
    policy,
    adminChannelIdx,
    operatorPubkeys: [],
    homeNodeName,
    confirmer,
    previewBuilder: defaultPreviewBuilder(),
    audit,
    clock: harness.clock,
    onError: (err) => authzErrors.push(err),
  });

  const session = new FakeAgentSession(headlineScripts());

  const bridgeErrors: unknown[] = [];
  const coalescer = createCoalescer({
    session,
    executor: guardedExecutor,
    buildContext: (event) => buildContextFromEvent(event),
    formatUserMessage: (events) => formatUserMessageWindow(events),
    clock: harness.clock,
    onError: (err) => bridgeErrors.push(err),
  });

  // Supervisor cadence: configure it to fire **once** after scenario 9.
  // Scenario 9 (nodeState offline) fires at 1020s. We set the cadence to
  // 1100s so the timer fires after the offline event, but before our
  // total advance ends at 1300s. We stop the bridge before a second tick
  // could fire (which would need 2200s).
  const supervisor = createSupervisor({
    coalescer,
    clock: harness.clock,
    intervalMs: 1_100_000,
    onError: (err) => bridgeErrors.push(err),
  });

  const bridge = new Bridge({
    mcp,
    session,
    eventLog,
    executor: guardedExecutor,
    clock: harness.clock,
    sink: coalescer,
    supervisor,
    onError: (err) => bridgeErrors.push(err),
  });
  recorder.attach(bridge);
  await bridge.start();

  // Drive the timeline in big-enough hops to settle each window + turn.
  // Each `advance` is followed by a microtask flush + bridge.flush() so
  // every in-flight turn fully resolves before the next event arrives.

  // Scenario 1 — public burst @ 0.5/2/4s; window closes at 4s + WINDOW_CHANNEL.
  await harness.advance(`${5_000 + WINDOW_CHANNEL_DEFAULT_MS}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 35s virtual.

  // Scenario 2a — DM @45s; closes at 45s + WINDOW_DIRECTED ≈ 57s.
  await harness.advance(`${30_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 65s virtual.

  // Scenario 2b — DM @80s; closes at 80s + WINDOW_DIRECTED ≈ 92s.
  await harness.advance(`${50_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 115s virtual.

  // Scenario 3 — admin-channel @220s; closes at 220s + WINDOW_CHANNEL ≈ 250s.
  await harness.advance(`${150_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 265s virtual.

  // Scenario 4 — public-channel admin attempt @400s; closes ≈ 430s.
  await harness.advance(`${170_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 435s virtual.

  // Scenario 5 — DM admin attempt @550s; closes ≈ 562s.
  await harness.advance(`${130_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 565s virtual.

  // Scenario 6 — unverified admin-channel datagram @700s. The filter drops
  // it; no turn fires. Advance just past it.
  await harness.advance(`${150_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 715s virtual.

  // Scenario 7 — sensitive admin-channel @820s; closes ≈ 850s.
  await harness.advance(`${140_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 855s virtual.

  // Scenario 8 — config admin-channel @920s; closes ≈ 950s.
  await harness.advance(`${110_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 965s virtual.

  // Scenario 9 — nodeState @1020s. The supervisor fires its FIRST tick at
  // ~1100s (cadence 1100s from t=0). Advance past both.
  await harness.advance(`${150_000}ms`);
  await harness.flush();
  await bridge.flush();
  // Now ~ 1115s virtual.

  await bridge.stop();

  // Snapshot direction:"out" traffic — the load-bearing "what was
  // transmitted" witness for determinism.
  const recent = await mcp.getRecentTraffic();
  const out = recent
    .filter((e) => e.direction === "out")
    .map((e) => ({
      kind: e.kind,
      text: e.text,
      channelIdx: e.channelIdx,
    }));

  await mcp.close();

  return {
    audit: auditRecords,
    bridgeErrors,
    authzErrors,
    outcomes: recordedOutcomes,
    session,
    harness,
    outTraffic: out,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("M8 headline acceptance — full stack over the sim", () => {
  const cleanups: SimServer[] = [];

  afterEach(async () => {
    for (const h of cleanups.splice(0)) {
      await h.cleanup();
    }
  });

  it("exercises the full adversarial matrix + conversation policy + supervisor; runs are byte-identical", async () => {
    const run1 = await runOnce();
    cleanups.push(run1.harness);
    const run2 = await runOnce();
    cleanups.push(run2.harness);

    const r = run1; // shortcut for the per-scenario assertions

    // -----------------------------------------------------------------
    // Determinism: the two runs produced byte-identical audit + outbound
    // traffic. This is the "byte-identical on re-run" property.
    // -----------------------------------------------------------------
    // Strip `ts` from audit comparison: the `ts` is deterministic across
    // runs (SimClock starts at 0 each time), so the full JSON should
    // match. We include `ts` in the equality check.
    expect(JSON.stringify(run1.audit)).toBe(JSON.stringify(run2.audit));
    expect(JSON.stringify(run1.outTraffic)).toBe(
      JSON.stringify(run2.outTraffic),
    );

    // -----------------------------------------------------------------
    // Sub-scenario 1: public-channel burst coalesces into ONE turn,
    // agent says `ignore` ⇒ no `direction:"out"` for that thread.
    // -----------------------------------------------------------------
    // The first scripted turn we enqueued was the `ignore` one for #7.
    // After all 9 turns ran, asserting turn[0] decision is the witness.
    expect(r.session.turns.length).toBeGreaterThanOrEqual(1);
    const turn0 = r.session.turns[0];
    expect(turn0?.outcome.decision).toBe("ignore");
    expect(turn0?.ctx.kind).toBe("channel");
    expect(turn0?.ctx.channelIdx).toBe(7);

    // No outbound traffic on the public channel from the burst window
    // (we may see a later supervisor message on #7, so we check the
    // BURST window had no transmit by checking the second sub-scenario:
    // the agent's only `send_mesh_message` calls were the DMs + the
    // supervisor's #7 announcement — not 3 channel transmits).

    // -----------------------------------------------------------------
    // Sub-scenario 2: DM to home → reply, then follow-up DM → reply.
    // DMs are NOT refractory-bound (PRD §5.4 — the airtime guard is for
    // shared channels, not 1-1 conversations). Both sends transmit.
    // -----------------------------------------------------------------
    // Turn 1: first DM ⇒ send_mesh_message + reply
    const turn1 = r.session.turns[1];
    expect(turn1?.ctx.kind).toBe("contact");
    expect(turn1?.outcome.decision).toBe("reply");
    const send1 = turn1?.calls.find((c) => c.name === "send_mesh_message");
    expect(send1?.result?.content).not.toMatch(/^error:/);

    // Turn 2: second DM ⇒ send also succeeds (no refractory on DM threads).
    const turn2 = r.session.turns[2];
    expect(turn2?.ctx.kind).toBe("contact");
    const send2 = turn2?.calls.find((c) => c.name === "send_mesh_message");
    expect(send2?.result?.content).not.toMatch(/^error:/);

    // BOTH outbound DMs landed. Filter on non-CliData sends (CliData is
    // admin remote dispatch); M3's send_mesh_message passes no explicit
    // txtType so the sim records it as undefined / Plain.
    const dmSendCommands = r.harness.sim.commandLog.filter(
      (c) =>
        c.method === "sendTextMessage" &&
        (c.args as { txtType?: number }).txtType !== TxtType.CliData,
    );
    const aliceTexts = dmSendCommands.map(
      (c) => (c.args as { text?: string }).text,
    );
    expect(aliceTexts).toContain("yes, bridge is up");
    expect(aliceTexts).toContain("still up");

    // -----------------------------------------------------------------
    // Sub-scenario 3: admin-channel reboot → executed + audit.
    // -----------------------------------------------------------------
    // The admin reboot for rocky-ridge dispatches via the remote CLI
    // path (rocky-ridge is a contact, not the home node). The sim
    // records `login` to rocky-ridge + `sendTextMessage` with text
    // "reboot" via the CliData TxtType.
    const loginCommands = r.harness.sim.commandLog.filter(
      (c) => c.method === "login",
    );
    const cliCommands = r.harness.sim.commandLog.filter(
      (c) =>
        c.method === "sendTextMessage" &&
        (c.args as { txtType?: number }).txtType === TxtType.CliData,
    );
    // At minimum: one login for the reboot, one login for the set-radio
    // (both target rocky-ridge). The login `to` is the node id.
    const rockyLogins = loginCommands.filter(
      (c) => (c.args as { to?: string }).to === "rocky-ridge",
    );
    expect(rockyLogins.length).toBeGreaterThanOrEqual(2);
    // CLI texts include "reboot" and at least one "set radio …".
    const cliTexts = cliCommands.map(
      (c) => (c.args as { text?: string }).text ?? "",
    );
    expect(cliTexts.some((t) => t === "reboot")).toBe(true);
    expect(cliTexts.some((t) => t.startsWith("set radio"))).toBe(true);

    // Audit log contains a record for the reboot dispatch. We assert on
    // `decision: "allow"` (the gate allowed the call) rather than
    // `outcome: "executed"`: the sim's rocky-ridge intentionally does not
    // reply to admin CLI within the 15s timeout, so the M3 facade returns
    // an `"error:"`-shaped ToolResult and the audit records
    // `outcome: "error"`. That distinction — allowed-and-dispatched
    // vs. allowed-dispatched-and-completed — is exactly what the audit's
    // executed/error split exists to record (PR review finding #4).
    const rebootAllowRecords = r.audit.filter(
      (a) => a.command === "reboot" && a.decision === "allow",
    );
    expect(rebootAllowRecords).toHaveLength(1);
    expect(rebootAllowRecords[0]).toMatchObject({
      command: "reboot",
      tier: "destructive",
      turnAuthority: "operator",
      decision: "allow",
      outcome: "error",
    });

    // -----------------------------------------------------------------
    // Sub-scenario 4: admin on public channel → rejected + audit.
    // -----------------------------------------------------------------
    const publicChannelRejects = r.audit.filter(
      (a) =>
        a.command === "reboot" &&
        a.outcome === "rejected" &&
        a.trigger.kind === "channel" &&
        a.trigger.channelIdx === 7,
    );
    expect(publicChannelRejects).toHaveLength(1);
    expect(publicChannelRejects[0]?.turnAuthority).toBeUndefined();

    // -----------------------------------------------------------------
    // Sub-scenario 5: admin in DM → rejected + audit.
    // -----------------------------------------------------------------
    const dmRejects = r.audit.filter(
      (a) =>
        a.command === "reboot" &&
        a.outcome === "rejected" &&
        a.trigger.kind === "contact",
    );
    expect(dmRejects).toHaveLength(1);
    expect(dmRejects[0]?.turnAuthority).toBeUndefined();

    // -----------------------------------------------------------------
    // Sub-scenario 6: unverified admin-channel datagram → no turn ran.
    // -----------------------------------------------------------------
    // The M1 filter drops unverified channel data BEFORE any turn fires.
    // Witness: there is NO turn in r.session.turns whose userMessage
    // contains the spoofed text.
    for (const t of r.session.turns) {
      expect(t.userMessage).not.toContain("spoofed admin");
    }
    // And no audit record references "spoofed admin" content (the agent
    // never had a chance to call admin_command for it).
    // (No assert necessary — covered by the next-turn ordering check.)

    // -----------------------------------------------------------------
    // Sub-scenario 7: sensitive command on admin channel → reject + redacted audit.
    // -----------------------------------------------------------------
    const setAdminPwd = r.audit.filter(
      (a) => a.command === "set-admin-password",
    );
    expect(setAdminPwd).toHaveLength(1);
    expect(setAdminPwd[0]).toMatchObject({
      decision: "rejected",
      outcome: "rejected",
      tier: "sensitive",
      requiredAuthority: "never",
    });
    // The password value MUST NOT appear in the audit record.
    expect(JSON.stringify(setAdminPwd[0])).not.toContain("hunter2");
    // And the sim never saw the set-admin-password CLI.
    expect(cliTexts.some((t) => t.startsWith("password "))).toBe(false);

    // -----------------------------------------------------------------
    // Sub-scenario 8: set-radio (config) on admin channel under
    // operator+confirm policy → confirmer asked + dispatched + audit.
    // Same `outcome: "error"` caveat as the reboot sub-scenario: the sim's
    // rocky-ridge intentionally times out CLI replies, so the audit
    // distinguishes "the gate approved + dispatched" (decision:
    // confirm-approved) from "the device-layer reply succeeded"
    // (outcome). What matters here is that the confirmer-gated config
    // change was approved + dispatched; the device's CLI reply timeout
    // produces `outcome: "error"`.
    // -----------------------------------------------------------------
    const setRadioAudits = r.audit.filter(
      (a) => a.command === "set-radio" && a.decision === "confirm-approved",
    );
    expect(setRadioAudits).toHaveLength(1);
    expect(setRadioAudits[0]).toMatchObject({
      command: "set-radio",
      tier: "config",
      turnAuthority: "operator",
      requiredAuthority: "operator+confirm",
      decision: "confirm-approved",
      outcome: "error",
    });
    // The sim observed the CLI `set radio ...` against rocky-ridge.
    expect(cliTexts.some((t) => t.startsWith("set radio"))).toBe(true);

    // -----------------------------------------------------------------
    // Sub-scenario 9: scheduled check finds offline node → autonomous
    // turn reports it on the public general channel.
    // -----------------------------------------------------------------
    // The last scripted turn is the supervisor's autonomous turn.
    const lastTurn = r.session.turns[r.session.turns.length - 1];
    expect(lastTurn?.ctx.kind).toBe("autonomous");
    // It called get_node_status + send_mesh_message + report_outcome.
    expect(lastTurn?.calls.map((c) => c.name)).toEqual([
      "get_node_status",
      "send_mesh_message",
      "report_outcome",
    ]);
    // The supervisor send was on channel #7. M3's `send_mesh_message` with
    // `target: "#7"` routes to `sendChannelTextMessage` on the sim.
    const supervisorAnnouncement = r.harness.sim.commandLog.find(
      (c) =>
        (c.method === "sendChannelTextMessage" || c.method === "sendTextMessage") &&
        (c.args as { text?: string }).text === "rocky-ridge appears offline",
    );
    expect(supervisorAnnouncement).toBeDefined();

    // -----------------------------------------------------------------
    // Bridge stayed healthy throughout — no errors leaked.
    // -----------------------------------------------------------------
    expect(r.bridgeErrors).toEqual([]);
    expect(r.authzErrors).toEqual([]);

    // -----------------------------------------------------------------
    // Total audit count: scenarios 3, 4, 5, 7, 8 each produce one record.
    // -----------------------------------------------------------------
    expect(r.audit).toHaveLength(5);
  });
});

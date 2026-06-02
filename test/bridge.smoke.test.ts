/**
 * M4 live smoke — the bridge end-to-end against the **real** Claude Managed
 * Agents session (plan §7 "M4 — Acceptance tests, live smoke"; PRD §1, §6).
 *
 * One of only two tests in the project that touches the cloud (the other is
 * M2's `managed-smoke.test.ts`). Default-skipped when no API key is present
 * so it never runs in CI by accident and never consumes cloud budget.
 *
 * ### Gating
 *
 * Skipped unless `ANTHROPIC_API_KEY` is set. Optional env vars enable
 * reattachment to a previously-bootstrapped agent / environment / session
 * — if all three are set the test is fully idempotent across runs (PRD §10):
 *
 *   - `ANTHROPIC_API_KEY` — credential. **Required to run.**
 *   - `ELMER_AGENT_ID` — optional; reattach to existing agent.
 *   - `ELMER_ENVIRONMENT_ID` — optional; reattach to existing env.
 *   - `ELMER_SESSION_ID` — optional; reattach to existing session.
 *
 * ### What it asserts
 *
 * Drives a single contact message through the **bridge** (the M4 spine)
 * against a sim-backed device layer + the real `ManagedAgentSession`.
 * Asserts **only** that one turn ran cleanly and `report_outcome` was
 * captured with **any** valid decision (`reply` | `ignore` | `hold`) — the
 * system prompt explicitly says "silence is the default" so `ignore` is a
 * valid outcome. The smoke proves the *wiring* round-trips end-to-end,
 * not that the prompt makes the agent reply.
 */

import { afterEach, describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import {
  at,
  contact,
  defineWorld,
  node,
  scenario,
} from "@dpup/meshcore-sim";

import {
  ensureAgent,
  ensureEnvironment,
  ensureSession,
} from "../src/agent/bootstrap.js";
import { ManagedAgentSession } from "../src/agent/managed-session.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import { createTools } from "../src/agent/tools.js";
import { Bridge } from "../src/bridge.js";
import { EventLog } from "../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import type { TurnOutcome } from "../src/agent/session.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/**
 * The gate: don't run without a *real* API key. A real Anthropic key starts
 * with `sk-`; sandboxed/proxied environments often inject a non-key
 * placeholder under the same env var (e.g. `moat-proxy-injected`) — and the
 * live API rejects those at the wire, so we'd false-fail the suite. Gating on
 * the `sk-` prefix skips cleanly in those environments and runs only when an
 * operator has wired a real key.
 */
const hasApiKey = (process.env["ANTHROPIC_API_KEY"] ?? "").startsWith("sk-");

function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
  });
}

describe("Bridge — live smoke against ManagedAgentSession (gated on ANTHROPIC_API_KEY)", () => {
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

  it.skipIf(!hasApiKey)(
    "drives one contact message through the bridge → real session → report_outcome",
    async () => {
      harness = await makeSimServer({
        world: world(),
        scenario: scenario([
          at("1s", { kind: "message", from: "alice", text: "ping" }),
        ]),
      });
      const mcp = new MeshcoreMcpClient(harness.clientTransport);
      await mcp.connect();
      client = mcp;

      const eventLog = new EventLog(harness.clock);
      const recorder = Bridge.createRecorder();
      const recordedOutcomes: TurnOutcome[] = [];
      const { tools, executor } = createTools({
        mcp,
        eventLog,
        recordOutcome: (outcome) => {
          recordedOutcomes.push(outcome);
          recorder.recordOutcome(outcome);
        },
        homeNodeName: "test-home",
      });

      // Bootstrap idempotently against the real cloud — reattaches if the
      // operator passed the persisted ids, otherwise creates new resources
      // and logs the ids to stderr.
      const anthropic = new Anthropic({
        apiKey: process.env["ANTHROPIC_API_KEY"],
      });
      const agentId = await ensureAgent(anthropic, {
        model: "claude-sonnet-4-6",
        agentId: process.env["ELMER_AGENT_ID"],
        tools,
        // Smoke runs offline by default — memory disabled to keep the
        // agent toolset (bash/file tools) out of the live request shape
        // and to skip the workspace-scoped memory store mint.
        enableAgentToolset: false,
        system: buildSystemPrompt({
          messageMaxChars: 142,
          homeNodeName: "elmer-smoke",
          adminChannel: { name: "elmer-admin", index: 1 },
          memoryEnabled: false,
        }),
      });
      const environmentId = await ensureEnvironment(anthropic, {
        environmentId: process.env["ELMER_ENVIRONMENT_ID"],
      });
      const sessionId = await ensureSession(anthropic, {
        agentId,
        environmentId,
        sessionId: process.env["ELMER_SESSION_ID"],
      });

      const session = new ManagedAgentSession({
        client: anthropic,
        sessionId,
        agentId,
        environmentId,
        model: "claude-sonnet-4-6",
        tools,
      });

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
      await harness.advance("3s");
      await harness.flush();
      await bridge.flush();

      // One turn ran cleanly: the bridge captured an outcome with a valid
      // decision. The model's choice is the model's — silence (`ignore`) is
      // an entirely valid outcome per the system prompt.
      expect(recordedOutcomes.length).toBeGreaterThanOrEqual(1);
      const first = recordedOutcomes[0];
      expect(first?.decision).toMatch(/^(reply|ignore|hold)$/);
      expect(typeof first?.reason).toBe("string");

      // The bridge stayed healthy.
      expect(errors).toEqual([]);
    },
    120_000,
  );
});

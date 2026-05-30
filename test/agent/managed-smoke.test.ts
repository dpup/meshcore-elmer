/**
 * Live smoke test — a single round-trip against the **real** Claude Managed
 * Agents API (plan §1, §7 "M2 — Done when"; PRD §6).
 *
 * This is one of only two tests in the project that touches the cloud (the
 * other is M4's bridge smoke). It is the M0-analog of the
 * `MESHCORE_HOST`-gated subprocess test: **default-skipped** when no API key
 * is present, so it never runs in CI by accident and never consumes cloud
 * budget.
 *
 * ### Gating
 *
 * Skipped unless `ANTHROPIC_API_KEY` is set in the environment. Optional
 * env vars enable reattachment to a previously-bootstrapped agent /
 * environment / session — if all three are set the test is fully
 * idempotent across runs (PRD §10):
 *
 *   - `ANTHROPIC_API_KEY` — the credential. **Required to run.**
 *   - `ELMER_AGENT_ID` — optional; reattaches to an existing agent.
 *   - `ELMER_ENVIRONMENT_ID` — optional; reattaches to an existing env.
 *   - `ELMER_SESSION_ID` — optional; reattaches to an existing session.
 *
 * When any of the three ids is absent, the bootstrap helpers create the
 * missing resource and log its id to stderr — operators persist them back
 * to the launcher env for the next run.
 *
 * ### What it asserts
 *
 * One trivial `user.message` through {@link ManagedAgentSession.runTurn},
 * with a `report_outcome` registered as the *only* custom tool — the
 * minimum surface that lets a real session terminate the turn. Asserts:
 * the turn resolves (the session reaches idle) and the agent emitted a
 * `report_outcome` we can capture as a {@link TurnOutcome}. Decision /
 * reason content is not asserted — the model's choice is the model's;
 * what matters is the wire shape is correct.
 */

import { describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";

import {
  ensureAgent,
  ensureEnvironment,
  ensureSession,
} from "../../src/agent/bootstrap.js";
import { ManagedAgentSession } from "../../src/agent/managed-session.js";
import type {
  CustomToolDef,
  ToolExecutor,
  TurnContext,
} from "../../src/agent/session.js";

/**
 * The gate: don't run without a *real* API key. A real Anthropic key starts
 * with `sk-`; sandboxed/proxied environments often inject a non-key
 * placeholder under the same env var (e.g. `moat-proxy-injected`) — and the
 * live API rejects those at the wire, so we'd false-fail the suite. Gating on
 * the `sk-` prefix skips cleanly in those environments and runs only when an
 * operator has wired a real key.
 */
const hasApiKey = (process.env["ANTHROPIC_API_KEY"] ?? "").startsWith("sk-");

/** The single registered tool — `report_outcome` lets the session terminate. */
const reportOutcomeTool: CustomToolDef = {
  type: "custom",
  name: "report_outcome",
  description:
    "Emit the bridge's turn decision (reply/ignore/hold) with a one-line reason. Call this exactly once at the end of every turn.",
  input_schema: {
    type: "object",
    properties: {
      decision: { type: "string", enum: ["reply", "ignore", "hold"] },
      reason: { type: "string" },
    },
    required: ["decision", "reason"],
  },
};

describe("ManagedAgentSession — live smoke (gated on ANTHROPIC_API_KEY)", () => {
  it.skipIf(!hasApiKey)(
    "creates/reattaches and round-trips one trivial user.message",
    async () => {
      const client = new Anthropic({
        apiKey: process.env["ANTHROPIC_API_KEY"],
      });

      const agentId = await ensureAgent(client, {
        model: "claude-sonnet-4-6",
        agentId: process.env["ELMER_AGENT_ID"],
        tools: [reportOutcomeTool],
        system:
          "You are a smoke test. Reply with a one-line acknowledgement, then call report_outcome with decision=reply.",
      });
      const environmentId = await ensureEnvironment(client, {
        environmentId: process.env["ELMER_ENVIRONMENT_ID"],
      });
      const sessionId = await ensureSession(client, {
        agentId,
        environmentId,
        sessionId: process.env["ELMER_SESSION_ID"],
      });

      const session = new ManagedAgentSession({
        client,
        sessionId,
        agentId,
        environmentId,
        model: "claude-sonnet-4-6",
        tools: [reportOutcomeTool],
      });

      // The bridge executor: trivial ack content for the only registered tool.
      const executor: ToolExecutor = async () => ({ content: "ok" });

      const ctx: TurnContext = { kind: "autonomous" };
      const result = await session.runTurn(
        "smoke test: ack and report.",
        ctx,
        executor,
      );

      // The session reached idle and surfaced a TurnOutcome.
      expect(result.outcome).not.toBeNull();
      expect(result.outcome?.decision).toMatch(/reply|ignore|hold/);
      expect(typeof result.outcome?.reason).toBe("string");
    },
    60_000,
  );
});

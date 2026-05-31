/**
 * Acceptance test for {@link ManagedAgentSession} — wired against an
 * `Anthropic`-shaped **fake** SDK client (plan §7 "M2 — Done when"; PRD §6,
 * §9.3, §10).
 *
 * The fake exposes only the two surfaces the adapter actually touches:
 * `beta.sessions.events.send` and `beta.sessions.events.toolRunner`. It
 * captures every `send` call (so we can assert the exact `user.message`
 * payload the adapter emits — the §3 SDK wire shape) and yields a scripted
 * sequence of `agent.custom_tool_use` events through `toolRunner`, calling
 * each registered runner-tool's `run` to simulate the real dispatch.
 *
 * Assertions are end-to-end and observable:
 *   a) `send` is called once with the exact `{ events: [{ type:
 *      "user.message", content: [{ type: "text", text }] }] }` payload;
 *   b) every yielded `agent.custom_tool_use` is routed through the supplied
 *      `executor` with the right `(name, input, ctx)`;
 *   c) the `report_outcome` call's input is captured as the
 *      {@link TurnOutcome};
 *   d) `runTurn` resolves cleanly when the runner is done.
 *
 * **No network**: the adapter is not stubbed; only the SDK client is.
 */

import { describe, expect, it } from "vitest";

import {
  ManagedAgentSession,
  type DispatchedCallLike,
  type SessionEventsSendParams,
  type SessionToolRunnerOpts,
  type AnthropicLike,
} from "../../src/agent/managed-session.js";
import type {
  CustomToolDef,
  ToolExecutor,
  TurnContext,
} from "../../src/agent/session.js";

/** The canonical channel-trigger context the §8 admin gate keys on. */
const channelCtx: TurnContext = {
  kind: "channel",
  channelIdx: 2,
  decryptVerified: true,
};

/** One scripted dispatch the fake `toolRunner` will replay. */
interface ScriptedDispatch {
  /** The tool name the agent is calling. */
  name: string;
  /** The input the agent supplied to the tool. */
  input: Record<string, unknown>;
}

/**
 * Build an `AnthropicLike`-shaped fake client. Records every `send` call;
 * `toolRunner` yields one {@link DispatchedCallLike} per scripted dispatch
 * after invoking the matching registered tool's `run` — which is how the
 * real SDK runner gets the executor invoked + the result posted back.
 */
function fakeAnthropic(dispatches: ScriptedDispatch[]): {
  client: AnthropicLike;
  sends: Array<{ sessionId: string; params: SessionEventsSendParams }>;
  runnerCalls: Array<{ sessionId: string; opts: SessionToolRunnerOpts }>;
  /** The string content posted back to each scripted call's `run`. */
  postedResults: string[];
} {
  const sends: Array<{ sessionId: string; params: SessionEventsSendParams }> = [];
  const runnerCalls: Array<{
    sessionId: string;
    opts: SessionToolRunnerOpts;
  }> = [];
  const postedResults: string[] = [];

  const client: AnthropicLike = {
    beta: {
      sessions: {
        events: {
          send: async (sessionId, params) => {
            sends.push({ sessionId, params });
            return { events: [] };
          },
          toolRunner: (sessionId, opts) => {
            runnerCalls.push({ sessionId, opts });
            const registry = new Map(opts.tools.map((t) => [t.name, t]));
            async function* iter(): AsyncGenerator<DispatchedCallLike> {
              for (const d of dispatches) {
                const entry = registry.get(d.name);
                if (entry === undefined) {
                  throw new Error(
                    `fake runner: scripted dispatch for unregistered tool "${d.name}"`,
                  );
                }
                // The real runner invokes the tool, gets its return value,
                // and posts it back as `user.custom_tool_result`. Mirror
                // that here so the bridge executor is actually invoked.
                const parsed = entry.parse(d.input);
                const posted = await entry.run(parsed);
                postedResults.push(posted);
                yield {
                  name: d.name,
                  event: { name: d.name, input: d.input },
                };
              }
            }
            return iter();
          },
        },
      },
    },
  };
  return { client, sends, runnerCalls, postedResults };
}

describe("ManagedAgentSession — wired against a fake SDK client (M2)", () => {
  it("sends the right user.message payload, routes every agent.custom_tool_use through executor, captures report_outcome, and resolves cleanly", async () => {
    // Register one real custom tool — exercises the runner-entry wrapping
    // path the production adapter uses for the M3 registry. The
    // `report_outcome` shim is synthesized by the adapter (registry omits it).
    const tools: CustomToolDef[] = [
      {
        type: "custom",
        name: "get_node_status",
        description: "diagnostic snapshot of the home node",
        input_schema: { type: "object", properties: {} },
      },
    ];

    // The agent's scripted turn: read a node, then terminate with `reply`.
    const dispatches: ScriptedDispatch[] = [
      { name: "get_node_status", input: {} },
      {
        name: "report_outcome",
        input: { decision: "reply", reason: "alice asked for node status" },
      },
    ];
    const fake = fakeAnthropic(dispatches);

    // The bridge executor — records every (name, input, ctx) the adapter
    // routed and returns a programmed content per tool. `report_outcome`
    // executor is *trivial ack content* by design (PRD §7 — control tool,
    // never a device call); the adapter still captures the outcome from the
    // call's input.
    const observed: Array<{ name: string; input: unknown; ctx: TurnContext }> =
      [];
    const programmed: Record<string, string> = {
      get_node_status: "home node ok",
      // The synthesized shim handles report_outcome internally — the
      // executor here is never invoked for it (registry omits it).
    };
    const executor: ToolExecutor = async (name, input, ctx) => {
      observed.push({ name, input, ctx });
      const content = programmed[name];
      if (content === undefined) {
        throw new Error(`unprogrammed executor for: ${name}`);
      }
      return { content };
    };

    const session = new ManagedAgentSession({
      client: fake.client,
      sessionId: "sesn_abc",
      agentId: "agent_xyz",
      environmentId: "env_xyz",
      model: "claude-sonnet-4-6",
      tools,
    });

    const result = await session.runTurn(
      "alice on channel #ops: is home node ok?",
      channelCtx,
      executor,
    );

    // (a) `send` was called once with the exact user.message payload — the
    //     §3 SDK wire shape, asserted to the byte.
    expect(fake.sends).toHaveLength(1);
    expect(fake.sends[0]?.sessionId).toBe("sesn_abc");
    expect(fake.sends[0]?.params).toEqual({
      events: [
        {
          type: "user.message",
          content: [
            {
              type: "text",
              text: "alice on channel #ops: is home node ok?",
            },
          ],
        },
      ],
    });

    // (b) Every dispatched `agent.custom_tool_use` was routed through the
    //     executor with the right (name, input, ctx). `report_outcome` is
    //     handled by the synthesized shim — the executor never sees it.
    expect(observed).toEqual([
      { name: "get_node_status", input: {}, ctx: channelCtx },
    ]);

    // The runner was driven against `sessionId` with the registered tools —
    // including the synthesized `report_outcome` shim (so the session can
    // terminate the turn). `betaAgentToolset20260401` is intentionally
    // absent: custom tools only.
    expect(fake.runnerCalls).toHaveLength(1);
    expect(fake.runnerCalls[0]?.sessionId).toBe("sesn_abc");
    const registeredNames = fake.runnerCalls[0]?.opts.tools.map((t) => t.name);
    expect(registeredNames).toEqual(["get_node_status", "report_outcome"]);

    // The runner posted back the executor's content for the real tool, and
    // the shim's "ok" ack for report_outcome.
    expect(fake.postedResults).toEqual(["home node ok", "ok"]);

    // (c) The `report_outcome` call's input was captured as the TurnOutcome.
    expect(result.outcome).toEqual({
      decision: "reply",
      reason: "alice asked for node status",
    });

    // (d) `runTurn` resolved cleanly — the assertion above implicitly proves
    //     this. The `text` array is empty at M2 (no `agent.message` plumbing
    //     yet; the M5 prompt work adds it).
    expect(result.text).toEqual([]);
  });

  it("captures the report_outcome input even when the registry registers report_outcome explicitly", async () => {
    // M3+ may register report_outcome in the public tool registry (so the
    // agent sees the same input_schema it sees for every other tool). The
    // adapter must still surface the outcome from that path.
    const tools: CustomToolDef[] = [
      {
        type: "custom",
        name: "report_outcome",
        description: "control terminator",
        input_schema: {
          type: "object",
          properties: {
            decision: { type: "string", enum: ["reply", "ignore", "hold"] },
            reason: { type: "string" },
          },
          required: ["decision", "reason"],
        },
      },
    ];

    const dispatches: ScriptedDispatch[] = [
      {
        name: "report_outcome",
        input: { decision: "ignore", reason: "humans answered" },
      },
    ];
    const fake = fakeAnthropic(dispatches);

    const observed: Array<{ name: string; input: unknown }> = [];
    const executor: ToolExecutor = async (name, input) => {
      observed.push({ name, input });
      return { content: "ack" };
    };

    const session = new ManagedAgentSession({
      client: fake.client,
      sessionId: "sesn_2",
      agentId: "agent_2",
      environmentId: "env_2",
      model: "claude-sonnet-4-6",
      tools,
    });

    const result = await session.runTurn("burst on #public", channelCtx, executor);

    // The executor saw the report_outcome call (it's in the registry now).
    expect(observed).toEqual([
      {
        name: "report_outcome",
        input: { decision: "ignore", reason: "humans answered" },
      },
    ]);
    // And the outcome surfaced.
    expect(result.outcome).toEqual({
      decision: "ignore",
      reason: "humans answered",
    });
  });

  it("does NOT fabricate a 'decision: ignore' outcome when the executor rejects malformed report_outcome input (regression)", async () => {
    // Regression: if the agent calls `report_outcome` with malformed input
    // (e.g. `decision: "frob"`), the M3 facade's `handleReportOutcome`
    // returns an error-shaped ToolResult (no `.outcome`). The adapter must
    // NOT then synthesize a fake `decision: "ignore"` outcome by decoding
    // the same malformed input — the audit log would lie about what the
    // agent actually reported. The coalescer's downstream null-outcome
    // fallback covers the degenerate path; the adapter's job is to surface
    // the agent's REAL signal, not invent one.
    const tools: CustomToolDef[] = [
      {
        type: "custom",
        name: "report_outcome",
        description: "control terminator",
        input_schema: {
          type: "object",
          properties: {
            decision: { type: "string", enum: ["reply", "ignore", "hold"] },
            reason: { type: "string" },
          },
          required: ["decision", "reason"],
        },
      },
    ];

    // The agent calls report_outcome with an invalid `decision` value.
    const malformedInput = { decision: "frob", reason: "i dunno" };
    const dispatches: ScriptedDispatch[] = [
      { name: "report_outcome", input: malformedInput },
    ];
    const fake = fakeAnthropic(dispatches);

    // The executor mimics the M3 facade: an unparseable input is rejected
    // as an error-shaped result with no `.outcome` field.
    const executor: ToolExecutor = async (name, input) => {
      if (
        name === "report_outcome" &&
        (input as { decision?: string }).decision !== "reply" &&
        (input as { decision?: string }).decision !== "ignore" &&
        (input as { decision?: string }).decision !== "hold"
      ) {
        return {
          content: "error: report_outcome `decision` must be reply|ignore|hold",
        };
      }
      return { content: "ok" };
    };

    const session = new ManagedAgentSession({
      client: fake.client,
      sessionId: "sesn_err",
      agentId: "agent_err",
      environmentId: "env_err",
      model: "claude-sonnet-4-6",
      tools,
    });

    const result = await session.runTurn(
      "burst on #public",
      channelCtx,
      executor,
    );

    // The runner posted the error back to the agent so it can read + retry.
    expect(fake.postedResults).toEqual([
      "error: report_outcome `decision` must be reply|ignore|hold",
    ]);

    // CRITICAL: the bridge must NOT record a fabricated outcome. The agent
    // never made a valid decision; the captured outcome must be null so the
    // coalescer's downstream "missing outcome ⇒ ignore (with explicit
    // reason)" fallback applies — instead of the audit silently claiming
    // the agent picked `ignore` with a synthesized "unrecognized input"
    // reason it did not write.
    expect(result.outcome).toBeNull();
  });
});

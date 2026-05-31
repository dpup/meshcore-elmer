/**
 * The production {@link AgentSession} — drives a long-lived Claude Managed
 * Agents session via `@anthropic-ai/sdk@^0.100.1` (PRD §6, §9.3, §10; plan §3,
 * §7 "M2").
 *
 * ### The cloud call shape (verified against the SDK source)
 *
 * A turn maps directly onto two SDK calls (`node_modules/@anthropic-ai/sdk/
 * resources/beta/sessions/events.d.ts`):
 *
 * 1. **Deliver the window.** `client.beta.sessions.events.send(sessionId, {
 *    events: [{ type: "user.message", content: [{ type: "text", text }] }] })`
 *    posts the coalesced user-side text.
 * 2. **Run the turn.** `client.beta.sessions.events.toolRunner(sessionId,
 *    { tools })` returns an async-iterable that streams the agent's actions,
 *    dispatching every `agent.custom_tool_use` through the registered tools
 *    and posting the matching `user.custom_tool_result` back. The session
 *    sits `idle`-unbilled between calls (PRD §10) and the iterable resolves
 *    on `end_turn`.
 *
 * Only **custom** tools are registered — `betaAgentToolset20260401` is
 * intentionally omitted (PRD §6 "no bash/file/web"; plan §6 decision —
 * constrain the blast radius to exactly the defined tools).
 *
 * ### The seam this lives behind
 *
 * The bridge constructs this with an injected client; the `Anthropic` class
 * is **never** instantiated in module scope so tests pass an
 * `AnthropicLike`-shaped fake (just `beta.sessions.events.{send,toolRunner}`)
 * without standing up a network client. The constructor also takes the
 * bits of {@link ElmerConfig} the cloud call shapes need (`model`, `agentId`,
 * `environmentId`, `sessionId`) plus the {@link CustomToolDef CustomToolDef[]}
 * registry — at M2 the caller passes `[]`; M3 fills it.
 *
 * ### `report_outcome` capture (plan §6 decision #4)
 *
 * `report_outcome` is a *control* tool — bridge-internal, never a device
 * call. Whatever the M3+ caller does (whether or not it registers it in the
 * supplied registry), this adapter **always** ensures `report_outcome` is
 * present in the runner's tool registry by synthesizing a trivial-ack tool
 * for it when absent, so the session can complete. Either way it captures
 * the agent's `report_outcome` *input* as the {@link TurnOutcome} returned in
 * the {@link TurnResult}. The capture is structural (decoded from the
 * agent's input arguments), not dependent on what the executor returns.
 */

import type {
  AgentSession,
  CustomToolDef,
  ToolExecutor,
  ToolResult,
  TurnContext,
  TurnOutcome,
  TurnResult,
} from "./session.js";

/**
 * The narrow surface this adapter touches on the SDK client (PRD §6 — only
 * `beta.sessions.events.{send,toolRunner}` are used at runtime). Typed as a
 * structural shape so the real `Anthropic` is assignable to it **and** tests
 * can construct a small object that satisfies it without standing up a
 * network client. The runner's iteration shape (`DispatchedToolCall`) is
 * kept loose for the same reason — the adapter only reads `name` and `event`
 * off each yielded call.
 */
export interface AnthropicLike {
  beta: {
    sessions: {
      events: {
        send: (
          sessionId: string,
          params: SessionEventsSendParams,
        ) => Promise<unknown>;
        toolRunner: (
          sessionId: string,
          opts: SessionToolRunnerOpts,
        ) => AsyncIterable<DispatchedCallLike>;
      };
    };
  };
}

/**
 * The body shape of `beta.sessions.events.send` for the `user.message` we
 * post — verified against `BetaManagedAgentsUserMessageEventParams` in
 * `@anthropic-ai/sdk/resources/beta/sessions/events.d.ts`.
 */
export interface SessionEventsSendParams {
  events: Array<{
    type: "user.message";
    content: Array<{ type: "text"; text: string }>;
  }>;
}

/**
 * The runner-options shape this adapter passes to `toolRunner` — the same
 * `BetaRunnableTool[]` array the SDK's runner consumes (verified against
 * `lib/tools/SessionToolRunner.d.ts`). Each tool's `run` is dispatched by
 * the runner; this adapter wires every entry's `run` to invoke the bridge's
 * {@link ToolExecutor}, so the runner posts back exactly what the executor
 * returned as the `user.custom_tool_result` content.
 */
export interface SessionToolRunnerOpts {
  tools: RunnableToolEntry[];
  /**
   * Per `SessionToolRunner` docs: after `stop_reason === "end_turn"` the
   * runner waits `maxIdleMs` of further idle before the async-iterable
   * resolves. Default in the SDK is 60_000 — far longer than a bridge turn
   * needs. The bridge runs **one** `user.message` per `runTurn` and exits as
   * soon as the agent ends the turn, so we pass `0` to disable the wait
   * (see `runTurn` below).
   */
  maxIdleMs?: number;
}

/**
 * One entry in the runner registry — the runtime shape the SDK runner reads.
 * `parse` returns the input unchanged (we let the model's JSON shape through
 * to the executor as-is); `run` invokes the bridge executor.
 */
export interface RunnableToolEntry {
  name: string;
  description?: string;
  input_schema: { type: "object"; [k: string]: unknown };
  parse: (raw: unknown) => unknown;
  run: (input: unknown) => Promise<string>;
}

/** Loose shape of what `toolRunner` yields — just what this adapter reads. */
export interface DispatchedCallLike {
  name: string;
  event: { name: string; input?: unknown };
}

/** The control-tool name the bridge always captures (PRD §7, plan §6). */
const REPORT_OUTCOME = "report_outcome";

/**
 * The bridge's documented error-shape convention: a {@link ToolResult} whose
 * `content` begins with `"error:"` (see `src/agent/tools.ts` — `errorResult`,
 * and `src/admin/index.ts`). We use this to detect a parse-error /
 * policy-denied result so we do **not** fabricate a `report_outcome` from
 * input the executor itself rejected as malformed — see the call site for the
 * rationale (the audit log must not claim a decision the agent never made).
 */
function isErrorShapedResult(result: ToolResult): boolean {
  return typeof result.content === "string" && result.content.startsWith("error:");
}

/**
 * The constructor inputs — the subset of {@link ElmerConfig} the cloud
 * surface requires, the registered custom tools, and the injected client.
 * `agentId` / `environmentId` / `sessionId` come from bootstrap (see
 * `./bootstrap.ts`); `model` is the agent's pinned model (set at agent
 * create time, not per turn). At M2 callers pass `tools: []`; M3 fills it.
 */
export interface ManagedAgentSessionOptions {
  /** The injected SDK client (real `Anthropic` in prod, a fake in tests). */
  client: AnthropicLike;
  /** The bootstrapped session id (PRD §10 — one long-lived session). */
  sessionId: string;
  /** The bootstrapped agent id, retained for diagnostics / future updates. */
  agentId: string;
  /** The bootstrapped environment id, retained for diagnostics. */
  environmentId: string;
  /** The pinned model (PRD §6 — fixed per agent, not per turn). */
  model: string;
  /** The custom-tool registry (PRD §7 / §9.3). Empty at M2. */
  tools: CustomToolDef[];
}

/**
 * Decode the agent's input to `report_outcome` into a {@link TurnOutcome}.
 * Tolerates the model returning either the canonical shape or a near-miss
 * (e.g. extra keys); falls back to a synthesized "ignore" outcome with a
 * descriptive reason rather than crashing the turn. The reason field is
 * coerced to a string for safety.
 *
 * Used by the synthesized `report_outcome` shim (which has no executor to
 * defer to — the input *is* the outcome) and as a last-resort fallback only
 * when the input is structurally valid (see {@link tryDecodeOutcome}).
 */
function decodeOutcome(input: unknown): TurnOutcome {
  const obj = (input ?? {}) as Record<string, unknown>;
  const rawDecision = obj["decision"];
  const decision: TurnOutcome["decision"] =
    rawDecision === "reply" || rawDecision === "ignore" || rawDecision === "hold"
      ? rawDecision
      : "ignore";
  const reason =
    typeof obj["reason"] === "string"
      ? (obj["reason"] as string)
      : `report_outcome called with unrecognized input: ${JSON.stringify(input)}`;
  return { decision, reason };
}

/**
 * Strict version of {@link decodeOutcome} — returns `null` when the input is
 * not a structurally-valid `report_outcome` (missing/invalid `decision` or
 * `reason`). Used by the out-of-band capture loop so a malformed input that
 * the executor already rejected as `"error: ..."` is **not** synthesized into
 * a fabricated `decision: "ignore"` outcome (which would lie to the audit
 * log about what the agent reported).
 */
function tryDecodeOutcome(input: unknown): TurnOutcome | null {
  if (input === null || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const rawDecision = obj["decision"];
  if (
    rawDecision !== "reply" &&
    rawDecision !== "ignore" &&
    rawDecision !== "hold"
  ) {
    return null;
  }
  const rawReason = obj["reason"];
  if (typeof rawReason !== "string") return null;
  return { decision: rawDecision, reason: rawReason };
}

/** Default trivial-object schema used when synthesizing the `report_outcome` shim. */
const REPORT_OUTCOME_SHIM_SCHEMA: { type: "object"; [k: string]: unknown } = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["reply", "ignore", "hold"] },
    reason: { type: "string" },
  },
  required: ["decision", "reason"],
};

/**
 * The production {@link AgentSession} adapter. Holds the injected SDK client
 * and the registered custom tools; every {@link runTurn} call delivers the
 * user message, drives the runner to idle, and resolves with the captured
 * {@link TurnOutcome} and any free-form agent text.
 *
 * The class itself is stateless across turns aside from the immutable
 * registry — the session's *conversation* state lives in the cloud, keyed by
 * `sessionId` (PRD §10).
 */
export class ManagedAgentSession implements AgentSession {
  /** The injected SDK client (real `Anthropic` in prod, a fake in tests). */
  readonly client: AnthropicLike;
  /** The bootstrapped session id (PRD §10 — one long-lived session). */
  readonly sessionId: string;
  /** The bootstrapped agent id — retained for diagnostics / mid-session updates (PRD §10). */
  readonly agentId: string;
  /** The bootstrapped environment id — retained for diagnostics. */
  readonly environmentId: string;
  /** The pinned model (PRD §6 — fixed per agent, not per turn). */
  readonly model: string;
  /** The registered custom tools (PRD §7 / §9.3). Empty at M2; M3 fills it. */
  readonly tools: CustomToolDef[];

  constructor(opts: ManagedAgentSessionOptions) {
    this.client = opts.client;
    this.sessionId = opts.sessionId;
    this.agentId = opts.agentId;
    this.environmentId = opts.environmentId;
    this.model = opts.model;
    this.tools = opts.tools;
  }

  /**
   * Drive one turn end-to-end against the cloud. See the module-level docstring
   * for the SDK call shape this implements; this method does not stub or mock
   * the SDK — the fake test substitutes the client.
   */
  async runTurn(
    userMessage: string,
    ctx: TurnContext,
    executor: ToolExecutor,
  ): Promise<TurnResult> {
    // 1. Deliver the coalesced window.
    await this.client.beta.sessions.events.send(this.sessionId, {
      events: [
        {
          type: "user.message",
          content: [{ type: "text", text: userMessage }],
        },
      ],
    });

    // 2. Build the runner registry. Every registered CustomToolDef is wrapped
    //    into a runner entry whose `run` invokes the bridge executor; the
    //    runner posts the returned content back as `user.custom_tool_result`.
    //    The closure captures the per-turn ctx + executor + outcome ref.
    const captured: { outcome: TurnOutcome | null } = { outcome: null };
    const text: string[] = [];

    const runnerTools: RunnableToolEntry[] = this.tools.map((def) =>
      buildRunnerEntry(def, ctx, executor, captured),
    );

    // 3. Ensure `report_outcome` is always callable so the session can end
    //    the turn. If the caller registered it, the entry above already
    //    captures the outcome (via the shared `captured` ref). If not, we
    //    synthesize a trivial shim that captures the input as the outcome
    //    and returns an "ok" ack — the agent's required terminator (PRD §7).
    if (!this.tools.some((t) => t.name === REPORT_OUTCOME)) {
      runnerTools.push({
        name: REPORT_OUTCOME,
        description:
          "Control terminator — emit the bridge's turn decision (reply/ignore/hold) with a one-line reason.",
        input_schema: REPORT_OUTCOME_SHIM_SCHEMA,
        parse: (raw) => raw,
        run: async (input) => {
          captured.outcome = decodeOutcome(input);
          return "ok";
        },
      });
    }

    // 4. Drive the runner. Capturing report_outcome out-of-band from the
    //    yielded calls is the belt-and-braces: even if the registered
    //    executor swallowed the outcome, this still surfaces it.
    // After `end_turn`, the SDK runner waits `maxIdleMs` of further idle
    // before its async-iterable resolves — so the test/turn finishes cleanly
    // rather than burning the SDK's 60s default. The bridge's runTurn is
    // one-shot (one user.message per call); 500 ms is a generous buffer that
    // absorbs any straggler event without adding noticeable latency. Note:
    // `maxIdleMs <= 0` *disables* the idle-exit (runner waits forever) — see
    // `_SessionToolRunner_armIdleTimer` in the SDK source.
    const runner = this.client.beta.sessions.events.toolRunner(this.sessionId, {
      tools: runnerTools,
      maxIdleMs: 500,
    });
    for await (const call of runner) {
      if (
        captured.outcome === null &&
        call.event &&
        call.event.name === REPORT_OUTCOME &&
        "input" in call.event
      ) {
        // Only capture an outcome from the runner's yielded event when the
        // input is structurally valid. A malformed input that the executor
        // already rejected as `"error: ..."` must NOT be synthesized into a
        // fabricated `decision: "ignore"` outcome here either — the audit
        // log would lie about what the agent reported. The coalescer's
        // null-outcome fallback ("no outcome ⇒ ignore" with a clear "missing
        // outcome" reason) covers the degenerate path.
        captured.outcome = tryDecodeOutcome(call.event.input);
      }
    }

    return { outcome: captured.outcome, text };
  }
}

/**
 * Build one runner registry entry from a {@link CustomToolDef}, wiring its
 * `run` to invoke the bridge executor with the per-turn context. For the
 * `report_outcome` control tool, additionally capture the decoded outcome
 * into the shared ref so the turn surfaces it whether or not the runner
 * yields a `DispatchedToolCall` we can read it from.
 */
function buildRunnerEntry(
  def: CustomToolDef,
  ctx: TurnContext,
  executor: ToolExecutor,
  captured: { outcome: TurnOutcome | null },
): RunnableToolEntry {
  const schema = def.input_schema as { type: "object"; [k: string]: unknown };
  return {
    name: def.name,
    description: def.description,
    input_schema: schema,
    parse: (raw) => raw,
    run: async (input: unknown): Promise<string> => {
      const result: ToolResult = await executor(def.name, input, ctx);
      if (def.name === REPORT_OUTCOME) {
        // Only fall back to decoding the raw input when the executor did NOT
        // reject it as malformed. The M3 facade's `handleReportOutcome`
        // returns an error-shaped ToolResult (no `.outcome`) for unparseable
        // input — if we then synthesized an outcome from that same input, we
        // would fabricate a `decision: "ignore"` (with a "unrecognized input"
        // reason) the agent never reported, and the audit log would lie. By
        // leaving `captured.outcome` null on an error-shaped result, the
        // coalescer's downstream fallback ("no outcome ⇒ ignore") still
        // applies — but the audit reflects that the agent never made a
        // valid decision rather than fabricating one.
        if (result.outcome !== undefined) {
          captured.outcome = result.outcome;
        } else if (!isErrorShapedResult(result)) {
          captured.outcome = decodeOutcome(input);
        }
      }
      return result.content;
    },
  };
}

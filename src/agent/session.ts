/**
 * The `AgentSession` seam — meshcore-elmer's quarantine of the cloud reasoning
 * core (PRD §6, §9.3, §10; plan §3, §7 "M2").
 *
 * meshcore-elmer is the **bridge** between two contracts it does not own: the
 * mesh below (`@dpup/meshcore-mcp`) and Claude Managed Agents above. The whole
 * point of {@link AgentSession} is to make the upper contract injectable so
 * every milestone from M3 onward can be built and tested **offline** against a
 * scripted fake — only M2's gated live smoke and M9's deploy ever touch the
 * cloud (plan §1, §4).
 *
 * Per the PRD, a turn is *one coalesced window or one scheduled check*: the
 * bridge calls {@link AgentSession.runTurn} with the user-side message (text
 * already coalesced and provenance-annotated by M5; the trivial pass-through of
 * M4 for now), threads the {@link TurnContext} (the §8 admin gate keys on
 * `kind` / `channelIdx` / `decryptVerified`), and supplies an
 * {@link ToolExecutor} that applies policy + the turn context for every
 * `agent.custom_tool_use`. The agent terminates the turn with `report_outcome`,
 * which is a **control tool** — never a device call — whose input the bridge
 * captures as the {@link TurnOutcome} (plan §6 decision #4).
 *
 * Device-side types (`TrafficEvent`, `Clock`, …) stay imported from
 * `@dpup/meshcore-mcp` (PRD §9.2 — "do not redeclare device shapes"). This
 * module owns only the **agent-side** seam.
 */

/**
 * A custom tool as declared in the agent configuration (PRD §9.3, §7 — the
 * agent-facing facade). The `name` is what the agent addresses it by; the
 * `input_schema` is a JSON Schema describing the input shape — at the wire
 * level this is the same shape `client.beta.agents.create` accepts as a
 * `BetaManagedAgentsCustomToolParams` and that the
 * `client.beta.sessions.events.toolRunner` matches against an
 * `agent.custom_tool_use` event's `name` (verified against
 * `@anthropic-ai/sdk@0.100.1`).
 *
 * `Record<string, unknown>` (rather than the SDK's `BetaTool.InputSchema`)
 * matches the PRD pin verbatim and keeps this module independent of the cloud
 * SDK's internal type plumbing; the {@link ManagedAgentSession} adapter
 * structurally satisfies the SDK's narrower shape at the call site.
 */
export interface CustomToolDef {
  type: "custom";
  /** Unique name the agent addresses the tool by — letters, digits, `_`, `-`. */
  name: string;
  /** 1–1024 character agent-facing description (what / when to use it). */
  description: string;
  /** JSON Schema for the tool input — the agent fills these fields. */
  input_schema: Record<string, unknown>;
}

/**
 * The context threaded into every tool call for a single turn (PRD §9.3, §8.4).
 *
 * The §8 admin gate keys on these three:
 *
 * - **operator authority** requires `kind === "channel" && channelIdx ===
 *   adminChannelIdx && decryptVerified`. A DM is `kind: "contact"` — *never*
 *   operator. A scheduled check is `kind: "autonomous"` and has no triggering
 *   message.
 *
 * The bridge constructs this from the triggering window's provenance (the
 * §5.2 event tags) and hands the same instance to every executor call within
 * one turn. The turn context is the bridge's, not the agent's — the agent
 * cannot synthesize one.
 */
export interface TurnContext {
  /** The kind of trigger: a channel post, a DM, or a scheduled check. */
  kind: "channel" | "contact" | "autonomous";
  /** The numeric channel slot, present when `kind === "channel"`. */
  channelIdx?: number;
  /** The contact's public key, present when `kind === "contact"`. */
  contactKey?: string;
  /** Whether the triggering frame was decrypt-verified — required for operator authority. */
  decryptVerified?: boolean;
  /**
   * Set by the coalescer when this turn is a **passive-buffer flush** (the
   * channel was prefilter-eligible, no immediate trigger fired, the time or
   * count ceiling on the passive buffer hit). The turn carries ambient
   * channel context for the agent's awareness — no operator addressed the
   * bot directly. The system prompt's "Ambient channel context" section
   * tells the agent to default to silence on these turns and respond only
   * if something was legitimately missed.
   *
   * Distinct from `autonomous` turns: autonomous turns have no triggering
   * messages and run on a supervisor cadence; ambient turns carry buffered
   * mesh messages but no implicit ask. The §8 admin gate is unaffected
   * (ambient channel turns carry no operator authority either way, same as
   * any non-admin-channel post).
   */
  ambient?: boolean;
}

/**
 * The agent's per-turn decision, emitted via the `report_outcome` control tool
 * exactly once per turn (PRD §5.3, §7 — `report_outcome` "never touches
 * `meshcore-mcp`"). The bridge captures the input passed by the agent as this
 * shape.
 */
export interface TurnOutcome {
  /** `reply` ⇒ a transmission was emitted; `ignore` ⇒ silence; `hold` ⇒ re-arm the window. */
  decision: "reply" | "ignore" | "hold";
  /** A one-line justification — surfaced into the audit log (§8.7). */
  reason: string;
}

/**
 * What a tool's executor returns: the textual content to feed back to the
 * agent (the `user.custom_tool_result` body, per the §3 SDK shape), and, for
 * the `report_outcome` *control* tool, the decoded outcome (so the executor
 * may both ack and surface its decision).
 *
 * Most device-tool executors set `content` only; `outcome` is optional — and
 * even for `report_outcome` the bridge can capture the outcome out-of-band
 * from the tool input (PRD §7).
 */
export interface ToolResult {
  /** Plain text the agent sees as the tool's output (e.g. a survey summary). */
  content: string;
  /** Set only by the `report_outcome` control tool. */
  outcome?: TurnOutcome;
}

/**
 * The bridge-side dispatch function the {@link AgentSession} calls for every
 * `agent.custom_tool_use` in a turn. Threads the {@link TurnContext} so each
 * executor can apply policy (the §8 admin gate, the §4.3 confirmation flow, …)
 * before delegating to `meshcore-mcp` — read tools to `get_*`, send tools to
 * `send_message` / `admin` (M3+). At M2 the registry is empty so this is the
 * stable shape only; M3 fills it.
 *
 * Implementations must return a {@link ToolResult} — never throw across the
 * boundary. Failures are encoded as content the agent can read.
 */
export type ToolExecutor = (
  name: string,
  input: unknown,
  ctx: TurnContext,
) => Promise<ToolResult>;

/**
 * The result of running one turn (PRD §9.3): the agent's `report_outcome`
 * decision (or `null` if the turn ended without one — a degenerate path the
 * bridge logs but recovers from) and any free-form text content the agent
 * produced for surfacing to operators. The `text` array is per-turn; ordering
 * is the order the agent emitted them.
 */
export interface TurnResult {
  /** The `report_outcome` payload, or `null` if the turn ended without one. */
  outcome: TurnOutcome | null;
  /** Free-form agent messages from the turn, in emission order. */
  text: string[];
}

/**
 * The reasoning-core seam (PRD §9.3). Deliver `userMessage` (a coalesced
 * window or a scheduled prompt) into the long-lived session, drive the turn
 * to idle, dispatch each tool call through `executor` (which applies policy +
 * the turn context), and resolve with the {@link TurnResult} when the agent
 * has emitted its `report_outcome` and the session has gone idle.
 *
 * Two implementations:
 *
 * - {@link ManagedAgentSession} — production, drives Claude Managed Agents
 *   via `@anthropic-ai/sdk` (`beta.sessions.events.send` +
 *   `beta.sessions.events.toolRunner`).
 * - `FakeAgentSession` (in `test/helpers/fake-session.ts`) — a scripted fake
 *   for offline tests.
 */
export interface AgentSession {
  runTurn(
    userMessage: string,
    ctx: TurnContext,
    executor: ToolExecutor,
  ): Promise<TurnResult>;
}

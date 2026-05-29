/**
 * The deterministic, scripted {@link AgentSession} the M3–M8 offline tests
 * drive their turns through (PRD §9.3; plan §1, §4, §7 "M2").
 *
 * A real Managed Agents session is non-deterministic by construction — the
 * model decides which tools to call and in what order. The whole offline test
 * strategy hangs on quarantining that behind {@link AgentSession} and replaying
 * a **scripted** sequence of tool calls + a `report_outcome` against the
 * **real bridge code under test** (the filter, eventlog, coalescer, executors,
 * authz, audit log, …). This file is that replay.
 *
 * ### What a script is
 *
 * A {@link ScriptedTurn} is just a list of `tools` (each `{ name, input }` —
 * the same shape a `agent.custom_tool_use` event would carry) followed by an
 * `outcome` (the {@link TurnOutcome} the agent would emit via the
 * `report_outcome` control tool). The fake `runTurn`:
 *
 * 1. records the `userMessage` it was given,
 * 2. invokes the supplied `executor(name, input, ctx)` for each scripted
 *    `tools[i]` in order — awaiting each before moving on, mirroring the
 *    serial nature of the real runner — and stashes the call (name/input/ctx)
 *    and the executor's {@link ToolResult},
 * 3. returns a {@link TurnResult} with the scripted `outcome` and any text
 *    blocks the executors surfaced.
 *
 * Tests assert on the recorded {@link FakeAgentSessionCall}s (what the
 * executor was called with), the returned `outcome`, and the bridge's
 * observable downstream effects (the transmission, the audit record, the
 * silence).
 *
 * ### Why a queue, not a callback
 *
 * The bridge constructs one {@link AgentSession} once and reuses it across
 * every turn (PRD §10 — one long-lived session). Tests that exercise
 * multiple turns enqueue multiple scripts with {@link FakeAgentSession.script}
 * (or pass them all at construction); the fake consumes one per `runTurn`.
 * An unscripted turn fails loudly — a missing script is a test bug, not a
 * silent pass.
 */

import type {
  AgentSession,
  ToolExecutor,
  TurnContext,
  TurnOutcome,
  TurnResult,
} from "../../src/agent/session.js";

/** One scripted tool call: the name the executor should be invoked with, plus its input. */
export interface ScriptedToolCall {
  /** The tool name (e.g. `"get_node_status"` or `"send_mesh_message"`). */
  name: string;
  /** The input the executor should receive — replays the agent's `agent.custom_tool_use.input`. */
  input: unknown;
}

/** A single scripted turn — replayed in order by one `runTurn` call. */
export interface ScriptedTurn {
  /** The serial sequence of tool calls the fake replays through the executor. */
  tools: ScriptedToolCall[];
  /** The {@link TurnOutcome} the fake returns at the end of the turn. */
  outcome: TurnOutcome;
}

/**
 * The trace of one executor invocation the fake recorded. Tests assert on
 * the (name, input, ctx) tuple — the same data the real bridge would pass.
 */
export interface FakeAgentSessionCall {
  /** The tool name passed to the executor. */
  name: string;
  /** The input passed to the executor — the same `input` from the script. */
  input: unknown;
  /** The per-turn context the bridge passed in. */
  ctx: TurnContext;
  /** The result the executor returned (or threw — see `error`). */
  result?: { content: string; outcome?: TurnOutcome };
  /** Any error the executor threw — kept for diagnostic assertions. */
  error?: unknown;
}

/** Each replayed turn the fake observed, in `runTurn` call order. */
export interface FakeAgentSessionTurn {
  /** The user message the bridge delivered to `runTurn`. */
  userMessage: string;
  /** The per-turn context the bridge supplied. */
  ctx: TurnContext;
  /** The executor calls the fake made replaying the script for this turn. */
  calls: FakeAgentSessionCall[];
  /** The {@link TurnOutcome} the fake returned. */
  outcome: TurnOutcome;
}

/**
 * Convenience builder — the canonical script shape the brief pins
 * (`scriptTurn({ tools: [{ name, input }], outcome })`). It's a near-identity
 * function whose presence (a) advertises the shape in callsites and (b) lets
 * future scripted-extras (e.g. an awaited delay between calls) be added
 * without changing every test.
 */
export function scriptTurn(turn: ScriptedTurn): ScriptedTurn {
  return turn;
}

/**
 * The scripted fake. Construct with zero or more turns; enqueue more with
 * {@link script}. Each {@link runTurn} consumes the next script in FIFO
 * order; calling `runTurn` with no script left throws — explicit by design.
 */
export class FakeAgentSession implements AgentSession {
  private readonly queue: ScriptedTurn[] = [];
  /** Every executor call the fake made, across every turn — read by assertions. */
  readonly calls: FakeAgentSessionCall[] = [];
  /** Every replayed turn, in `runTurn` call order — read by assertions. */
  readonly turns: FakeAgentSessionTurn[] = [];

  constructor(initial: ScriptedTurn[] = []) {
    this.queue.push(...initial);
  }

  /**
   * Enqueue one more scripted turn. Returns `this` so multiple turns can be
   * scripted in one fluent chain at construction time.
   */
  script(turn: ScriptedTurn): this {
    this.queue.push(turn);
    return this;
  }

  /** True if every queued script has been consumed. */
  get drained(): boolean {
    return this.queue.length === 0;
  }

  /**
   * Replay the next queued script for one bridge-driven turn. Invokes
   * `executor(name, input, ctx)` for each scripted tool call in order — each
   * one awaited before the next, mirroring the serial dispatch of the real
   * SDK runner. Records every call (with its result) on {@link calls} and
   * groups them by-turn on {@link turns} for assertion.
   */
  async runTurn(
    userMessage: string,
    ctx: TurnContext,
    executor: ToolExecutor,
  ): Promise<TurnResult> {
    const next = this.queue.shift();
    if (next === undefined) {
      throw new Error(
        "FakeAgentSession.runTurn called with no scripted turns remaining — " +
          "enqueue one with .script({ tools, outcome }) before driving the bridge.",
      );
    }

    const text: string[] = [];
    const turnCalls: FakeAgentSessionCall[] = [];

    for (const tool of next.tools) {
      const record: FakeAgentSessionCall = {
        name: tool.name,
        input: tool.input,
        ctx,
      };
      try {
        const result = await executor(tool.name, tool.input, ctx);
        record.result = { content: result.content, outcome: result.outcome };
        text.push(result.content);
      } catch (err) {
        record.error = err;
        // Re-record before re-throwing so failed-executor assertions still see
        // the call. The bridge's policy layer is what decides whether to
        // tolerate executor errors; the fake stays neutral.
        turnCalls.push(record);
        this.calls.push(record);
        throw err;
      }
      turnCalls.push(record);
      this.calls.push(record);
    }

    this.turns.push({
      userMessage,
      ctx,
      calls: turnCalls,
      outcome: next.outcome,
    });

    return { outcome: next.outcome, text };
  }
}

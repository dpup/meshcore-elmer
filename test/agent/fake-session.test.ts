/**
 * Acceptance test for {@link FakeAgentSession} — the scripted fake every
 * M3–M8 offline test will drive its turns through (plan §7 "M2 — Done when").
 *
 * The contract under test is the **deterministic replay**: given a script of
 * tool calls + a `report_outcome`, `runTurn` must invoke the supplied
 * `ToolExecutor` with exactly the scripted `(name, input, ctx)` tuples in
 * order, and resolve to a {@link TurnResult} whose `outcome` matches the
 * script. This is the foundation the bridge tests assert downstream effects
 * on — if the replay isn't faithful, every test that uses it is unreliable.
 *
 * Assertions are on observable outputs:
 *   - what the executor saw (per-call name, input, ctx);
 *   - the returned `TurnResult.outcome` (= the scripted outcome);
 *   - the order of executor calls (exact serial sequence).
 * Internals of the fake (the queue, the calls log) are read only to verify
 * the observable contract, not to assert on the fake's own behaviour.
 */

import { describe, expect, it } from "vitest";

import type {
  ToolExecutor,
  ToolResult,
  TurnContext,
} from "../../src/agent/session.js";
import {
  FakeAgentSession,
  scriptTurn,
} from "../helpers/fake-session.js";

/** A canonical channel-trigger context — the §8 admin gate keys on these. */
const channelCtx: TurnContext = {
  kind: "channel",
  channelIdx: 2,
  decryptVerified: true,
};

describe("FakeAgentSession — scripted deterministic replay (M2)", () => {
  it("invokes the executor with the scripted (name, input, ctx) tuples in order and returns the scripted outcome", async () => {
    // A scripted turn that walks the bridge through two real M3 tools and a
    // `reply` outcome — the exact shape every downstream M3+ test will use.
    const script = scriptTurn({
      tools: [
        { name: "get_node_status", input: {} },
        {
          name: "send_mesh_message",
          input: { target: "alice", text: "node ok" },
        },
      ],
      outcome: { decision: "reply", reason: "responded to direct query" },
    });
    const fake = new FakeAgentSession([script]);

    // A stub executor that returns one programmed ToolResult per tool name —
    // exercises that the fake awaits each result and threads it through.
    const programmed: Record<string, ToolResult> = {
      get_node_status: { content: "home node ok" },
      send_mesh_message: { content: "queued for transmit" },
    };
    const observed: { name: string; input: unknown; ctx: TurnContext }[] = [];
    const executor: ToolExecutor = async (name, input, ctx) => {
      observed.push({ name, input, ctx });
      const result = programmed[name];
      if (result === undefined) {
        throw new Error(`unscripted tool call: ${name}`);
      }
      return result;
    };

    const result = await fake.runTurn("alice asked: is home node ok?", channelCtx, executor);

    // The executor saw exactly the scripted (name, input, ctx) tuples in
    // order — no extra calls, no reorderings, no missed calls.
    expect(observed).toEqual([
      { name: "get_node_status", input: {}, ctx: channelCtx },
      {
        name: "send_mesh_message",
        input: { target: "alice", text: "node ok" },
        ctx: channelCtx,
      },
    ]);

    // The returned TurnResult.outcome matches the scripted outcome exactly.
    expect(result.outcome).toEqual({
      decision: "reply",
      reason: "responded to direct query",
    });
    // And the executor's content was threaded through to `text` in call order.
    expect(result.text).toEqual(["home node ok", "queued for transmit"]);

    // The fake's internal log mirrors what the executor saw — same shape on
    // both surfaces, available for richer downstream assertions.
    expect(fake.calls.map((c) => c.name)).toEqual([
      "get_node_status",
      "send_mesh_message",
    ]);
    expect(fake.turns).toHaveLength(1);
    expect(fake.turns[0]?.userMessage).toBe("alice asked: is home node ok?");
    expect(fake.drained).toBe(true);
  });

  it("awaits each executor result before invoking the next (serial dispatch)", async () => {
    // The real SDK runner dispatches serially: one `agent.custom_tool_use` at
    // a time, posting the result back before the next call. The fake must
    // mirror that — otherwise downstream tests that rely on interleavings
    // become flaky in ways the production code wouldn't be.
    const fake = new FakeAgentSession([
      scriptTurn({
        tools: [
          { name: "first", input: { i: 1 } },
          { name: "second", input: { i: 2 } },
        ],
        outcome: { decision: "ignore", reason: "no need to reply" },
      }),
    ]);

    const order: string[] = [];
    let firstResolve: (v: ToolResult) => void = () => {
      throw new Error("not yet");
    };
    const firstPromise = new Promise<ToolResult>((res) => {
      firstResolve = res;
    });

    const executor: ToolExecutor = async (name) => {
      order.push(`start:${name}`);
      if (name === "first") {
        const result = await firstPromise;
        order.push(`end:${name}`);
        return result;
      }
      order.push(`end:${name}`);
      return { content: `${name}-done` };
    };

    const turnPromise = fake.runTurn("hi", channelCtx, executor);

    // Settle the microtask queue so `start:first` is recorded before the
    // resolver is invoked.
    await Promise.resolve();
    expect(order).toEqual(["start:first"]);

    firstResolve({ content: "first-done" });
    const result = await turnPromise;

    // Strict serial order: second never starts before first ends.
    expect(order).toEqual([
      "start:first",
      "end:first",
      "start:second",
      "end:second",
    ]);
    expect(result.outcome).toEqual({
      decision: "ignore",
      reason: "no need to reply",
    });
  });

  it("throws loudly when runTurn is called with no scripts remaining", async () => {
    const fake = new FakeAgentSession();
    await expect(
      fake.runTurn("hello", channelCtx, async () => ({ content: "" })),
    ).rejects.toThrow(/no scripted turns remaining/);
  });
});

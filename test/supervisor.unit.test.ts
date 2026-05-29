/**
 * Per-supervisor unit tests — narrowly scoped, no bridge, no MCP, no sim
 * server. Construct a {@link Supervisor} against a {@link SimClock} and a
 * minimal fake {@link Coalescer}, then drive `start()` / virtual time / `stop()`
 * and assert the recorded dispatch calls.
 *
 * The headline integration scenarios live in `supervisor.test.ts`; this file
 * pins the three smallest invariants from the M6 brief:
 *
 * 1. The timer re-arms after each tick — one tick triggers the next.
 * 2. A dispatch throw is routed through `onError` and the cadence still
 *    re-arms (the next tick fires).
 * 3. {@link SupervisorInputs.userMessageFactory} is invoked **per tick**
 *    (not just once at construction or once at `start`).
 *
 * Plus a few small contracts: idempotent start/stop, intervalMs validation,
 * post-stop a stale fire dispatches nothing.
 */

import { describe, expect, it } from "vitest";
import { SimClock } from "@dpup/meshcore-sim";

import {
  DEFAULT_USER_MESSAGE,
  SUPERVISOR_INTERVAL_DEFAULT_MS,
  createSupervisor,
} from "../src/supervisor.js";
import type { Coalescer } from "../src/meshcore/coalescer.js";

/**
 * Minimal {@link Coalescer}-shaped fake that only records the autonomous
 * dispatches; every other surface throws so a stray call from the
 * supervisor surfaces as a test failure rather than passing silently.
 */
interface FakeCoalescer extends Coalescer {
  /** The user messages handed to {@link Coalescer.runAutonomousTurn}, in dispatch order. */
  dispatched: string[];
  /** Set to throw the given error on the next `runAutonomousTurn` call. */
  setNextThrow: (err: Error | undefined) => void;
}

function makeFakeCoalescer(): FakeCoalescer {
  const dispatched: string[] = [];
  let nextThrow: Error | undefined;
  const surface: FakeCoalescer = {
    dispatched,
    setNextThrow: (err) => {
      nextThrow = err;
    },
    push: () => {
      throw new Error("supervisor unit test: push() should not be called");
    },
    flush: async () => {
      // No-op — used by the test to await the chain after a dispatch.
    },
    canTransmit: () => true,
    currentTurnIsPriority: () => false,
    threadKeyOfContext: () => undefined,
    noteTransmit: () => {},
    runAutonomousTurn: async (userMessage: string) => {
      if (nextThrow !== undefined) {
        const err = nextThrow;
        nextThrow = undefined;
        throw err;
      }
      dispatched.push(userMessage);
    },
  };
  return surface;
}

/**
 * Advance a {@link SimClock} by `ms` and yield to the microtask queue in
 * fine slices so the supervisor's awaited continuations (the async
 * `runAutonomousTurn` call, the re-arm in the callback) settle before the
 * next slice. Mirrors the strategy from `test/coalescer.test.ts`.
 */
async function advance(clock: SimClock, ms: number): Promise<void> {
  const step = 250;
  let elapsed = 0;
  while (elapsed < ms) {
    const slice = Math.min(step, ms - elapsed);
    clock.advance(slice);
    elapsed += slice;
    for (let i = 0; i < 32; i++) await Promise.resolve();
  }
  for (let i = 0; i < 32; i++) await Promise.resolve();
}

describe("Supervisor — unit", () => {
  it("re-arms after each tick: advancing past N×intervalMs fires N ticks", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000, // 30s, much smaller than the 15-min default
    });

    supervisor.start();
    // No advance ⇒ no tick. The timer is armed but not fired.
    expect(fake.dispatched).toEqual([]);

    // Advance past one cadence: exactly one tick fires.
    await advance(clock, 30_000 + 100);
    expect(fake.dispatched).toHaveLength(1);

    // Advance past another cadence: the timer re-armed ⇒ a second tick.
    await advance(clock, 30_000 + 100);
    expect(fake.dispatched).toHaveLength(2);

    // And a third, just to make sure the re-arm isn't a one-shot effect.
    await advance(clock, 30_000 + 100);
    expect(fake.dispatched).toHaveLength(3);

    supervisor.stop();
  });

  it("onError receives a dispatch throw and the cadence still re-arms", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const errors: unknown[] = [];
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
      onError: (err) => errors.push(err),
    });

    // Configure the first dispatch to throw — the cadence must still re-arm
    // so the second dispatch lands normally.
    const boom = new Error("simulated dispatch failure");
    fake.setNextThrow(boom);

    supervisor.start();
    await advance(clock, 30_000 + 100);

    // The throw was routed through onError; no userMessage was recorded
    // (the fake threw before push).
    expect(errors).toEqual([boom]);
    expect(fake.dispatched).toEqual([]);

    // The cadence re-armed: the next tick fires and dispatches normally.
    await advance(clock, 30_000 + 100);
    expect(errors).toEqual([boom]);
    expect(fake.dispatched).toHaveLength(1);

    supervisor.stop();
  });

  it("userMessageFactory is invoked once per tick (not at start, not just once)", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    let invocations = 0;
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
      userMessageFactory: () => {
        invocations += 1;
        return `tick-${invocations}`;
      },
    });

    // Calling `start()` does not invoke the factory — it only arms the timer.
    supervisor.start();
    expect(invocations).toBe(0);

    await advance(clock, 30_000 + 100);
    expect(invocations).toBe(1);
    expect(fake.dispatched).toEqual(["tick-1"]);

    await advance(clock, 30_000 + 100);
    expect(invocations).toBe(2);
    expect(fake.dispatched).toEqual(["tick-1", "tick-2"]);

    await advance(clock, 30_000 + 100);
    expect(invocations).toBe(3);
    expect(fake.dispatched).toEqual(["tick-1", "tick-2", "tick-3"]);

    supervisor.stop();
  });

  it("uses DEFAULT_USER_MESSAGE when no factory is supplied", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
    });
    supervisor.start();
    await advance(clock, 30_000 + 100);
    expect(fake.dispatched).toEqual([DEFAULT_USER_MESSAGE]);
    supervisor.stop();
  });

  it("defaults intervalMs to SUPERVISOR_INTERVAL_DEFAULT_MS (15 minutes)", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const supervisor = createSupervisor({ coalescer: fake, clock });
    supervisor.start();
    // Advance to just before the default cadence ⇒ no tick yet.
    await advance(clock, SUPERVISOR_INTERVAL_DEFAULT_MS - 1_000);
    expect(fake.dispatched).toHaveLength(0);
    // Cross the cadence ⇒ exactly one tick.
    await advance(clock, 2_000);
    expect(fake.dispatched).toHaveLength(1);
    supervisor.stop();
  });

  it("start() is idempotent (a second call does not duplicate the timer)", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
    });
    supervisor.start();
    supervisor.start();
    supervisor.start();
    await advance(clock, 30_000 + 100);
    // Exactly one tick — not three.
    expect(fake.dispatched).toHaveLength(1);
    supervisor.stop();
  });

  it("stop() is idempotent and silences the cadence", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
    });
    supervisor.start();
    supervisor.stop();
    supervisor.stop();
    supervisor.stop();
    // Advance several cadences after stop ⇒ no ticks ever fire.
    await advance(clock, 30_000 * 5 + 1_000);
    expect(fake.dispatched).toEqual([]);
  });

  it("a stop() between schedule and fire prevents the autonomous turn", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
    });
    supervisor.start();
    // Advance partway through the cadence — no tick yet.
    await advance(clock, 15_000);
    expect(fake.dispatched).toEqual([]);
    // Stop before the cadence elapses. Then advance past where the cadence
    // would have fired — no tick should land.
    supervisor.stop();
    await advance(clock, 30_000 + 5_000);
    expect(fake.dispatched).toEqual([]);
  });

  it("rejects a zero or negative intervalMs with a RangeError", () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    expect(() =>
      createSupervisor({ coalescer: fake, clock, intervalMs: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      createSupervisor({ coalescer: fake, clock, intervalMs: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      createSupervisor({
        coalescer: fake,
        clock,
        intervalMs: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(RangeError);
  });

  it("a factory throw is routed through onError and the cadence re-arms", async () => {
    const clock = new SimClock();
    const fake = makeFakeCoalescer();
    const errors: unknown[] = [];
    let invocations = 0;
    const supervisor = createSupervisor({
      coalescer: fake,
      clock,
      intervalMs: 30_000,
      userMessageFactory: () => {
        invocations += 1;
        if (invocations === 1) throw new Error("factory boom");
        return "ok";
      },
      onError: (err) => errors.push(err),
    });
    supervisor.start();
    await advance(clock, 30_000 + 100);
    expect(errors.map((e) => (e as Error).message)).toEqual(["factory boom"]);
    expect(fake.dispatched).toEqual([]);
    // Cadence survives a factory throw — the next tick lands normally.
    await advance(clock, 30_000 + 100);
    expect(fake.dispatched).toEqual(["ok"]);
    supervisor.stop();
  });
});

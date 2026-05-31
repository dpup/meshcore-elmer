/**
 * The M6 supervisor — a periodic driver that fires autonomous turns into the
 * coalescer so the agent can review node health + recent activity without a
 * triggering mesh event (PRD §4.2; plan §7 "M6").
 *
 * meshcore-elmer's outbound axis is **scheduled administration** (PRD §4.2):
 * a timer fires periodically and hands the agent a user message such as the
 * one quoted in {@link DEFAULT_USER_MESSAGE}. The agent pulls status via the
 * M3 read tools (`get_node_status`, `get_recent_activity`) and decides
 * whether to transmit. The PRD's headline property — *silence is the default*
 * — applies here too: a healthy mesh ⇒ `ignore` ⇒ no transmit.
 *
 * ### How it serializes with coalesced turns (the load-bearing invariant)
 *
 * PRD §10 pins one long-lived Managed Agents session and at most one
 * `runTurn` in flight against it — concurrent turns would race the same SDK
 * stream. The M5 coalescer already enforces this with a single internal
 * `chain: Promise<void>` that every coalesced window's `runTurn` chains onto.
 * The supervisor's autonomous turn must serialize against coalescer-driven
 * turns through **that same chain** — not a second one — or a tick could
 * fire mid-window and break the invariant.
 *
 * The serialization seam is therefore {@link Coalescer.runAutonomousTurn}
 * (defined alongside the coalescer in `meshcore/coalescer.ts`). It chains
 * onto the coalescer's existing turn chain with no thread state, no buffer
 * mutation, no refractory arming — the wrappedExecutor still applies, so a
 * `send_mesh_message` from an autonomous turn passes through the same
 * executor seam as a coalesced turn. (Refractory is per-thread; an
 * autonomous turn has no thread key, so the refractory gate is a no-op for
 * it — `canTransmit(undefined)` returns `true` in the coalescer.)
 *
 * ### Cadence + re-arming
 *
 * The supervisor uses a **one-shot** `Clock.setTimeout` and re-arms in the
 * timer callback after dispatching the autonomous turn onto the chain. That
 * is deliberate: it (a) keeps the cadence on the injected clock so
 * `SimClock.advance(...)` drives it deterministically in virtual time, (b)
 * avoids a busy `setInterval` analog that would tick even while a turn was
 * in flight, and (c) keeps the contract simple — exactly one tick fires per
 * `intervalMs` of virtual time, regardless of how long a turn takes to
 * resolve.
 *
 * ### What it deliberately does **not** do (M6 scope)
 *
 * - **No gating / confirmation flow** (PRD §4.3). The agent's
 *   `send_mesh_message` from an autonomous turn flows through the same
 *   executor as a coalesced turn; M7 layers gating onto that executor.
 * - **No admin authz / per-node policy / audit log** (PRD §8). M8.
 * - **No second turn chain**. The supervisor never calls
 *   `session.runTurn` directly; it goes through the coalescer so the
 *   §10 one-session-one-turn invariant is preserved.
 */

import type { Clock, TimerHandle } from "@dpup/meshcore-mcp";

import type { Coalescer } from "./meshcore/coalescer.js";

/**
 * Default cadence for scheduled check-ins (PRD §4.2 — "every 15 minutes").
 *
 * Exported so {@link createSupervisor} consumers, the entrypoint, and tests
 * can reuse the exact same constant rather than re-deriving 15 × 60 × 1000.
 */
export const SUPERVISOR_INTERVAL_DEFAULT_MS = 15 * 60 * 1000;

/**
 * Default user message the supervisor delivers each tick — drawn from PRD
 * §4.2's example: *"Periodic check: review node health and recent activity
 * since the last check; report anomalies; take corrective action only via
 * approved tools."*
 *
 * Exported so a deployment that wants to tune the wording can wrap it
 * (`(): string => DEFAULT_USER_MESSAGE + " — focus on rocky-ridge"`) without
 * losing the prompt-cache stability of the core sentence.
 */
export const DEFAULT_USER_MESSAGE =
  "Periodic check: review node health and recent activity since the last " +
  "check; report anomalies; take corrective action only via approved tools.";

/**
 * Narrow stale-watch sweep clause appended to the autonomous user message
 * when memory is enabled. Deliberately scoped to ONLY active watch
 * episodes older than 14 days — broad consolidation is left to the
 * agent's per-turn discipline because it benefits from richer context
 * than a periodic sweep has access to.
 *
 * Concatenated as a separate sentence so the core sentence stays
 * prompt-cache-stable across builds with/without memory.
 */
export const STALE_WATCH_SWEEP_CLAUSE =
  " Also: glance at any episodes tagged `watch` with `status: active` " +
  "older than 14 days — for each, decide whether to close it as " +
  "superseded (and edit the file in place to flip status) or DM the " +
  "originating operator briefly to ask if it's still wanted.";

/**
 * Build the autonomous user message. When `memoryEnabled` is true the
 * stale-watch sweep clause is appended; otherwise the base periodic-check
 * sentence is returned verbatim. Exported as a builder so a deployment
 * that wraps the supervisor can compose without losing prompt-cache
 * stability of either side.
 */
export function buildAutonomousUserMessage(opts: {
  memoryEnabled: boolean;
}): string {
  return opts.memoryEnabled
    ? DEFAULT_USER_MESSAGE + STALE_WATCH_SWEEP_CLAUSE
    : DEFAULT_USER_MESSAGE;
}

/**
 * Default {@link SupervisorInputs.userMessageFactory} — returns
 * {@link DEFAULT_USER_MESSAGE} verbatim per tick. Pulled to a top-level
 * function so it is stable-by-reference (a no-op `() => CONST`).
 */
function defaultUserMessageFactory(): string {
  return DEFAULT_USER_MESSAGE;
}

/**
 * Inputs to {@link createSupervisor}. Each is **injected** so the supervisor
 * is testable in virtual time with a {@link SimClock} and a fake coalescer:
 *
 * - `coalescer` — the M5 coalescer; the supervisor dispatches autonomous
 *   turns through {@link Coalescer.runAutonomousTurn} so they serialize
 *   against coalesced turns on the same internal chain (PRD §10).
 * - `clock` — the injected `Clock`; every `setTimeout` runs through it so
 *   tests can `SimClock.advance(...)` past the cadence.
 * - `intervalMs` — the cadence in injected-clock milliseconds. Defaults to
 *   {@link SUPERVISOR_INTERVAL_DEFAULT_MS}. Must be a positive finite
 *   number; the entrypoint and `config.ts` validate the env-var.
 * - `userMessageFactory` — invoked **once per tick** to render the user
 *   message. Defaults to {@link DEFAULT_USER_MESSAGE}.
 * - `onError` — diagnostic hook for a dispatch throw. A throw must **not**
 *   kill the cadence — the next tick still fires. Mirrors the bridge's
 *   error-isolation discipline (PRD §3).
 */
export interface SupervisorInputs {
  /** The M5 coalescer the autonomous turn dispatches through. */
  coalescer: Coalescer;
  /** The injected clock the cadence runs on. */
  clock: Clock;
  /** Cadence in injected-clock ms. Default: {@link SUPERVISOR_INTERVAL_DEFAULT_MS}. */
  intervalMs?: number;
  /**
   * Render the user message for the next autonomous turn. Invoked at tick
   * time so a deployment can include up-to-date context (e.g. the current
   * time, or a flag a control channel set since boot). Defaults to a closure
   * returning {@link DEFAULT_USER_MESSAGE}.
   */
  userMessageFactory?: () => string;
  /**
   * Diagnostic hook for a dispatch throw. The supervisor catches every
   * error from {@link Coalescer.runAutonomousTurn} and routes it here; the
   * cadence re-arms regardless.
   */
  onError?: (err: unknown) => void;
}

/**
 * The supervisor's public shape: `start()` arms the cadence; `stop()`
 * cancels any pending timer. Both are idempotent. Construct with
 * {@link createSupervisor}.
 *
 * Tests don't poke at internals — assert on observable results: how many
 * autonomous turns the {@link FakeAgentSession} replayed, what the executor
 * saw, what landed on the sim mesh.
 */
export interface Supervisor {
  /**
   * Arm the recurring timer on the injected clock. Idempotent: a second
   * call while the supervisor is running is a no-op (no duplicate timer).
   * A call after {@link stop} re-arms a fresh cadence.
   */
  start(): void;
  /**
   * Cancel any pending timer. Idempotent. After {@link stop} returns, the
   * cadence is silent until {@link start} is called again. An in-flight
   * autonomous turn already dispatched onto the coalescer chain is **not**
   * cancelled — it runs to completion on the chain as designed; only the
   * *next* tick is suppressed.
   */
  stop(): void;
}

/**
 * Build a {@link Supervisor}. The returned object is inert until
 * {@link Supervisor.start} is called.
 *
 * Validates `intervalMs` (must be a positive finite number) — `0` or
 * negative cadences would busy-fire the chain and undermine the §10
 * one-turn-at-a-time invariant. The error message names the offending
 * input so a mis-wired entrypoint gets a usable diagnostic.
 */
export function createSupervisor(inputs: SupervisorInputs): Supervisor {
  const intervalMs = inputs.intervalMs ?? SUPERVISOR_INTERVAL_DEFAULT_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(
      `Supervisor intervalMs must be a positive finite number; got ${String(intervalMs)}.`,
    );
  }
  const userMessageFactory =
    inputs.userMessageFactory ?? defaultUserMessageFactory;

  /** The pending one-shot timer handle, or undefined when stopped. */
  let pending: TimerHandle | undefined;
  /** Whether {@link start} has been called and {@link stop} has not. */
  let running = false;

  /**
   * Arm the next one-shot tick. Called from {@link start} and from the
   * timer callback after dispatching the previous tick's autonomous turn.
   * Re-arming in the callback (rather than using `setInterval`) keeps the
   * cadence on the injected clock and ensures `SimClock.advance(...)` drives
   * exactly one tick per `intervalMs` of virtual time.
   */
  const arm = (): void => {
    pending = inputs.clock.setTimeout(() => {
      pending = undefined;
      // Snapshot `running` at fire time: if `stop()` ran between scheduling
      // and firing on a clock that fires through a queue (production
      // `SystemClock` may interleave native timers with our microtasks),
      // a stale fire must not dispatch a turn after stop.
      if (!running) return;

      let userMessage: string;
      try {
        userMessage = userMessageFactory();
      } catch (err) {
        if (inputs.onError !== undefined) inputs.onError(err);
        // A factory throw is a tick failure but not a cadence failure —
        // re-arm so the next tick still fires.
        if (running) arm();
        return;
      }

      // Dispatch the autonomous turn onto the coalescer's internal chain.
      // The coalescer is responsible for serializing this against any
      // coalesced window's turn (PRD §10). A throw from the dispatch is
      // routed through onError; the cadence re-arms regardless.
      try {
        const dispatched = inputs.coalescer.runAutonomousTurn(userMessage);
        dispatched.catch((err: unknown) => {
          if (inputs.onError !== undefined) inputs.onError(err);
        });
      } catch (err) {
        if (inputs.onError !== undefined) inputs.onError(err);
      }

      // Re-arm for the next tick. Cadence survives a dispatch throw.
      if (running) arm();
    }, intervalMs);
  };

  return {
    start(): void {
      if (running) return;
      running = true;
      arm();
    },
    stop(): void {
      if (!running) return;
      running = false;
      if (pending !== undefined) {
        inputs.clock.clearTimeout(pending);
        pending = undefined;
      }
    },
  };
}

/**
 * The M5 conversation-policy coalescer — the real {@link WindowSink} that
 * replaces M4's trivial 1:1 sink (PRD §5; plan §7 "M5").
 *
 * meshcore-elmer's defining property is *not replying*. The PRD's §5.1
 * separates two decisions over-eager bots collapse into one — **when to think**
 * (bridge, cheap rules + timers) and **whether to speak** (agent, semantic
 * judgment). This module is the first half. It buffers inbound events per
 * thread, lets bursts settle, fires one turn per coalesced window, enforces a
 * post-reply refractory cooldown, and bypasses the window for a configured
 * priority lane (PRD §5.5).
 *
 * Everything time-domain runs on the **injected `Clock`** — `SystemClock` in
 * production, `SimClock` in tests — so the whole policy is testable in virtual
 * time by `SimClock.advance(...)` (plan §4). The coalescer never calls
 * `Date.now()` or the global `setTimeout`/`setInterval` — eslint enforces this
 * across `src/`.
 *
 * ### What this ships (PRD §5.2 / §5.3 / §5.4 / §5.5 / §5.6)
 *
 * - **Per-thread state.** Keyed by `channel:<channelIdx>` for channel events
 *   and `contact:<sender>` for DMs (sender may be a hex prefix per PRD §9.2 —
 *   that is fine as a thread key; the agent sees the same sender in the
 *   userMessage). Each thread carries a buffer, a debounce timer handle, a
 *   max-wait deadline + handle, and a refractory deadline.
 * - **Trailing debounce.** Each new event resets the thread's debounce timer
 *   to `WINDOW_CHANNEL` / `WINDOW_DIRECTED`.
 * - **`MAX_WAIT` cap.** From the **first** buffered event in a window, the
 *   window fires no later than `MAX_WAIT` regardless of further activity. The
 *   cap is preserved across `hold` re-arms so an unbounded hold can never
 *   starve.
 * - **Out-of-order tolerance.** Buffered events are sorted by `at` when the
 *   window assembles the userMessage; the agent's prompt already warns it may
 *   see events out of arrival order.
 * - **Window fires into a turn.** `formatUserMessage` is reused from the
 *   bridge (PRD §5.2 provenance tags). The turn's `TurnContext` is derived
 *   from the **latest** buffered event (the one closing the window) — keeping
 *   the §8 admin gate's channel/contact identity tied to the trigger.
 * - **Turn serialization.** A single global chain serializes
 *   {@link AgentSession.runTurn} calls — concurrent turns against one
 *   long-lived session would race (PRD §10), so each window's turn waits for
 *   the previous turn to resolve. `flush()` awaits that chain plus drains
 *   every open window.
 * - **`hold` re-arms.** The original buffer + max-wait deadline survive; a
 *   fresh debounce restarts but max-wait is **not** reset (no infinite
 *   extension via re-firing max-wait).
 * - **`ignore`.** Clear the buffer, no transmit, no refractory.
 * - **`reply`.** Clear the buffer; if a `send_mesh_message` was actually
 *   executed during the turn (the coalescer observes the executor seam), arm
 *   the bucket on that thread (`noteTransmit` deducts one token).
 * - **Refractory enforcement.** The coalescer exposes
 *   {@link Coalescer.canTransmit}; the bridge wraps the executor so a
 *   `send_mesh_message` for a thread in refractory returns an error-shaped
 *   `ToolResult` and never reaches the device. The coalescer keeps driving
 *   turns during refractory — the agent might `ignore` or `hold` — but the
 *   *transmit* is blocked at the executor seam.
 * - **Priority lane.** A configured keyword set; case-insensitive substring
 *   match on `event.text`. A priority hit fires the window after
 *   `PRIORITY_WINDOW` (default 3s), bypassing `WINDOW_*`, and (per PRD §5.5
 *   "the exception is fast") **also bypasses refractory** at the executor
 *   seam — emergency traffic transmits even mid-cooldown.
 *
 * ### Scope (M5)
 *
 * This module owns the conversation policy at the bridge layer only. Out of
 * scope and deferred to later milestones: the autonomous scheduled-check
 * driver (M6 `supervisor.ts`), the gated/confirmation flow (M7 `confirm.ts`),
 * and the §8 admin authority / per-node policy / audit log (M8 `admin/*`).
 */

import type { Clock, TimerHandle, TrafficEvent } from "@dpup/meshcore-mcp";

import type {
  AgentSession,
  ToolExecutor,
  ToolResult,
  TurnContext,
  TurnOutcome,
} from "../agent/session.js";
import { TOOL_NAMES } from "../agent/tools.js";
import type { WindowSink } from "../bridge.js";

// ---------------------------------------------------------------------------
// Tunables (PRD §5.6 — "Tunable parameters"). Defaults are exported as
// constants so tests and the entrypoint can reuse them without re-deriving.
// ---------------------------------------------------------------------------

/** Trailing debounce window for ambient channel traffic (PRD §5.6). */
export const WINDOW_CHANNEL_DEFAULT_MS = 30_000;
/** Trailing debounce window for directed messages and DMs (PRD §5.6). */
export const WINDOW_DIRECTED_DEFAULT_MS = 12_000;
/** Hard cap from first buffered event in a window (PRD §5.6). */
export const MAX_WAIT_DEFAULT_MS = 90_000;
/**
 * Per-channel burst budget — how many transmits the bot can make in quick
 * succession on a public channel before the leaky-bucket throttle engages
 * (PRD §5.6 reframed: refractory was a single-shot cooldown, but a token
 * bucket models real airtime sharing more honestly — a back-and-forth burst
 * is the natural conversation shape; sustained 1-per-second spam is not).
 */
export const CHANNEL_BURST_TOKENS_DEFAULT = 3;
/**
 * How often one token refills, in injected-clock ms. With the default
 * 60_000 (1 minute), a fully-drained channel bucket recovers one transmit
 * per minute and refills to capacity in `BURST_TOKENS × REFILL_INTERVAL`
 * (3 × 60 s = 3 minutes). Steady-state airtime is capped at one transmit
 * per minute per channel even when the bot wants to keep talking.
 */
export const CHANNEL_REFILL_INTERVAL_DEFAULT_MS = 60_000;
/** Window for priority-lane events (PRD §5.5, §5.6). */
export const PRIORITY_WINDOW_DEFAULT_MS = 3_000;

/**
 * Default sticky-open duration after a real turn runs on a thread. While
 * a thread is in its open window, {@link CoalescerInputs.prefilter} is
 * skipped — follow-up messages flow straight to the agent so it can
 * see the conversation's continuation.
 */
export const PREFILTER_OPEN_WINDOW_DEFAULT_MS = 5 * 60_000;

/**
 * Default time ceiling on a per-thread passive buffer. When the prefilter
 * routes a window to passive accumulation (typical: public-channel chatter
 * that doesn't mention the bot), events sit in the passive buffer until
 * the ceiling elapses from the first buffered event — at which point the
 * coalescer fires one ambient turn with the whole batch so the agent
 * keeps memory of recent activity current. 15 min keeps a hard ceiling
 * of ~4 ambient turns/hour per channel for cost budgeting.
 */
export const PASSIVE_BUFFER_CEILING_DEFAULT_MS = 15 * 60_000;

/**
 * Default count cap on a per-thread passive buffer. The coalescer fires
 * the ambient batch whichever of {@link PASSIVE_BUFFER_CEILING_DEFAULT_MS}
 * or this count cap hits first — so a burst of activity on a public
 * channel does not produce one huge prompt by waiting the full ceiling
 * to dump 200 events. 30 events × ~150 chars/event ≈ a 5 KB userMessage,
 * comfortable inside the prompt budget.
 */
export const PASSIVE_BUFFER_MAX_COUNT_DEFAULT = 30;

/** Coalescer tunables. All durations in injected-clock milliseconds. */
export interface CoalescerTunables {
  /** Trailing debounce for channel events. Default: 30 s. */
  windowChannelMs?: number;
  /** Trailing debounce for contact (DM) events. Default: 12 s. */
  windowDirectedMs?: number;
  /** Hard cap from the first buffered event in a window. Default: 90 s. */
  maxWaitMs?: number;
  /**
   * Per-channel burst budget — how many transmits in quick succession before
   * the leaky-bucket throttle engages. Default: {@link CHANNEL_BURST_TOKENS_DEFAULT}.
   */
  channelBurstTokens?: number;
  /**
   * How often one channel token refills, in injected-clock ms. Default:
   * {@link CHANNEL_REFILL_INTERVAL_DEFAULT_MS}.
   */
  channelRefillIntervalMs?: number;
  /** Window for priority-lane events. Default: 3 s. */
  priorityWindowMs?: number;
  /**
   * Priority keyword list (PRD §5.5). Case-insensitive substring match
   * against `event.text`. Empty by default — a deployment configures this
   * via `ELMER_PRIORITY_KEYWORDS` (PRD §15 question 7; entrypoint).
   */
  priorityKeywords?: readonly string[];
  /**
   * How long the prefilter is bypassed on a thread after a real turn
   * runs. Defaults to {@link PREFILTER_OPEN_WINDOW_DEFAULT_MS} (5 min).
   * Ignored when no {@link CoalescerInputs.prefilter} is wired.
   */
  prefilterOpenWindowMs?: number;
  /**
   * Time ceiling on a per-thread passive buffer; defaults to
   * {@link PASSIVE_BUFFER_CEILING_DEFAULT_MS} (15 min). Measured from
   * the **first** event that entered the passive buffer; the buffer
   * fires no later than `passiveOpenedAt + passiveBufferCeilingMs`.
   * Ignored when the prefilter never returns `passive`.
   */
  passiveBufferCeilingMs?: number;
  /**
   * Count cap on the per-thread passive buffer; defaults to
   * {@link PASSIVE_BUFFER_MAX_COUNT_DEFAULT} (30 events). The passive
   * buffer flushes whichever ceiling — time or count — hits first, so
   * a burst on a chatty channel doesn't produce one enormous prompt.
   */
  passiveBufferMaxCount?: number;
}

// ---------------------------------------------------------------------------
// Prefilter return type
// ---------------------------------------------------------------------------

/**
 * What a {@link CoalescerInputs.prefilter} may return for one coalesced
 * window. Three tagged shapes (see the JSDoc on
 * {@link CoalescerInputs.prefilter} for the per-case semantics):
 *
 * - `undefined` — pass through; the agent runs as normal.
 * - {@link TurnOutcome} — synthesize this outcome and skip the agent.
 * - `{ kind: "passive"; reason }` — accumulate into the per-thread passive
 *   buffer; the agent runs later (one ambient turn per ceiling/cap hit).
 *
 * The three shapes are structurally distinguishable: `undefined`, an
 * object with `decision` (TurnOutcome), or an object with
 * `kind: "passive"`. No discriminator clash.
 */
export type PrefilterDecision =
  | TurnOutcome
  | { kind: "passive"; reason: string }
  | undefined;

// ---------------------------------------------------------------------------
// Construction inputs
// ---------------------------------------------------------------------------

/**
 * Inputs to {@link createCoalescer} — the bridge dependencies the coalescer
 * needs to dispatch a turn and the formatter callbacks that render the
 * userMessage / turn context. Shape mirrors `TrivialWindowSinkInputs` so the
 * bridge can swap one for the other behind the {@link WindowSink} seam.
 */
export interface CoalescerInputs {
  /** The {@link AgentSession} every coalesced window runs against. */
  session: AgentSession;
  /** The {@link ToolExecutor} the session dispatches custom tools through. */
  executor: ToolExecutor;
  /**
   * Build the per-turn {@link TurnContext} from the window's **latest**
   * event (the one whose channel/sender opened — and closes — the turn).
   */
  buildContext: (event: TrafficEvent) => TurnContext;
  /**
   * Render the userMessage text for an assembled window. The coalescer
   * passes every buffered event for the thread, sorted by `at`. The bridge
   * owns the format (PRD §5.2 provenance tags); the coalescer is generic.
   *
   * `ctx` carries the §8 admin authority shape for the triggering event,
   * plus — when the coalescer fires an ambient batch — `ctx.ambient === true`
   * so the formatter can emit the "no one addressed you directly" header
   * and switch to relative timestamps. `nowMs` is the injected clock's
   * reading at fire time; the formatter uses it to compute "N min ago"
   * for ambient batches. Non-ambient turns may ignore both args (single-
   * event windows stay byte-identical to the M4 trivial-sink output).
   */
  formatUserMessage: (
    events: readonly TrafficEvent[],
    ctx: TurnContext,
    nowMs: number,
  ) => string;
  /** The injected clock — every timer and refractory deadline runs on it. */
  clock: Clock;
  /** Diagnostic hook for a session/SDK throw or an executor failure. */
  onError?: (err: unknown) => void;
  /**
   * Optional observability hook fired once per coalesced window fire —
   * **before** `runTurn` is enqueued. Carries the thread key, the number
   * of events in the window, and whether the window was opened on the
   * priority lane. The entrypoint uses it to log one line per turn for
   * field debugging; tests leave it undefined.
   */
  onTurnFired?: (info: {
    threadKey: string;
    eventCount: number;
    isPriority: boolean;
  }) => void;
  /**
   * Optional observability hook fired after the executor returns for every
   * tool call the agent issued — **including** sends short-circuited by
   * refractory at the coalescer's own wrap (so an operator can see
   * "send_mesh_message blocked by refractory" lines even though the inner
   * facade was never reached). Tests leave it undefined.
   */
  onToolResult?: (info: {
    name: string;
    input: unknown;
    result: ToolResult;
    /** `true` when the coalescer's refractory wrap short-circuited the call. */
    refractoryBlocked: boolean;
  }) => void;
  /**
   * Optional cheap pre-filter run BEFORE `runTurn` on each fire. When
   * provided, the coalescer calls it with the assembled window. Three
   * return shapes:
   *
   * - `undefined` ⇒ pass through to the agent (run a normal turn).
   * - {@link TurnOutcome} ⇒ skip the agent, treat as if the agent
   *   reported this outcome. Used by tests and by future "hard-drop"
   *   policies; the production prefilter prefers `passive` over `ignore`
   *   so the events survive into the next ambient batch.
   * - `{ kind: "passive"; reason }` ⇒ move the events into a per-thread
   *   passive buffer. The agent is not invoked on this window. The
   *   coalescer fires one ambient turn (with `ctx.ambient === true`) when
   *   the passive buffer's time ceiling
   *   ({@link CoalescerTunables.passiveBufferCeilingMs}, default 15 min
   *   from the first buffered event) or count cap
   *   ({@link CoalescerTunables.passiveBufferMaxCount}, default 30 events)
   *   is reached, whichever comes first. The buffer also drains into the
   *   next non-passive turn on the same thread — if a mention or radio
   *   check arrives during the passive window, the agent sees the ambient
   *   context plus the trigger together so it has the full thread state
   *   to respond to.
   *
   * Skipped when:
   * - The window was opened on the priority lane (priority always reaches
   *   the agent).
   * - The thread is within its sticky open window (set on the previous
   *   real-turn run; see {@link ThreadState.prefilterOpenUntil}).
   */
  prefilter?: (args: {
    events: readonly TrafficEvent[];
    ctx: TurnContext;
  }) => PrefilterDecision;
  /**
   * Optional observability hook fired when {@link prefilter} returns a
   * {@link TurnOutcome} and `runTurn` is skipped. Carries the synthesized
   * outcome so the entrypoint can log "window thread=X → prefiltered:
   * <reason>" lines. Tests leave it undefined.
   */
  onPrefiltered?: (info: {
    threadKey: string;
    eventCount: number;
    outcome: TurnOutcome;
  }) => void;
  /**
   * Optional observability hook fired when the prefilter returns
   * `{ kind: "passive" }` and the window is buffered for an ambient
   * flush. Distinct from {@link onPrefiltered} — that hook fires when an
   * outcome was synthesized; this one fires when the window is held for
   * later.
   */
  onPassiveBuffered?: (info: {
    threadKey: string;
    eventCount: number;
    bufferSize: number;
    reason: string;
  }) => void;
  /**
   * Optional observability hook fired when an ambient turn is dispatched
   * — i.e. the passive buffer's time ceiling or count cap was reached,
   * or the buffer was drained into a normal turn. Carries the thread key
   * and the size of the ambient batch.
   */
  onAmbientFired?: (info: {
    threadKey: string;
    eventCount: number;
    /** `"ceiling"` (time), `"cap"` (count), or `"drained"` (folded into a
     * normal turn). */
    cause: "ceiling" | "cap" | "drained";
  }) => void;
  /** Tunables (PRD §5.6). Defaults applied per-field. */
  tunables?: CoalescerTunables;
}

// ---------------------------------------------------------------------------
// Public seam: the coalescer's {@link WindowSink} surface + the refractory
// gate the bridge consults at the executor seam.
// ---------------------------------------------------------------------------

/**
 * The coalescer's public shape: a {@link WindowSink} (so the bridge can drop
 * it in for the trivial sink with no wiring change) plus the refractory gate
 * the executor wrapper consults.
 *
 * - `push(event)` — buffer the event into its thread and (re)arm its window.
 * - `flush()` — drain every open window (fire each as a turn) and await turn
 *   chain quiescence.
 * - `canTransmit(threadKey)` — `true` unless that thread is in refractory and
 *   the **current turn** is not a priority bypass. The bridge calls this from
 *   the executor wrapper around `send_mesh_message`.
 * - `currentTurnIsPriority()` — `true` while a turn that originated from a
 *   priority window is in flight; lets the executor wrapper override
 *   refractory for emergency traffic (PRD §5.5).
 * - `threadKeyOfContext(ctx)` — the bridge derives the thread key for the
 *   active turn from the same {@link TurnContext} the executor receives.
 */
export interface Coalescer extends WindowSink {
  /**
   * `true` iff a transmit on `threadKey` is currently allowed. Returns
   * `false` while the thread is in refractory and the active turn is not a
   * priority bypass (PRD §5.4 / §5.5).
   */
  canTransmit(threadKey: string): boolean;
  /** `true` while a priority-window turn is in flight (PRD §5.5). */
  currentTurnIsPriority(): boolean;
  /**
   * Derive the thread key a {@link TurnContext} corresponds to. The bridge
   * uses this in the executor wrapper to look up refractory state for the
   * current turn without re-implementing the keying rules.
   */
  threadKeyOfContext(ctx: TurnContext): string | undefined;
  /**
   * Called by the bridge after the executor actually performed a
   * `send_mesh_message` on a thread — the coalescer records the transmit so
   * the **next** outcome resolution can arm refractory. The transmit happens
   * before `report_outcome` fires; arming on the *outcome* alone would miss
   * the timing. Kept on the coalescer to keep refractory state in one place.
   */
  noteTransmit(threadKey: string): void;
  /**
   * Dispatch one **autonomous** turn (PRD §4.2; plan §7 "M6") onto the
   * coalescer's internal turn-serialization chain. The M6 supervisor calls
   * this on each tick; chaining onto the same `Promise<void>` the coalesced
   * windows use is the load-bearing property that preserves the §10
   * one-long-lived-session, no-concurrent-runTurn invariant — the
   * autonomous turn waits for whatever coalesced window's turn is in flight,
   * and any coalesced window pushed after the dispatch waits for the
   * autonomous one in turn.
   *
   * - The `TurnContext` is `{ kind: "autonomous" }` — no `channelIdx`, no
   *   `contactKey`. The §8 admin gate reads this as autonomous authority.
   * - No thread buffer, no debounce, no max-wait, no refractory mutation.
   *   Refractory is per-thread; an autonomous turn has no thread key so
   *   `canTransmit(undefined)` allows `send_mesh_message` through the
   *   wrappedExecutor seam unchanged.
   * - Errors from `session.runTurn` are routed through the coalescer's
   *   `onError` (the same hook a coalesced window's errors flow through).
   *
   * Resolves when the autonomous turn (and any prior queued turn it waited
   * for) has fully resolved — so a caller can `await` quiescence with the
   * same semantics as {@link Coalescer.flush}.
   */
  runAutonomousTurn(userMessage: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Internal per-thread state
// ---------------------------------------------------------------------------

interface ThreadState {
  /** Stable thread key (`channel:<idx>` or `contact:<sender>`). */
  readonly key: string;
  /** Events buffered for this thread; assembled+sorted at fire-time. */
  buffer: TrafficEvent[];
  /** Active debounce timer handle, or undefined if no window open. */
  debounceHandle?: TimerHandle;
  /** Active max-wait timer handle, set on the first buffered event. */
  maxWaitHandle?: TimerHandle;
  /**
   * Absolute clock time the max-wait timer was originally scheduled for —
   * preserved across `hold` re-arms so the cap is honored.
   */
  maxWaitDeadline?: number;
  /**
   * Set when the open window was opened (or re-opened by a priority hit) on
   * the priority lane. `priority` windows use {@link PRIORITY_WINDOW_DEFAULT_MS}
   * for debounce and (per PRD §5.5) the executor seam treats their resulting
   * turn as a refractory bypass.
   */
  priority: boolean;
  /**
   * Available transmit tokens on this thread (PRD §5.4 reframed). Channels
   * start at {@link CoalescerTunables.channelBurstTokens} capacity and
   * decrement on each successful `send_mesh_message`; refill is lazy via
   * {@link lastTokenRefillAt}. DMs ignore the bucket — they're seeded at
   * capacity and never decremented, so `canTransmit` is a no-op on them.
   */
  tokens: number;
  /**
   * Absolute clock-ms the last token-refill calculation was anchored to.
   * Lazy refill computes `floor((now - lastTokenRefillAt) / refillInterval)`
   * tokens to add (capped at capacity), then advances this stamp by the
   * tokens-added × refillInterval so partial intervals don't accumulate.
   */
  lastTokenRefillAt: number;
  /**
   * Count of chain steps enqueued for this thread that have not yet
   * finished. Incremented synchronously before each `chain.then(...)`
   * enqueue (`fire` and `firePassive`); decremented in each chain step's
   * `finally`. GC defers until this hits zero — otherwise a fire-with-
   * passive-route could synchronously enqueue an ambient turn and then
   * the fire's own `finally` would GC the thread out from under the
   * still-pending ambient turn.
   */
  pendingChainSteps: number;
  /**
   * Absolute clock-ms until which {@link CoalescerInputs.prefilter} is
   * **skipped** for this thread. Set whenever a real `runTurn` runs (the
   * agent considered the thread, future messages might change its mind)
   * or whenever the agent transmits on the thread (operators may reply
   * back). Lets follow-up messages span the same conversation context
   * without the prefilter dropping them.
   *
   * Defaults to `0` (epoch) — every fresh thread is subject to the
   * prefilter on its first window. `0` is a sentinel "always elapsed"
   * value; the check is `now < prefilterOpenUntil`.
   */
  prefilterOpenUntil: number;
  /**
   * Per-thread passive buffer — events the prefilter routed to ambient
   * accumulation. Holds events in `at`-order (each fire snapshot is
   * appended; sort happens lazily at flush time). The buffer drains
   * into the next normal turn on the thread (folded into the snapshot)
   * OR fires its own ambient turn when the time ceiling
   * (`passiveOpenedAt + passiveBufferCeilingMs`) or count cap
   * (`passiveBufferMaxCount`) is reached.
   */
  passiveBuffer: TrafficEvent[];
  /**
   * Absolute clock-ms when the first event entered the current passive
   * buffer episode (i.e. when the time ceiling started counting).
   * `undefined` while the passive buffer is empty.
   */
  passiveOpenedAt: number | undefined;
  /**
   * The scheduled passive-flush timer handle — fires when the time
   * ceiling elapses. Cleared on drain and on every flush.
   */
  passiveHandle?: TimerHandle;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Build a coalescer. The returned object is both a {@link WindowSink} (so the
 * bridge can pass it as `inputs.sink`) and a {@link Coalescer} (so the bridge
 * can consult refractory state from the executor wrapper).
 */
export function createCoalescer(inputs: CoalescerInputs): Coalescer {
  const tun = inputs.tunables ?? {};
  const WINDOW_CHANNEL = tun.windowChannelMs ?? WINDOW_CHANNEL_DEFAULT_MS;
  const WINDOW_DIRECTED = tun.windowDirectedMs ?? WINDOW_DIRECTED_DEFAULT_MS;
  const MAX_WAIT = tun.maxWaitMs ?? MAX_WAIT_DEFAULT_MS;
  const CHANNEL_BURST_TOKENS =
    tun.channelBurstTokens ?? CHANNEL_BURST_TOKENS_DEFAULT;
  const CHANNEL_REFILL_INTERVAL =
    tun.channelRefillIntervalMs ?? CHANNEL_REFILL_INTERVAL_DEFAULT_MS;
  const PRIORITY_WINDOW = tun.priorityWindowMs ?? PRIORITY_WINDOW_DEFAULT_MS;
  const PREFILTER_OPEN_WINDOW =
    tun.prefilterOpenWindowMs ?? PREFILTER_OPEN_WINDOW_DEFAULT_MS;
  const PASSIVE_BUFFER_CEILING =
    tun.passiveBufferCeilingMs ?? PASSIVE_BUFFER_CEILING_DEFAULT_MS;
  const PASSIVE_BUFFER_MAX_COUNT =
    tun.passiveBufferMaxCount ?? PASSIVE_BUFFER_MAX_COUNT_DEFAULT;
  const priorityKeywords = (tun.priorityKeywords ?? []).map((k) =>
    k.toLowerCase(),
  );

  /** Threads by key. */
  const threads = new Map<string, ThreadState>();
  /**
   * Global turn-serialization chain — only one `runTurn` ever runs against
   * the one long-lived session at a time (PRD §10).
   */
  let chain: Promise<void> = Promise.resolve();
  /** Thread key of the turn currently in flight (or undefined). */
  let activeTurnKey: string | undefined;
  /** Whether the active turn was opened on the priority lane. */
  let activeTurnPriority = false;

  /**
   * Route an error through the operator-supplied `onError` hook, swallowing
   * any throw from the hook itself.
   *
   * Every site that surfaces an error from inside the per-session chain step
   * (or the dispatch path that feeds it) must go through this helper. If the
   * hook throws and we let it escape, it rejects the global serialization
   * chain promise — and from that moment on, every subsequent
   * `chain.then(async () => {...})` enqueued by `fire()` and
   * `runAutonomousTurn()` becomes a dead callback. The bridge silently
   * freezes: no inbound coalesced turn ever runs, no scheduled check-in
   * ever runs, and there is no observable signal that anything is wrong.
   *
   * Dropping the inner throw is strictly less bad than a wedged bridge.
   * `onError` is a best-effort observability seam (a logger, a metric
   * counter); a closed file descriptor or a downed metric backend must not
   * be allowed to take the agent offline.
   */
  const safeOnError = (err: unknown): void => {
    if (inputs.onError === undefined) return;
    try {
      inputs.onError(err);
    } catch {
      // Swallow — see comment above. A throwing onError must not reject
      // the chain.
    }
  };

  const ensureThread = (key: string): ThreadState => {
    let t = threads.get(key);
    if (t === undefined) {
      t = {
        key,
        buffer: [],
        priority: false,
        pendingChainSteps: 0,
        // New threads start with a full burst budget. DMs are seeded the
        // same way for type uniformity; their bucket is never consulted
        // (`canTransmit` short-circuits non-channel threads) and never
        // decremented (`noteTransmit` is a no-op on DMs).
        tokens: CHANNEL_BURST_TOKENS,
        lastTokenRefillAt: inputs.clock.now(),
        prefilterOpenUntil: 0,
        passiveBuffer: [],
        passiveOpenedAt: undefined,
      };
      threads.set(key, t);
    }
    return t;
  };

  /**
   * Lazy leaky-bucket refill. Computes how many tokens have accrued since
   * `lastTokenRefillAt` based on `CHANNEL_REFILL_INTERVAL`, adds them to
   * `t.tokens` (capped at capacity), and advances the anchor stamp by
   * `addedTokens * CHANNEL_REFILL_INTERVAL` so partial intervals don't
   * accumulate. A no-op on non-channel threads — they don't have a budget.
   */
  const refillChannelTokens = (t: ThreadState): void => {
    if (!t.key.startsWith("channel:")) return;
    if (t.tokens >= CHANNEL_BURST_TOKENS) {
      // Already full — keep the anchor stamp recent so a future drain
      // doesn't accumulate spurious "credit" from quiet time.
      t.lastTokenRefillAt = inputs.clock.now();
      return;
    }
    const nowMs = inputs.clock.now();
    const elapsedMs = nowMs - t.lastTokenRefillAt;
    if (elapsedMs < CHANNEL_REFILL_INTERVAL) return;
    const tokensAdded = Math.floor(elapsedMs / CHANNEL_REFILL_INTERVAL);
    t.tokens = Math.min(CHANNEL_BURST_TOKENS, t.tokens + tokensAdded);
    t.lastTokenRefillAt += tokensAdded * CHANNEL_REFILL_INTERVAL;
  };

  const threadKeyOfEvent = (event: TrafficEvent): string | undefined => {
    if (event.kind === "channel") {
      if (event.channelIdx === undefined) return undefined;
      return `channel:${event.channelIdx}`;
    }
    if (event.kind === "contact") {
      const sender = event.sender;
      if (sender === undefined || sender.trim() === "") return undefined;
      return `contact:${sender}`;
    }
    return undefined;
  };

  const threadKeyOfContext = (ctx: TurnContext): string | undefined => {
    if (ctx.kind === "channel" && ctx.channelIdx !== undefined) {
      return `channel:${ctx.channelIdx}`;
    }
    if (ctx.kind === "contact" && ctx.contactKey !== undefined) {
      return `contact:${ctx.contactKey}`;
    }
    return undefined;
  };

  /**
   * Derive a thread key from a `send_mesh_message` tool input's `target`.
   * Used by the autonomous-turn branch in {@link wrappedExecutor}: an
   * autonomous turn has `ctx.kind === "autonomous"` with no
   * channelIdx/contactKey, so the per-thread refractory + sticky-window
   * machinery cannot be keyed off the turn context. The tool input *does*
   * carry the target, though, and channel targets are easy to parse: an
   * agent-supplied `"#<digits>"` or bare `"<digits>"` maps directly to
   * `channel:<idx>`.
   *
   * Contact targets are deliberately out of scope: a target like
   * `"alice"` or a hex prefix would need name resolution against the home
   * node's contact book to map back to the sender pubkey we use as the
   * contact thread key. DMs aren't budgeted by the bucket anyway, and the
   * sticky-prefilter open window on DMs is less load-bearing — so skipping
   * refractory/sticky for autonomous DMs is acceptable.
   *
   * Returns `undefined` on invalid input shapes (non-object, missing
   * `target`, non-string target, or a target that doesn't match the
   * channel index forms).
   */
  const threadKeyOfSendTarget = (input: unknown): string | undefined => {
    if (input === null || typeof input !== "object") return undefined;
    const target = (input as { target?: unknown }).target;
    if (typeof target !== "string") return undefined;
    const trimmed = target.trim();
    if (trimmed === "") return undefined;
    // `#<digits>` — explicit channel index form.
    const hashMatch = /^#(\d+)$/.exec(trimmed);
    if (hashMatch !== null) {
      return `channel:${Number(hashMatch[1])}`;
    }
    // Bare numeric — also a channel index per the SEND tool's target grammar.
    const bareMatch = /^\d+$/.exec(trimmed);
    if (bareMatch !== null) {
      return `channel:${Number(trimmed)}`;
    }
    // `#name` (non-numeric) and bare contact names/hex prefixes are out
    // of scope — we can't resolve names here.
    return undefined;
  };

  const isPriorityEvent = (event: TrafficEvent): boolean => {
    if (priorityKeywords.length === 0) return false;
    const text = event.text;
    if (text === undefined || text.trim() === "") return false;
    const haystack = text.toLowerCase();
    for (const kw of priorityKeywords) {
      if (kw === "") continue;
      if (haystack.includes(kw)) return true;
    }
    return false;
  };

  /** Cancel any debounce + max-wait timers on the thread. */
  const cancelTimers = (t: ThreadState): void => {
    if (t.debounceHandle !== undefined) {
      inputs.clock.clearTimeout(t.debounceHandle);
      t.debounceHandle = undefined;
    }
    if (t.maxWaitHandle !== undefined) {
      inputs.clock.clearTimeout(t.maxWaitHandle);
      t.maxWaitHandle = undefined;
    }
  };

  /** Schedule a debounce timer for the thread, replacing any existing one. */
  const armDebounce = (t: ThreadState, debounceMs: number): void => {
    if (t.debounceHandle !== undefined) {
      inputs.clock.clearTimeout(t.debounceHandle);
    }
    t.debounceHandle = inputs.clock.setTimeout(() => {
      t.debounceHandle = undefined;
      fire(t);
    }, debounceMs);
  };

  /**
   * Arm or refresh the max-wait timer for the thread. Called on a fresh
   * window (no max-wait yet) and on `hold` re-arms (max-wait *not* reset —
   * only re-scheduled against the original deadline).
   */
  const armMaxWait = (
    t: ThreadState,
    nowMs: number,
    capMs: number,
    isFreshWindow: boolean,
  ): void => {
    if (isFreshWindow || t.maxWaitDeadline === undefined) {
      t.maxWaitDeadline = nowMs + capMs;
    }
    if (t.maxWaitHandle !== undefined) {
      inputs.clock.clearTimeout(t.maxWaitHandle);
      t.maxWaitHandle = undefined;
    }
    const remaining = Math.max(0, t.maxWaitDeadline - nowMs);
    t.maxWaitHandle = inputs.clock.setTimeout(() => {
      t.maxWaitHandle = undefined;
      fire(t);
    }, remaining);
  };

  /**
   * Internal {@link ToolExecutor} wrapper that enforces the §5.4 refractory
   * gate at the executor seam. Owning this here (rather than in the bridge)
   * is the architecturally clean factoring: refractory state, the
   * `canTransmit`/`noteTransmit` API, and the turn-dispatch loop all live in
   * the coalescer — the bridge stays a plain wire from ingestion to sink.
   *
   * Behavior (PRD §5.4 / §5.5):
   *
   * 1. For `send_mesh_message`: derive the thread key from the
   *    {@link TurnContext}, and if the thread is in refractory (and the
   *    active turn is not a priority bypass — see {@link canTransmit})
   *    short-circuit with an error-shaped {@link ToolResult}. Never throws.
   * 2. Otherwise dispatch to the caller-supplied inner executor. On a
   *    non-error result (`!content.startsWith("error:")`) note the transmit
   *    so the next `reply` outcome arms refractory.
   * 3. Every other tool name passes through unchanged.
   */
  /**
   * Fire the optional observability hook for one completed tool dispatch.
   * Wrapped in a try/catch + onError route so a logging throw never breaks
   * the executor seam (logging must never block a turn).
   */
  const notifyToolResult = (info: {
    name: string;
    input: unknown;
    result: ToolResult;
    refractoryBlocked: boolean;
  }): void => {
    if (inputs.onToolResult === undefined) return;
    try {
      inputs.onToolResult(info);
    } catch (err) {
      safeOnError(err);
    }
  };

  const wrappedExecutor: ToolExecutor = async (
    name,
    input,
    ctx,
  ): Promise<ToolResult> => {
    if (name === TOOL_NAMES.SEND_MESH_MESSAGE) {
      // For coalesced turns the thread key comes from the turn context
      // (which carries the channel/contact identity of the trigger). For
      // autonomous turns the ctx has no thread — derive the thread key
      // from the SEND's `target` so the refractory bucket is decremented
      // and the prefilter sticky window opens on the recipient thread.
      // Without this, an autonomous turn could spam a channel with no
      // budget enforcement, and an autonomous DM asking operator X a
      // question would leave X's reply at the mercy of the prefilter.
      const threadKey =
        ctx.kind === "autonomous"
          ? threadKeyOfSendTarget(input)
          : threadKeyOfContext(ctx);
      if (threadKey !== undefined && !canTransmit(threadKey)) {
        const result: ToolResult = {
          content:
            `error: send_mesh_message blocked by refractory cooldown on thread ` +
            `${threadKey} — wait for the cooldown to elapse or report ignore/hold`,
        };
        notifyToolResult({ name, input, result, refractoryBlocked: true });
        return result;
      }
      const result = await inputs.executor(name, input, ctx);
      if (
        threadKey !== undefined &&
        !result.content.startsWith("error:")
      ) {
        noteTransmit(threadKey);
      }
      notifyToolResult({ name, input, result, refractoryBlocked: false });
      return result;
    }
    const result = await inputs.executor(name, input, ctx);
    notifyToolResult({ name, input, result, refractoryBlocked: false });
    return result;
  };

  /**
   * `true` iff the thread has no pending state — buffer empty, no live
   * timers, full bucket, sticky window elapsed, and no passive buffer or
   * passive timer. Used by every chain-step `finally` to decide whether
   * to GC the thread. Centralizing the predicate keeps the GC condition
   * consistent across `fire`, `firePassive`, and `runAutonomousTurn`.
   */
  const threadIsIdle = (t: ThreadState): boolean =>
    t.buffer.length === 0 &&
    t.debounceHandle === undefined &&
    t.maxWaitHandle === undefined &&
    t.tokens >= CHANNEL_BURST_TOKENS &&
    t.prefilterOpenUntil <= inputs.clock.now() &&
    t.passiveBuffer.length === 0 &&
    t.passiveHandle === undefined &&
    t.pendingChainSteps === 0;

  /**
   * Arm (or re-arm) the passive-buffer ceiling timer. Fires
   * {@link firePassive} with `cause: "ceiling"` at
   * `passiveOpenedAt + PASSIVE_BUFFER_CEILING`. No-op if
   * `t.passiveOpenedAt` is undefined.
   */
  const armPassiveTimer = (t: ThreadState): void => {
    if (t.passiveHandle !== undefined) {
      inputs.clock.clearTimeout(t.passiveHandle);
      t.passiveHandle = undefined;
    }
    if (t.passiveOpenedAt === undefined) return;
    const deadline = t.passiveOpenedAt + PASSIVE_BUFFER_CEILING;
    const remaining = Math.max(0, deadline - inputs.clock.now());
    t.passiveHandle = inputs.clock.setTimeout(() => {
      t.passiveHandle = undefined;
      firePassive(t, "ceiling");
    }, remaining);
  };

  /**
   * Append `events` to the thread's passive buffer and arm the ceiling
   * timer on the first event of a fresh passive episode. If the count
   * cap is reached, fire the ambient batch immediately instead of
   * waiting for the ceiling. Fires the {@link CoalescerInputs.onPassiveBuffered}
   * observability hook for the batch that was added.
   */
  const addToPassiveBuffer = (
    t: ThreadState,
    events: readonly TrafficEvent[],
    reason: string,
  ): void => {
    if (events.length === 0) return;
    const wasFresh = t.passiveOpenedAt === undefined;
    if (wasFresh) {
      t.passiveOpenedAt = inputs.clock.now();
    }
    for (const e of events) {
      t.passiveBuffer.push(e);
    }
    if (wasFresh) {
      armPassiveTimer(t);
    }
    if (inputs.onPassiveBuffered !== undefined) {
      try {
        inputs.onPassiveBuffered({
          threadKey: t.key,
          eventCount: events.length,
          bufferSize: t.passiveBuffer.length,
          reason,
        });
      } catch (err) {
        safeOnError(err);
      }
    }
    if (t.passiveBuffer.length >= PASSIVE_BUFFER_MAX_COUNT) {
      firePassive(t, "cap");
    }
  };

  /**
   * Fire an ambient turn — the passive buffer's time ceiling elapsed or
   * its count cap was reached. Snapshots the passive buffer, clears the
   * passive state, builds an ambient {@link TurnContext}
   * (`ctx.ambient === true`), and chains a `runTurn` onto the global
   * serialization chain.
   *
   * Distinct from {@link fire}: there is no prefilter check (ambient is
   * the result of the prefilter, not subject to it), no sticky-window
   * mutation (the bot saw the channel but no one addressed it; future
   * messages should still flow through the prefilter), no priority
   * upgrade. The agent sees `ctx.ambient === true` and defaults to
   * silence per the system prompt's ambient-context rules.
   *
   * No-op if the passive buffer is empty.
   */
  const firePassive = (
    t: ThreadState,
    cause: "ceiling" | "cap",
  ): void => {
    if (t.passiveHandle !== undefined) {
      inputs.clock.clearTimeout(t.passiveHandle);
      t.passiveHandle = undefined;
    }
    if (t.passiveBuffer.length === 0) {
      t.passiveOpenedAt = undefined;
      return;
    }
    const snapshot = t.passiveBuffer.slice().sort((a, b) => a.at - b.at);
    const passiveCount = snapshot.length;
    t.passiveBuffer = [];
    t.passiveOpenedAt = undefined;
    const trigger = snapshot[snapshot.length - 1];
    if (trigger === undefined) return;
    const baseCtx = inputs.buildContext(trigger);
    const ctx: TurnContext = { ...baseCtx, ambient: true };

    if (inputs.onAmbientFired !== undefined) {
      try {
        inputs.onAmbientFired({
          threadKey: t.key,
          eventCount: passiveCount,
          cause,
        });
      } catch (err) {
        safeOnError(err);
      }
    }

    t.pendingChainSteps += 1;
    chain = chain.then(async () => {
      activeTurnKey = t.key;
      activeTurnPriority = false;
      try {
        const userMessage = inputs.formatUserMessage(
          snapshot,
          ctx,
          inputs.clock.now(),
        );
        await inputs.session.runTurn(userMessage, ctx, wrappedExecutor);
      } catch (err) {
        safeOnError(err);
      } finally {
        t.pendingChainSteps -= 1;
        activeTurnKey = undefined;
        activeTurnPriority = false;
        refillChannelTokens(t);
        if (threadIsIdle(t)) {
          threads.delete(t.key);
        }
      }
    });
  };

  /**
   * Fire the thread's open window: cancel timers, build the
   * {@link TurnContext}, and chain a `runTurn` onto the global
   * serialization chain. The userMessage is rendered **inside** the
   * chain step so it can include any passive buffer that gets drained
   * into this turn.
   *
   * Three branches inside the chain step, determined by the prefilter:
   *
   * 1. Prefilter returns a {@link TurnOutcome} ⇒ outcome is recorded
   *    (typically `ignore`), agent is not invoked.
   * 2. Prefilter returns `{ kind: "passive" }` ⇒ snapshot is moved into
   *    the passive buffer for a later ambient flush; agent is not
   *    invoked on this window.
   * 3. Prefilter returns `undefined` (or is skipped due to sticky-open
   *    or priority) ⇒ any accumulated passive buffer is drained into
   *    the snapshot (so the agent sees ambient context + trigger
   *    together) and `runTurn` runs on the merged effective snapshot.
   *
   * No-op if the thread has no buffered events.
   */
  const fire = (t: ThreadState): void => {
    cancelTimers(t);
    if (t.buffer.length === 0) {
      return;
    }
    const snapshot = t.buffer.slice().sort((a, b) => a.at - b.at);
    const trigger = snapshot[snapshot.length - 1];
    if (trigger === undefined) return;
    const ctx = inputs.buildContext(trigger);
    const wasPriority = t.priority;

    t.buffer = [];
    t.priority = false;
    t.pendingChainSteps += 1;

    if (inputs.onTurnFired !== undefined) {
      try {
        inputs.onTurnFired({
          threadKey: t.key,
          eventCount: snapshot.length,
          isPriority: wasPriority,
        });
      } catch (err) {
        safeOnError(err);
      }
    }

    chain = chain.then(async () => {
      activeTurnKey = t.key;
      activeTurnPriority = wasPriority;
      let outcome: TurnOutcome | null = null;
      let routedToPassive = false;
      let effectiveSnapshot: TrafficEvent[] = snapshot;

      const nowMs0 = inputs.clock.now();
      const stickyOpen = t.prefilterOpenUntil > nowMs0;
      const shouldPrefilter =
        inputs.prefilter !== undefined && !wasPriority && !stickyOpen;

      if (shouldPrefilter && inputs.prefilter !== undefined) {
        try {
          const filtered = inputs.prefilter({ events: snapshot, ctx });
          if (filtered !== undefined) {
            if ("decision" in filtered) {
              // TurnOutcome — drop with the synthesized outcome.
              outcome = filtered;
              if (inputs.onPrefiltered !== undefined) {
                try {
                  inputs.onPrefiltered({
                    threadKey: t.key,
                    eventCount: snapshot.length,
                    outcome: filtered,
                  });
                } catch (err) {
                  safeOnError(err);
                }
              }
            } else {
              // { kind: "passive" } — accumulate; the agent will see this
              // batch later (either folded into the next non-passive turn
              // on this thread, or as an ambient flush when the ceiling
              // or cap is reached).
              addToPassiveBuffer(t, snapshot, filtered.reason);
              routedToPassive = true;
            }
          }
        } catch (err) {
          // A throwing prefilter MUST NOT block the turn — fall through
          // to runTurn as if no filter existed.
          safeOnError(err);
        }
      }

      // If we're going to invoke the agent, drain any accumulated
      // passive buffer into the snapshot so the agent sees the ambient
      // context plus the trigger together.
      if (
        !routedToPassive &&
        outcome === null &&
        t.passiveBuffer.length > 0
      ) {
        const passive = t.passiveBuffer.slice();
        const passiveCount = passive.length;
        t.passiveBuffer = [];
        t.passiveOpenedAt = undefined;
        if (t.passiveHandle !== undefined) {
          inputs.clock.clearTimeout(t.passiveHandle);
          t.passiveHandle = undefined;
        }
        effectiveSnapshot = passive.concat(snapshot).sort((a, b) => a.at - b.at);
        if (inputs.onAmbientFired !== undefined) {
          try {
            inputs.onAmbientFired({
              threadKey: t.key,
              eventCount: passiveCount,
              cause: "drained",
            });
          } catch (err) {
            safeOnError(err);
          }
        }
      }

      try {
        if (outcome === null && !routedToPassive) {
          const userMessage = inputs.formatUserMessage(
            effectiveSnapshot,
            ctx,
            inputs.clock.now(),
          );
          const result = await inputs.session.runTurn(
            userMessage,
            ctx,
            wrappedExecutor,
          );
          outcome = result.outcome;
          t.prefilterOpenUntil = inputs.clock.now() + PREFILTER_OPEN_WINDOW;
        }
      } catch (err) {
        safeOnError(err);
      } finally {
        const decision = outcome?.decision ?? "ignore";
        try {
          if (decision === "hold") {
            // Re-buffer the effective snapshot (including any drained
            // passive events) so the next fire considers the full
            // context. `hold` from an ambient-drain turn keeps the
            // ambient events visible to the next fire — they re-enter
            // t.buffer and may be re-routed to passive on the next
            // prefilter pass, which is correct.
            t.buffer = effectiveSnapshot.concat(t.buffer);
            const nowMs = inputs.clock.now();
            const debounceMs = wasPriority
              ? PRIORITY_WINDOW
              : ctx.kind === "channel"
                ? WINDOW_CHANNEL
                : WINDOW_DIRECTED;
            armDebounce(t, debounceMs);
            armMaxWait(t, nowMs, MAX_WAIT, false);
            t.priority = wasPriority;
          }
        } catch (err) {
          safeOnError(err);
        } finally {
          t.pendingChainSteps -= 1;
          activeTurnKey = undefined;
          activeTurnPriority = false;
          refillChannelTokens(t);
          if (threadIsIdle(t)) {
            threads.delete(t.key);
          }
        }
      }
    });
  };

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  const push = (event: TrafficEvent): void => {
    const key = threadKeyOfEvent(event);
    if (key === undefined) return; // not a routable event — drop silently.
    const t = ensureThread(key);
    const priorityHit = isPriorityEvent(event);

    t.buffer.push(event);

    const nowMs = inputs.clock.now();
    const isFreshWindow =
      t.debounceHandle === undefined && t.maxWaitHandle === undefined;

    if (priorityHit) {
      // Upgrade the window to priority; debounce shortens to PRIORITY_WINDOW.
      t.priority = true;
      armDebounce(t, PRIORITY_WINDOW);
      // Max-wait still applies — fresh deadline only if this is a new window.
      armMaxWait(t, nowMs, MAX_WAIT, isFreshWindow);
      return;
    }

    // Regular path: choose the debounce by kind.
    const debounceMs =
      event.kind === "channel" ? WINDOW_CHANNEL : WINDOW_DIRECTED;
    // A priority window stays priority even if a non-priority event arrives,
    // but its debounce should not relax from PRIORITY_WINDOW to the larger
    // WINDOW_*: that would defeat the "fast" property of the priority lane.
    armDebounce(t, t.priority ? PRIORITY_WINDOW : debounceMs);
    armMaxWait(t, nowMs, MAX_WAIT, isFreshWindow);
  };

  /**
   * Drain every open window (fire each, then await the global turn chain).
   * Used by the bridge's shutdown path and by tests.
   */
  const flush = async (): Promise<void> => {
    // Snapshot — firing mutates the map.
    const open: ThreadState[] = [];
    for (const t of threads.values()) {
      if (t.buffer.length > 0) open.push(t);
    }
    for (const t of open) {
      fire(t);
    }
    // Await the tail of the turn chain so every fire's awaited body
    // completes before we resolve.
    const tail = chain;
    await tail;
  };

  const canTransmit = (threadKey: string): boolean => {
    const t = threads.get(threadKey);
    if (t === undefined) return true;
    // DMs (and any other non-channel thread) are exempt — there's no shared
    // airtime to bound on a 1-1 conversation.
    if (!t.key.startsWith("channel:")) return true;
    // Priority bypasses the budget (PRD §5.5 — "the exception is fast").
    // An emergency must always get through even when the bucket is empty.
    if (activeTurnKey === threadKey && activeTurnPriority) return true;
    refillChannelTokens(t);
    return t.tokens >= 1;
  };

  const currentTurnIsPriority = (): boolean => activeTurnPriority;

  const noteTransmit = (threadKey: string): void => {
    // Ensure the thread state exists. An autonomous turn that initiates
    // a SEND on a previously-unseen channel (no prior inbound buffered
    // there) would otherwise no-op here: no token decrement, no sticky
    // window opens, and the recipient's first reply might be dropped by
    // the prefilter. Reusing `ensureThread` keeps construction in one
    // place (full token budget, refill anchor at `clock.now()`).
    const t = ensureThread(threadKey);
    // Successful transmission ⇒ refresh the prefilter open window — when
    // the bot replies on a thread, operators may reply back; the
    // follow-up should reach the agent unfiltered. Applies to DMs too
    // (which the prefilter doesn't run on today but might in future) so
    // the semantic is consistent.
    t.prefilterOpenUntil = inputs.clock.now() + PREFILTER_OPEN_WINDOW;
    // DMs aren't budgeted; priority transmits are free (PRD §5.5).
    if (!t.key.startsWith("channel:")) return;
    if (activeTurnKey === threadKey && activeTurnPriority) return;
    refillChannelTokens(t);
    t.tokens = Math.max(0, t.tokens - 1);
  };

  /**
   * Dispatch one autonomous turn (PRD §4.2; plan §7 "M6") onto the same
   * turn-serialization chain coalesced windows use. This is the M6 seam:
   * the supervisor calls this on each tick; the coalescer keeps every
   * `runTurn` against the single long-lived session serialized through one
   * promise (PRD §10), with no second chain anywhere in `src/`.
   *
   * Implementation notes:
   * - `ctx` is `{ kind: "autonomous" }` — the §8 admin gate keys on this.
   * - The wrappedExecutor still applies: a `send_mesh_message` from an
   *   autonomous turn flows through the same refractory seam, with
   *   `threadKey === undefined` ⇒ `canTransmit` short-circuit returns
   *   `true` and the executor passes through. (There is no per-thread
   *   refractory to honor on an autonomous turn — the airtime gate is the
   *   coalescer's per-coalesced-window cooldown, not the autonomous
   *   cadence's.)
   * - `activeTurnKey` is left undefined and `activeTurnPriority` is `false`
   *   so neither `canTransmit` nor `currentTurnIsPriority` reports stale
   *   state for any unrelated thread query during the autonomous turn.
   * - Errors from `session.runTurn` are routed through `inputs.onError`
   *   (matching coalesced-window behavior) so the chain never breaks.
   */
  const runAutonomousTurn = (userMessage: string): Promise<void> => {
    const ctx: TurnContext = { kind: "autonomous" };
    chain = chain.then(async () => {
      try {
        await inputs.session.runTurn(userMessage, ctx, wrappedExecutor);
      } catch (err) {
        safeOnError(err);
      }
    });
    return chain;
  };

  return {
    push,
    flush,
    canTransmit,
    currentTurnIsPriority,
    threadKeyOfContext,
    noteTransmit,
    runAutonomousTurn,
  };
}

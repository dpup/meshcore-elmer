/**
 * The inbound spine — meshcore-elmer's bridge between the mesh below and the
 * Managed Agents session above (PRD §3, §4.1; plan §1, §7 "M4").
 *
 * meshcore-elmer is the **policy and conversation layer**. M0–M3 built the
 * pieces: M0 the MCP client + sim seam, M1 the inbound ingestion (subscribe →
 * notify-then-pull → dedupe-by-`id` → filter → event log), M2 the
 * `AgentSession` seam (`FakeAgentSession` offline, `ManagedAgentSession`
 * cloud), M3 the seven-tool custom facade. **M4 is the spine that wires them
 * all together**, proving a mesh message can flow end-to-end through the
 * bridge to a transmitted reply.
 *
 * ### The path one event takes through the bridge
 *
 * ```
 *   meshcore://traffic/live  (notify-then-pull, deduped by id — mcp-client.ts)
 *        │  new TrafficEvent[]
 *        ▼
 *   relevance filter         (PRD §4.1 step 2 — fixed rules, no LLM)
 *        │  the verified contact/channel survivors
 *        ▼
 *   event log                (immutable provenance — backs get_recent_activity)
 *        │
 *        ▼ onRelevantEvent tap (the M4 seam ingestion exposes — see ingestion.ts)
 *   WindowSink                (M4: trivial 1:1, every event ⇒ one turn now)
 *        │  one userMessage + TurnContext per event
 *        ▼
 *   AgentSession.runTurn      (FakeAgentSession in tests, ManagedAgentSession in prod)
 *        │  tool calls dispatched through the M3 executor (closes over mcp/eventLog/recordOutcome)
 *        ▼
 *   send_mesh_message → meshcore-mcp.send_message → the air
 * ```
 *
 * ### What's deliberately not here (M4 scope)
 *
 * - **No real coalescer** (PRD §5.2). The {@link WindowSink} is trivial:
 *   each filter survivor immediately triggers one {@link AgentSession.runTurn}.
 *   M5 swaps the implementation behind this seam for per-thread trailing
 *   debounce + `MAX_WAIT` + priority lane + refractory.
 * - **No second self-echo layer** (PRD §5.4 layer 2 — `sender` ~ home key).
 *   M1's `direction:"out"` filter is what M4 ships; the home-key prefix
 *   match is M5.
 * - **No scheduled-check (autonomous) turn driver** (PRD §4.2). That is M6's
 *   `supervisor.ts`.
 * - **No gating / confirmation flow** (PRD §4.3). That is M7's `confirm.ts`.
 * - **No admin authz / per-node policy / audit log** (PRD §8). That is M8.
 *
 * ### The trivial-coalescer seam M5 swaps into
 *
 * The per-event-to-turn-trigger logic is factored into a small injectable
 * {@link WindowSink} interface — a `push(event)` method that closes over the
 * session, executor, ctx-builder, and onError. M4 supplies the
 * {@link trivialWindowSink} (immediate 1:1); M5 will supply a real
 * `Coalescer` with the same `push` shape but per-thread trailing debounce,
 * `MAX_WAIT`, priority lane, and refractory built in. **No change to the
 * bridge wiring** is required — the M5 swap is one constructor argument.
 *
 * ### The `userMessage` format
 *
 * Compact, agent-friendly, provenance-tagged per PRD §5.2 — a header line of
 * structured tags followed by the decoded text. Two example outputs the
 * bridge actually emits to the session (verbatim from a sim run):
 *
 * ```
 * dm from=48ca08d82f9f at=1000 verified=true
 * is the home node ok?
 * ```
 *
 * ```
 * channel #3 at=1500 verified=true
 * weather check
 * ```
 *
 * The tag order is fixed (kind/channel, sender, at, verified, rssi, snr) so
 * caching of the leading prefix is stable across turns (PRD §13 cost lever
 * #3). Missing fields are simply omitted — never synthesized. Note that
 * verified `channelMessage` events carry no sender on the wire (PRD §5.2),
 * so `from=` is absent on the channel example.
 */

import type { Clock, TrafficEvent } from "@dpup/meshcore-mcp";

import type {
  AgentSession,
  ToolExecutor,
  TurnContext,
  TurnOutcome,
} from "./agent/session.js";
import type { EventLog } from "./meshcore/eventlog.js";
import { createFilter } from "./meshcore/filter.js";
import { startIngestion } from "./meshcore/ingestion.js";
import type { Ingestion } from "./meshcore/ingestion.js";
import type { MeshcoreMcpClient } from "./meshcore/mcp-client.js";
import type { Supervisor } from "./supervisor.js";

/**
 * The window/turn-trigger seam (PRD §5; plan §7 "M4").
 *
 * The bridge calls {@link push} for each filter survivor; the implementation
 * decides when/whether to fire a turn. M4 ships {@link trivialWindowSink}:
 * one event ⇒ one immediate turn. M5 swaps in the real coalescer (per-thread
 * debounce + `MAX_WAIT` + priority lane) behind the same `push` shape.
 *
 * `flush()` is the quiescence handle the bridge's tests await on (and the
 * shutdown path uses) — in the trivial sink it awaits the latest in-flight
 * turn; the M5 coalescer will additionally fire any open windows.
 */
export interface WindowSink {
  /**
   * Hand one filter-survivor event to the sink. Implementations decide
   * synchronously or asynchronously whether to fire a turn; the bridge
   * does not await this (so a slow turn cannot back-pressure the ingestion
   * pipeline). Errors must be routed through the constructor's `onError`,
   * not thrown across this boundary.
   */
  push(event: TrafficEvent): void;
  /**
   * Resolve when the sink has no in-flight turn (and, at M5, no open
   * windows). The bridge's tests await this between `advance()` and
   * assertions; the shutdown path awaits it during {@link Bridge.stop}.
   */
  flush(): Promise<void>;
}

/**
 * Inputs to {@link trivialWindowSink} — what the M4 trigger needs to drive
 * one turn per event. Pulled into its own shape so M5's real coalescer can
 * extend it (with the window-sizing config) without reshaping the bridge.
 */
export interface TrivialWindowSinkInputs {
  /** The {@link AgentSession} the turn runs against. */
  session: AgentSession;
  /** The {@link ToolExecutor} the session dispatches custom tools through. */
  executor: ToolExecutor;
  /**
   * Build the per-event {@link TurnContext}. Per the M4 brief:
   * - `event.kind === "channel"` → `{ kind: "channel", channelIdx, decryptVerified }`
   * - `event.kind === "contact"` → `{ kind: "contact", contactKey: sender, decryptVerified }`
   *
   * Pulled to a callback so the bridge owns the ctx shape and the sink stays
   * generic — M5's coalescer reuses the same builder for the window's
   * triggering event.
   */
  buildContext: (event: TrafficEvent) => TurnContext;
  /**
   * Render the `userMessage` text from a triggering event. Pulled to a
   * callback for the same reason as `buildContext` — the format is bridge
   * policy (PRD §5.2 — provenance tags), not session/sink policy.
   */
  formatUserMessage: (event: TrafficEvent) => string;
  /**
   * Diagnostic hook for a session/SDK throw or an executor failure that
   * bubbled past the M3 boundary. Errors here must **not** tear the bridge
   * down — the next event still runs (PRD §3 — error isolation).
   */
  onError?: (err: unknown) => void;
}

/**
 * The M4 trivial sink: each filter-survivor event fires one
 * {@link AgentSession.runTurn} immediately. M5 swaps this for the real
 * coalescer behind the same {@link WindowSink} shape.
 *
 * Turns are dispatched in arrival order on an internal serialization promise
 * — concurrent runTurns against one long-lived session would race (PRD §10
 * "one long-lived session"), so each event chains onto the previous turn's
 * resolution. {@link WindowSink.flush} awaits that chain.
 */
export function trivialWindowSink(inputs: TrivialWindowSinkInputs): WindowSink {
  let chain: Promise<void> = Promise.resolve();

  const runOne = async (event: TrafficEvent): Promise<void> => {
    const ctx = inputs.buildContext(event);
    const userMessage = inputs.formatUserMessage(event);
    try {
      await inputs.session.runTurn(userMessage, ctx, inputs.executor);
    } catch (err) {
      if (inputs.onError !== undefined) inputs.onError(err);
    }
  };

  return {
    push(event: TrafficEvent): void {
      // Serialize: each event waits for the previous turn to resolve.
      // Errors are swallowed into onError above so the chain never breaks.
      chain = chain.then(() => runOne(event));
    },
    async flush(): Promise<void> {
      // Snapshot the current tail of the chain. Awaiting `chain` itself in a
      // loop would race a concurrent `push`; capturing the tail and awaiting
      // it is sufficient for "quiescent w.r.t. events pushed so far".
      const tail = chain;
      await tail;
    },
  };
}

/**
 * Inputs to {@link Bridge}. Each is **injected** so tests can swap them —
 * the M4 brief's seam (PRD §3, plan §1, §4): a connected
 * {@link MeshcoreMcpClient}, an {@link AgentSession} (fake in tests; the
 * production {@link ManagedAgentSession}), the {@link EventLog} the M3 tools
 * read, the M3 `createTools` executor (already closes over `mcp` /
 * `eventLog` / `recordOutcome`), the injected {@link Clock}, and an
 * `onError` hook.
 *
 * The {@link sink} is optional — if omitted, the bridge constructs the M4
 * {@link trivialWindowSink} automatically. Tests can pass a custom sink to
 * exercise other M5-shape strategies; M5 itself will pass a real coalescer.
 *
 * ### The `recordOutcome` chicken-and-egg
 *
 * The bridge owns the outcome recorder (M4: last-seen in memory; M5:
 * refractory / audit), but the M3 tool executor closes over a
 * `recordOutcome` callback at construction time — so the caller needs a
 * stable callback **before** the bridge exists. The bridge resolves this
 * by exposing a stable static helper {@link Bridge.createRecorder} that
 * returns the `{ recordOutcome, attach }` pair: the caller passes
 * `recordOutcome` into `createTools(...)` first, constructs the executor +
 * bridge, then calls `attach(bridge)` to wire the recorder to the live
 * bridge instance. Until attached, recorded outcomes are buffered and
 * replayed on attach — so a tool firing before `attach` is never lost.
 */
export interface BridgeInputs {
  /** The connected `meshcore-mcp` client (PRD §3 — the device layer). */
  mcp: MeshcoreMcpClient;
  /** The reasoning core seam (PRD §9.3 — `Fake` in tests, `Managed` in prod). */
  session: AgentSession;
  /**
   * The rolling event log the M3 tools read for `get_recent_activity`.
   * Note: the bridge does **not** construct this — the caller does, then
   * also passes it into `createTools({ eventLog })` so the executor and the
   * bridge share the same instance. The bridge feeds it indirectly through
   * the ingestion pipeline (which records every filter survivor).
   */
  eventLog: EventLog;
  /**
   * The M3 tool executor (`createTools(...).executor`) — already closed over
   * `mcp` / `eventLog` / `recordOutcome`. The bridge does not invoke this
   * directly; it is threaded into every {@link AgentSession.runTurn} call as
   * the dispatch target.
   */
  executor: ToolExecutor;
  /**
   * The injected clock — currently unused by the bridge body itself (M4's
   * trivial sink is timer-free), but kept on the inputs so the M5 coalescer
   * can drop into the same constructor signature without reshaping.
   */
  clock: Clock;
  /**
   * Diagnostic hook for ingestion / session / executor failures. Routed
   * through here so a turn that throws does **not** tear down the bridge —
   * the next event still runs (PRD §3 error isolation).
   */
  onError?: (err: unknown) => void;
  /**
   * Optional observability hook fired once per filter-survivor
   * {@link TrafficEvent}, **before** the bridge pushes it into the sink.
   * The entrypoint uses it to log a one-line summary per inbound event for
   * field debugging; tests leave it undefined and the bridge stays silent.
   * Invoked synchronously; a throw here is routed through {@link onError}
   * and does not block ingestion (the next event still runs).
   */
  onInboundEvent?: (event: TrafficEvent) => void;
  /**
   * Optional injected {@link WindowSink}. M4 default: a freshly-constructed
   * {@link trivialWindowSink} closed over `session`/`executor`. M5 passes a
   * real `Coalescer` — its `push`/`flush` shape is identical, and it owns
   * the §5.4 refractory gate internally (wrapping the executor it received
   * before dispatching it through `runTurn`). The bridge therefore does not
   * need to know whether the sink is the trivial one or the coalescer.
   */
  sink?: WindowSink;
  /**
   * Optional pre-resolved home node public key (the full 64-char hex from
   * `MeshSurvey.home.publicKey`). When supplied, the bridge constructs a
   * {@link createFilter}-configured filter with the §5.4 layer-2 self-echo
   * drop folded in and threads it into ingestion. When absent, the bridge
   * attempts to read it from `mcp.surveyMesh().home.publicKey` at
   * {@link start} time; on failure it logs through {@link onError} and falls
   * back to the layer-1-only filter (the M4 behavior) so a startup hiccup
   * does not block ingestion.
   */
  homePublicKey?: string;
  /**
   * Optional M6 supervisor — the scheduled-check driver (PRD §4.2). When
   * supplied, {@link Bridge.start} calls `supervisor.start()` after
   * ingestion is up, and {@link Bridge.stop} calls `supervisor.stop()`
   * **before** draining the sink. Omitted in tests that exercise only the
   * inbound spine (the M4 bridge tests, the M5 coalescer harness); supplied
   * by the production entrypoint and the M6 supervisor tests.
   */
  supervisor?: Supervisor;
}

/**
 * The `{ recordOutcome, attach }` pair returned by {@link Bridge.createRecorder}.
 * `recordOutcome` is the stable callback passed into `createTools(...)`
 * before the bridge exists; `attach(bridge)` wires it to the live bridge
 * once both are constructed (replaying any buffered outcomes through it).
 */
export interface BridgeRecorder {
  /** The stable callback to pass into `createTools({ recordOutcome })`. */
  recordOutcome: (outcome: TurnOutcome) => void;
  /** Attach the recorder to a live bridge, replaying any pre-attach outcomes. */
  attach: (bridge: Bridge) => void;
}

/**
 * The inbound spine — the bridge.
 *
 * Construct with {@link BridgeInputs}, call {@link start} to wire ingestion
 * to the turn trigger, and {@link stop} to tear it down. {@link flush}
 * awaits sink quiescence — the bridge tests await it between
 * `advance()` and assertions; the shutdown path awaits it during
 * {@link stop}.
 *
 * The bridge keeps the last-seen {@link TurnOutcome} in memory (the M3
 * `recordOutcome` callback the executor closes over already records to the
 * tools' callback; the bridge surfaces what it observed via
 * {@link lastOutcome} for diagnostics). M5 will extend `recordOutcome` for
 * refractory / audit — the surface stays the same.
 */
export class Bridge {
  private readonly inputs: BridgeInputs;
  private readonly sink: WindowSink;
  private ingestion: Ingestion | undefined;
  private started = false;
  private stopped = false;
  /** The last `TurnResult.outcome` the bridge observed (M4: diagnostics only). */
  private lastSeenOutcome: TurnOutcome | null = null;

  constructor(inputs: BridgeInputs) {
    this.inputs = inputs;
    this.sink =
      inputs.sink ??
      trivialWindowSink({
        session: inputs.session,
        executor: inputs.executor,
        buildContext: (event) => buildContextFromEvent(event),
        formatUserMessage: (event) => formatUserMessage(event),
        onError: (err) => {
          if (inputs.onError !== undefined) inputs.onError(err);
        },
      });
  }

  /**
   * Wire inbound ingestion → the {@link WindowSink} → the session. Idempotent:
   * a second call is a no-op. Throws if the underlying MCP client is not
   * connected (`startIngestion` requires a live subscription).
   *
   * **Home-pubkey discovery (M5).** If no `homePublicKey` was supplied to
   * the constructor, the bridge attempts to read it from
   * `mcp.surveyMesh().home.publicKey` at start time. On success the
   * §5.4 layer-2 self-echo drop is folded into the ingestion filter. On
   * failure the error is routed through {@link onError} and the bridge
   * falls back to the layer-1-only filter (the M4 behavior) so a startup
   * hiccup does not block ingestion.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    let homePublicKey = this.inputs.homePublicKey;
    if (homePublicKey === undefined) {
      try {
        const survey = await this.inputs.mcp.surveyMesh();
        homePublicKey = survey.home.publicKey;
      } catch (err) {
        // Layer-2 self-echo is a defense-in-depth on top of layer-1; a
        // failed startup survey is not fatal — log and continue with the
        // M4 (layer-1-only) filter.
        if (this.inputs.onError !== undefined) {
          this.inputs.onError(err);
        }
      }
    }
    const filter = createFilter({ homePublicKey });

    this.ingestion = await startIngestion({
      client: this.inputs.mcp,
      clock: this.inputs.clock,
      filter,
      // Share the same EventLog instance with the M3 tool facade
      // (`createTools({ eventLog })`) — the events the agent reads through
      // `get_recent_activity` are the same events the bridge's trigger sees.
      log: this.inputs.eventLog,
      onError: (err) => {
        if (this.inputs.onError !== undefined) this.inputs.onError(err);
      },
      onRelevantEvent: (event) => {
        // Observability hook fires first — a throw here goes through onError
        // and does NOT block the push (logging must never break ingestion).
        if (this.inputs.onInboundEvent !== undefined) {
          try {
            this.inputs.onInboundEvent(event);
          } catch (err) {
            if (this.inputs.onError !== undefined) this.inputs.onError(err);
          }
        }
        // Synchronous push — the sink itself decides whether/when to fire a
        // turn (M4: immediately; M5: per-thread debounce). The push must not
        // back-pressure ingestion, so the bridge does not await it.
        try {
          this.sink.push(event);
        } catch (err) {
          if (this.inputs.onError !== undefined) this.inputs.onError(err);
        }
      },
    });

    // M6: arm the scheduled-check cadence **after** ingestion is up. A
    // pre-ingestion tick would have nothing in the event log for the agent
    // to review, and ordering start() ⇒ supervisor.start() keeps the inbound
    // and outbound axes' boot sequence symmetric (ingestion subscribes
    // first; the supervisor arms its timer after).
    if (this.inputs.supervisor !== undefined) {
      try {
        this.inputs.supervisor.start();
      } catch (err) {
        if (this.inputs.onError !== undefined) this.inputs.onError(err);
      }
    }
  }

  /**
   * Tear ingestion down and let the sink quiesce. Idempotent. Does **not**
   * close the {@link MeshcoreMcpClient} or the {@link AgentSession} — those
   * are owned by the caller (the entrypoint in prod; the test in offline
   * scenarios) so the bridge can be re-started or replaced without
   * disposing of dependencies the caller may want to keep.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    // M6: cancel the scheduled-check cadence **before** draining the sink so
    // a tick cannot dispatch a new autonomous turn onto the chain we are
    // about to flush. An in-flight autonomous turn already on the chain is
    // not interrupted — it resolves through `sink.flush()` along with any
    // coalesced window's turn.
    if (this.inputs.supervisor !== undefined) {
      try {
        this.inputs.supervisor.stop();
      } catch (err) {
        if (this.inputs.onError !== undefined) this.inputs.onError(err);
      }
    }

    if (this.ingestion !== undefined) {
      await this.ingestion.stop();
      this.ingestion = undefined;
    }
    // Let any in-flight turn settle before resolving — quiescent on return.
    await this.sink.flush().catch((err: unknown) => {
      if (this.inputs.onError !== undefined) this.inputs.onError(err);
    });
  }

  /**
   * Resolve when the sink is quiescent w.r.t. every event pushed so far —
   * what the bridge's tests await between `harness.advance(...)` and the
   * downstream assertions.
   */
  async flush(): Promise<void> {
    await this.sink.flush();
  }

  /**
   * Record the {@link TurnOutcome} the M3 `report_outcome` executor (or a
   * runner's out-of-band capture) just produced. M4 keeps this as a simple
   * "last seen" reference for diagnostics; M5 extends it for refractory /
   * audit. The shape stays the same.
   *
   * Defined as a bound arrow so a caller can hand `bridge.recordOutcome`
   * directly into `createTools({ recordOutcome })` without re-binding.
   */
  recordOutcome = (outcome: TurnOutcome): void => {
    this.lastSeenOutcome = outcome;
  };

  /** The last outcome the bridge observed, or `null` if no turn has ended. */
  get lastOutcome(): TurnOutcome | null {
    return this.lastSeenOutcome;
  }

  /**
   * Build a {@link BridgeRecorder} — the chicken-and-egg helper for the M3
   * `recordOutcome` callback (see {@link BridgeInputs}'s docstring). The
   * caller passes the returned `recordOutcome` into
   * `createTools(...)` *before* constructing the bridge, then calls
   * `attach(bridge)` once the bridge is built. Any outcomes recorded before
   * `attach` are buffered and replayed through `bridge.recordOutcome` on
   * attach, so a turn that completes between `createTools` and `attach` is
   * never lost.
   */
  static createRecorder(): BridgeRecorder {
    const pending: TurnOutcome[] = [];
    let attached: Bridge | undefined;
    return {
      recordOutcome: (outcome: TurnOutcome): void => {
        if (attached !== undefined) {
          attached.recordOutcome(outcome);
        } else {
          pending.push(outcome);
        }
      },
      attach: (bridge: Bridge): void => {
        attached = bridge;
        while (pending.length > 0) {
          const outcome = pending.shift();
          if (outcome !== undefined) bridge.recordOutcome(outcome);
        }
      },
    };
  }
}

/**
 * Build the per-event {@link TurnContext} per the M4 brief. The bridge owns
 * this shape: a `channel` event keeps its `channelIdx` (the §8 admin gate
 * keys on it from M8); a `contact` event resolves the `sender` to the
 * `contactKey`. `decryptVerified` is preserved verbatim — at the filter
 * survivors it is `true`, but the field is part of the §8 gate's contract.
 */
export function buildContextFromEvent(event: TrafficEvent): TurnContext {
  if (event.kind === "channel") {
    return {
      kind: "channel",
      channelIdx: event.channelIdx,
      decryptVerified: event.decryptVerified,
    };
  }
  if (event.kind === "contact") {
    return {
      kind: "contact",
      contactKey: event.sender,
      decryptVerified: event.decryptVerified,
    };
  }
  // The filter is supposed to only let `contact`/`channel` through. If
  // something else slips by, fall back to autonomous — the §8 gate treats
  // autonomous-authority as the safest default for an off-axis trigger.
  return { kind: "autonomous" };
}

/**
 * Render the `userMessage` text for a **single** event the bridge delivers
 * to the session. PRD §5.2 (provenance tags): a single header line of
 * structured tags, then the decoded text on the next line. Compact, stable,
 * agent-friendly — and the tag prefix is cache-stable across turns (PRD §13
 * cost lever #3).
 *
 * Two example outputs the bridge actually emits (verbatim from a sim run):
 *
 *   `dm from=48ca08d82f9f at=1000 verified=true\nis the home node ok?`
 *
 *   `channel #3 at=1500 verified=true\nweather check`
 *
 * Missing optional fields are simply omitted — never synthesized.
 */
export function formatUserMessage(event: TrafficEvent): string {
  const tags: string[] = [];
  if (event.kind === "channel") {
    tags.push(
      `channel${event.channelIdx !== undefined ? ` #${event.channelIdx}` : ""}`,
    );
  } else if (event.kind === "contact") {
    tags.push("dm");
  } else {
    tags.push(event.kind);
  }
  if (event.sender !== undefined) tags.push(`from=${event.sender}`);
  tags.push(`at=${event.at}`);
  tags.push(`verified=${event.decryptVerified}`);
  if (event.rssi !== undefined) tags.push(`rssi=${event.rssi}`);
  if (event.snr !== undefined) tags.push(`snr=${event.snr}`);

  const header = tags.join(" ");
  const body = event.text ?? "";
  return body === "" ? header : `${header}\n${body}`;
}

/**
 * Render a **coalesced window** (one or more events) as a single
 * userMessage. M5 PRD §5.2: each message tagged with its provenance, and
 * the agent is told upfront that messages may not be in arrival order
 * (`window` count header).
 *
 * For a single-event non-ambient window the output is identical to
 * {@link formatUserMessage} (so single-event windows look the same as M4's
 * trivial sink output, keeping the prompt cache warm for the common case).
 * Multi-event windows prepend a one-line `window events=N` header so the
 * agent knows it's looking at a coalesced burst.
 *
 * When `ctx?.ambient === true`, the formatter switches to the **ambient
 * window** shape: an `ambient window events=N` header so the agent knows
 * no one addressed it directly, plus per-event `at=<Nm-ago>` relative
 * timestamps anchored at `nowMs`. The system prompt's "Ambient channel
 * context" section tells the agent to default to silence on these turns
 * — the batch is for memory / awareness, not for a response.
 */
export function formatUserMessageWindow(
  events: readonly TrafficEvent[],
  ctx?: TurnContext,
  nowMs?: number,
): string {
  const isAmbient = ctx?.ambient === true && nowMs !== undefined;
  if (isAmbient) {
    const parts: string[] = [
      `ambient window events=${events.length} — no message addressed you directly`,
    ];
    for (const e of events) {
      parts.push(formatUserMessageAmbient(e, nowMs));
    }
    return parts.join("\n---\n");
  }
  if (events.length === 1) {
    const only = events[0];
    if (only !== undefined) return formatUserMessage(only);
  }
  const parts: string[] = [`window events=${events.length}`];
  for (const e of events) {
    parts.push(formatUserMessage(e));
  }
  return parts.join("\n---\n");
}

/**
 * Render a single event for an **ambient** window — same tag shape as
 * {@link formatUserMessage} except `at=<absolute>` becomes
 * `at=<Nm-ago>` (relative to `nowMs`). Cheap and stable: the agent
 * compares relative ages to gauge whether something needs follow-up
 * without having to do arithmetic on raw timestamps.
 */
function formatUserMessageAmbient(
  event: TrafficEvent,
  nowMs: number,
): string {
  const tags: string[] = [];
  if (event.kind === "channel") {
    tags.push(
      `channel${event.channelIdx !== undefined ? ` #${event.channelIdx}` : ""}`,
    );
  } else if (event.kind === "contact") {
    tags.push("dm");
  } else {
    tags.push(event.kind);
  }
  if (event.sender !== undefined) tags.push(`from=${event.sender}`);
  tags.push(`at=${formatRelativeTime(nowMs - event.at)}`);
  tags.push(`verified=${event.decryptVerified}`);
  if (event.rssi !== undefined) tags.push(`rssi=${event.rssi}`);
  if (event.snr !== undefined) tags.push(`snr=${event.snr}`);

  const header = tags.join(" ");
  const body = event.text ?? "";
  return body === "" ? header : `${header}\n${body}`;
}

/**
 * Compact, human-readable age for an ambient-window event. Coarse units
 * deliberately — the agent doesn't need millisecond precision; "4m-ago"
 * is more useful than "243567ms-ago". Buckets:
 *
 * - `< 0`  ⇒ `"now"` (clock skew on event.at vs nowMs; defensive).
 * - `< 60s` ⇒ `"<Ns-ago>"`.
 * - `< 60m` ⇒ `"<Nm-ago>"`.
 * - `< 24h` ⇒ `"<Nh-ago>"`.
 * - else   ⇒ `"<Nd-ago>"`.
 *
 * Returned values contain no whitespace so the surrounding `at=<value>`
 * tag stays parseable as one token.
 */
export function formatRelativeTime(deltaMs: number): string {
  if (deltaMs <= 0) return "now";
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 60) return `${seconds}s-ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m-ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h-ago`;
  const days = Math.floor(hours / 24);
  return `${days}d-ago`;
}

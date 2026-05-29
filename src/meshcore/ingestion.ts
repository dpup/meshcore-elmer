/**
 * Inbound ingestion — the small coordinator wiring the M1 pipeline together
 * (PRD §4.1 steps 1–3; plan §7 "M1", deliverable 4).
 *
 * It composes the three M1 pieces into the one inbound path:
 *
 * ```
 *   meshcore://traffic/live  (notify-then-pull, deduped by id — mcp-client.ts)
 *        │  new TrafficEvent[]
 *        ▼
 *   relevance filter         (fixed rules, no LLM — filter.ts)
 *        │  the verified contact/channel survivors, direction:"in"
 *        ▼
 *   event log                (rolling, bounded, dedupe-safe, on the Clock — eventlog.ts)
 * ```
 *
 * **M1 stops at the event log.** No coalescer, no agent, no policy — those are
 * M5/M2/M4+. The coordinator's whole job here is to subscribe, route each pulled
 * batch through the filter, and record the survivors. M3's `get_recent_activity`
 * reads the same {@link EventLog}; M4/M5 will tap the relevant stream (the filter
 * survivors) to feed the coalescer/agent — so this is the seam they extend, not
 * replace.
 *
 * **M4 extension.** M4 needed the bridge to see each filter survivor as it
 * arrives (so it can drive a trivial 1:1 turn trigger; the real coalescer is
 * M5). The chosen approach is **(b)**: extend `startIngestion` with an
 * optional {@link IngestionOptions.onRelevantEvent} tap, fired after each
 * survivor is appended to the {@link EventLog} (per event, not per batch).
 * (a) — consuming the pipeline and tapping a separate listener — would have
 * required either a second subscribe or replumbing the subscription routing.
 * The tap is post-`record` so the bridge sees the same ordering the
 * event-log holds, and the dedupe set is the single arbiter (no re-dedupe in
 * the bridge). Tap errors are isolated through `onError` so one bad listener
 * cannot tear down ingestion.
 *
 * Time is the injected `Clock` throughout (the {@link EventLog}'s), never
 * `Date.now()` (plan §4, §5). The client's notify-then-pull dedupe is by `id`,
 * and the event log dedupes by `id` again — belt-and-braces, so an overlapping
 * pull or a re-delivered notification can never double-record (plan §7 "Dedupe").
 */

import type { Clock, TrafficEvent } from "@dpup/meshcore-mcp";

import { createFilter, filterRelevant } from "./filter.js";
import type { ConfiguredFilter } from "./filter.js";
import { EventLog } from "./eventlog.js";
import type { EventLogOptions } from "./eventlog.js";
import type {
  MeshcoreMcpClient,
  TrafficSubscription,
} from "./mcp-client.js";

/** Options for {@link startIngestion}. */
export interface IngestionOptions {
  /** The connected MCP client of `meshcore-mcp` (the live-traffic source). */
  client: MeshcoreMcpClient;
  /** The injected clock the {@link EventLog} stamps/queries on (PRD §9.1). */
  clock: Clock;
  /**
   * Optional **existing** {@link EventLog} instance to record into — the M4
   * seam (plan §7 "M4"). The bridge constructs the log itself so the M3 tool
   * facade (`createTools({ eventLog })`) and the ingestion path share **one**
   * instance: the same events the agent reads through `get_recent_activity`
   * are the same events the bridge's turn trigger sees. M1 callers omit
   * this and `startIngestion` constructs a fresh log.
   */
  log?: EventLog;
  /** Optional {@link EventLog} tuning (e.g. `capacity`) — used only when {@link log} is omitted. */
  eventLog?: EventLogOptions;
  /**
   * Optional hook for ingestion errors (a failed pull or a downstream throw),
   * surfaced from the subscription's error path. Logging is wired by the caller
   * (the bridge / entrypoint) so this module stays I/O-free.
   */
  onError?: (err: unknown) => void;
  /**
   * Optional per-event tap fired **after** each survivor of the relevance
   * filter is appended to the {@link EventLog} (in arrival order, deduped at
   * the client). This is the seam M4's bridge taps to drive its turn trigger
   * (a trivial 1:1 at M4; the real coalescer at M5) without re-implementing
   * the subscribe / dedupe / filter pipeline. M1 callers ignore it.
   *
   * Exceptions thrown from this callback are routed through `onError` and do
   * not tear down the subscription — the next event still flows.
   */
  onRelevantEvent?: (event: TrafficEvent) => void | Promise<void>;
  /**
   * Optional **pre-built** filter — the M5 seam (plan §7 "M5"; PRD §5.4
   * layer 2). The bridge constructs this with the home public key (discovered
   * at startup via `surveyMesh()`) folded in so layer-2 self-echo drops at
   * ingest. When absent, the legacy pure-structural {@link filterRelevant}
   * is used (M1's contract).
   */
  filter?: ConfiguredFilter;
}

/** The running ingestion pipeline plus its handles (returned by {@link startIngestion}). */
export interface Ingestion {
  /**
   * The event log holding the relevant, deduped, arrival-ordered events. Read by
   * `get_recent_activity` (M3) and the window provenance (M5).
   */
  eventLog: EventLog;
  /** Stop ingestion: unsubscribe live traffic and quiesce the pipeline. */
  stop(): Promise<void>;
}

/**
 * Start inbound ingestion against a **connected** {@link MeshcoreMcpClient}.
 *
 * Subscribes to live traffic and, on each pulled batch (already deduped by `id`
 * at the client), filters to the relevant verified contact/channel events and
 * records them into a fresh {@link EventLog} in arrival order. Returns the log
 * (for the M3 read tool) and a {@link Ingestion.stop} that tears the subscription
 * down cleanly.
 *
 * @throws If the client is not connected (it delegates to `subscribeTraffic`,
 *   which requires a live connection).
 */
export async function startIngestion(
  opts: IngestionOptions,
): Promise<Ingestion> {
  const eventLog = opts.log ?? new EventLog(opts.clock, opts.eventLog);

  const onRelevantEvent = opts.onRelevantEvent;
  const onError = opts.onError;
  // M5: if a configured filter is supplied (with the home pubkey folded in),
  // use it; otherwise fall back to the pure-structural M1 filter so existing
  // callers keep their contract.
  const filter = opts.filter ?? createFilter();
  // `filterRelevant` is still referenced indirectly (re-exported via the
  // ConfiguredFilter default), so we keep the import alive for the M1 unit
  // surface even when ingestion takes a custom filter.
  void filterRelevant;

  const subscription: TrafficSubscription = await opts.client.subscribeTraffic(
    async (events) => {
      for (const event of filter.filter(events)) {
        eventLog.record(event);
        if (onRelevantEvent !== undefined) {
          // Isolate the tap so one bad listener never tears down ingestion.
          // The bridge (M4+) uses this seam to drive its turn trigger; an
          // upstream failure there must not stop subsequent events flowing.
          try {
            await onRelevantEvent(event);
          } catch (err) {
            if (onError !== undefined) onError(err);
          }
        }
      }
    },
    opts.onError,
  );

  let stopped = false;
  return {
    eventLog,
    stop: async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      await subscription.close();
    },
  };
}

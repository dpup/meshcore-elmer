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
 * Time is the injected `Clock` throughout (the {@link EventLog}'s), never
 * `Date.now()` (plan §4, §5). The client's notify-then-pull dedupe is by `id`,
 * and the event log dedupes by `id` again — belt-and-braces, so an overlapping
 * pull or a re-delivered notification can never double-record (plan §7 "Dedupe").
 */

import type { Clock } from "@dpup/meshcore-mcp";

import { filterRelevant } from "./filter.js";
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
  /** Optional {@link EventLog} tuning (e.g. `capacity`). */
  eventLog?: EventLogOptions;
  /**
   * Optional hook for ingestion errors (a failed pull or a downstream throw),
   * surfaced from the subscription's error path. Logging is wired by the caller
   * (the bridge / entrypoint) so this module stays I/O-free.
   */
  onError?: (err: unknown) => void;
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
  const eventLog = new EventLog(opts.clock, opts.eventLog);

  const subscription: TrafficSubscription = await opts.client.subscribeTraffic(
    (events) => {
      for (const event of filterRelevant(events)) {
        eventLog.record(event);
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

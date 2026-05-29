/**
 * The event log — a rolling, bounded record of the **relevant** mesh traffic the
 * bridge has observed, with each event's immutable provenance preserved (PRD
 * §4.1 step 3, §7 "the event log"; plan §7 "M1").
 *
 * It is fed by the live-traffic ingestion path (the filter's survivors; §4.1) and
 * exists to serve two later consumers: `get_recent_activity` (the agent-facing
 * read tool, M3) and the provenance tags on coalesced windows (§5.2). M1 only
 * needs it to **retain** relevant {@link TrafficEvent}s — deduped by `id`, in
 * arrival order, bounded, and queryable `since` a clock instant.
 *
 * **Provenance is immutable.** An event's `id`, `sender`, `channelIdx`, `kind`,
 * `decryptVerified`, RSSI/SNR and `at` are the load-bearing fields for the
 * coalesced-window tags (§5.2), self-echo suppression (§5.4), and the admin gate
 * (§8). The log never mutates a stored event and hands out **defensive copies** on
 * read, so a consumer cannot corrupt the record (PRD §7 "immutable provenance").
 *
 * **Time comes from the injected `Clock`.** Queries are by the same injected-clock
 * `at` stamp `meshcore-mcp` writes onto each event (`SystemClock` in prod,
 * `SimClock` in tests) — never `Date.now()` (plan §4, §5, §6). The log itself does
 * not stamp events (they arrive pre-stamped from the device layer); it takes the
 * clock so {@link EventLog.since} can resolve a relative window against the same
 * time domain a future caller will use, keeping the seam consistent for M3.
 */

import type { Clock } from "@dpup/meshcore-mcp";
import type { TrafficEvent } from "@dpup/meshcore-mcp";

/**
 * Default maximum retained events. Generous — the agent's `get_recent_activity`
 * reads a recent window, and `meshcore-mcp`'s own buffer caps at 500; matching
 * that keeps the two layers' horizons aligned without unbounded growth.
 */
export const DEFAULT_EVENTLOG_CAPACITY = 500;

/** Options for {@link EventLog}. */
export interface EventLogOptions {
  /**
   * Maximum retained events (default {@link DEFAULT_EVENTLOG_CAPACITY}). Once
   * full, each append evicts the oldest. Must be a positive integer.
   */
  capacity?: number;
}

/**
 * A bounded, dedupe-safe, arrival-ordered log of relevant {@link TrafficEvent}s.
 *
 * Append with {@link record} (idempotent by `id`); read with {@link recent} /
 * {@link since}. Holds at most `capacity` events, evicting oldest-first.
 *
 * @example
 * ```ts
 * const log = new EventLog(clock);
 * log.record(evt);          // append (no-op if evt.id already present)
 * log.recent();             // every retained event, oldest→newest (copies)
 * log.since(clock.now() - 60_000); // events with at >= cutoff
 * ```
 */
export class EventLog {
  /** The injected clock — the time domain {@link since} windows resolve against. */
  private readonly clock: Clock;
  /** Maximum retained events. */
  private readonly capacity: number;
  /** Retained events, oldest first (arrival order). */
  private readonly events: TrafficEvent[] = [];
  /** Ids currently retained — the O(1) dedupe set kept in sync with {@link events}. */
  private readonly seen = new Set<string>();

  /**
   * @param clock - The injected {@link Clock} (PRD §9.1; `SystemClock` in prod,
   *   `SimClock` in tests). Used by {@link now} and to keep {@link since} queries
   *   in the same time domain as the events' `at` stamps.
   * @param opts - Optional {@link EventLogOptions}.
   */
  constructor(clock: Clock, opts: EventLogOptions = {}) {
    const capacity = opts.capacity ?? DEFAULT_EVENTLOG_CAPACITY;
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(
        `EventLog capacity must be a positive integer, got ${capacity}.`,
      );
    }
    this.clock = clock;
    this.capacity = capacity;
  }

  /**
   * Append `event`, preserving arrival order — **idempotent by `id`**. A second
   * record of an already-retained `id` is a no-op, so overlapping pulls from the
   * notify-then-pull cursor (§4.1) never double-record an event. Returns `true`
   * if the event was newly recorded, `false` if it was a dedupe no-op.
   *
   * The stored value is a shallow copy of the event's own enumerable fields, so a
   * later mutation of the caller's object cannot reach into the log (PRD §7
   * "immutable provenance"). Once at capacity, the oldest event is evicted.
   */
  record(event: TrafficEvent): boolean {
    if (this.seen.has(event.id)) return false;
    this.events.push({ ...event });
    this.seen.add(event.id);
    if (this.events.length > this.capacity) {
      const evicted = this.events.shift();
      if (evicted !== undefined) this.seen.delete(evicted.id);
    }
    return true;
  }

  /**
   * Every retained event, oldest→newest — a fresh array of defensive copies the
   * caller may mutate freely without touching the log.
   */
  recent(): TrafficEvent[] {
    return this.events.map((e) => ({ ...e }));
  }

  /**
   * Events observed at or after `t` (`at >= t`), oldest→newest, as defensive
   * copies. The cutoff is compared against each event's injected-clock `at`
   * stamp — the same time domain {@link now} reports — never wall-clock time.
   */
  since(t: number): TrafficEvent[] {
    const out: TrafficEvent[] = [];
    for (const e of this.events) {
      if (e.at >= t) out.push({ ...e });
    }
    return out;
  }

  /** The number of events currently retained. */
  get size(): number {
    return this.events.length;
  }

  /**
   * The injected clock's current time (ms). Exposed so a caller can compute a
   * relative window (`now() - 60_000`) in the log's own time domain rather than
   * reaching for `Date.now()` (plan §5).
   */
  now(): number {
    return this.clock.now();
  }
}

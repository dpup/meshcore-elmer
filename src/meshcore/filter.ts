/**
 * The relevance filter — fixed rules, **no LLM** (PRD §4.1 step 2, plan §7 "M1").
 *
 * The first cut of the inbound pipeline: every {@link TrafficEvent} the bridge
 * pulls from `meshcore-mcp` passes through here before it reaches the event log
 * (and, in later milestones, the coalescer and the agent). The decision is purely
 * **structural** — it keys off the event's provenance (`kind`, `direction`,
 * `decryptVerified`), never its content — so it is a pure, total function over a
 * `TrafficEvent` and is exhaustively unit-testable (plan §7 "Filter unit test").
 *
 * The rules, for M1 (PRD §4.1 step 2; plan §6.5 / §6.6):
 *
 * - **Keep** decrypt-verified `contact` and `channel` messages arriving inbound —
 *   the real human traffic the agent might answer.
 * - **Drop** `advert` / `raw` / `channelData` — routine mesh noise (adverts,
 *   RX-log datagrams, undecodable channel bytes) that never warrants the agent.
 * - **Drop** any `direction: "out"` event — the bridge records its own
 *   transmissions in the same stream, and replaying them to the agent would be a
 *   self-echo feedback loop (PRD §5.4, **layer 1** of two).
 *
 * **Scope (M1).** This is only the `direction: "out"` self-echo layer. The §5.4
 * *second* layer — dropping events whose `sender` prefix-matches the home node's
 * own public key — is **M5**, and is deliberately **not** built here: M1 has no
 * home-key to match against (it is read at startup in a later milestone) and the
 * sim cannot emit an outbound event without a send (the M4 path). Keeping this
 * function home-key-free keeps it a pure structural predicate.
 */

import type { TrafficEvent, TrafficKind } from "@dpup/meshcore-mcp";

/**
 * The traffic kinds the filter keeps — the decrypt-verified human-message paths
 * (PRD §4.1 step 2). Everything else (`advert` / `raw` / `channelData`) is
 * structural noise and dropped.
 */
const RELEVANT_KINDS: ReadonlySet<TrafficKind> = new Set<TrafficKind>([
  "contact",
  "channel",
]);

/**
 * Decide whether a single {@link TrafficEvent} is relevant to the agent — the
 * fixed-rule (no-LLM) relevance predicate (PRD §4.1 step 2).
 *
 * Relevant **iff** all of:
 * 1. `kind` is `contact` or `channel` (the human-message paths);
 * 2. `decryptVerified` is `true` (the device held the key and decoded it —
 *    structurally true only for `contact`/`channel`, but asserted here so an
 *    unverified event can never slip through on `kind` alone); and
 * 3. `direction` is not `"out"` (not one of our own transmissions — the §5.4
 *    self-echo layer-1 drop). An absent `direction` is treated as inbound, since
 *    `meshcore-mcp` defaults received traffic to `"in"`.
 *
 * Pure and total: same event ⇒ same answer, no side effects, no clock, no I/O.
 */
export function isRelevant(event: TrafficEvent): boolean {
  if (event.direction === "out") return false;
  if (!event.decryptVerified) return false;
  return RELEVANT_KINDS.has(event.kind);
}

/**
 * Filter a batch of events to the relevant ones, preserving input order — a thin
 * convenience over {@link isRelevant} for the ingestion path, which pulls events
 * in arrival order and forwards only the relevant ones to the event log.
 */
export function filterRelevant(events: readonly TrafficEvent[]): TrafficEvent[] {
  return events.filter(isRelevant);
}

/**
 * The relevance filter — fixed rules, **no LLM** (PRD §4.1 step 2, plan §7 "M1"
 * + §7 "M5" — layer-2 self-echo).
 *
 * Every {@link TrafficEvent} the bridge pulls from `meshcore-mcp` passes
 * through here before it reaches the event log (and, in later milestones, the
 * coalescer and the agent). The decision is purely **structural** — it keys
 * off the event's provenance (`kind`, `direction`, `decryptVerified`,
 * `sender`), never its content — so it is a pure, total function over a
 * `TrafficEvent` and is exhaustively unit-testable (plan §7 "Filter unit test").
 *
 * The rules:
 *
 * - **Keep** decrypt-verified `contact` and `channel` messages arriving inbound —
 *   the real human traffic the agent might answer.
 * - **Drop** `advert` / `raw` / `channelData` — routine mesh noise (adverts,
 *   RX-log datagrams, undecodable channel bytes) that never warrants the agent.
 * - **Drop** any `direction: "out"` event — the bridge records its own
 *   transmissions in the same stream, and replaying them to the agent would be a
 *   self-echo feedback loop (PRD §5.4, **layer 1** of two).
 * - **Drop** any event whose `sender` is a hex prefix of the home node's
 *   public key (case-insensitive — PRD §5.4 **layer 2**, M5). `sender` may
 *   arrive as a `pubKeyPrefix` rather than the full `publicKey` (PRD §9.2),
 *   so the match is one-directional: every "home" event's sender will be a
 *   prefix of the full key, and only home events will be (per-node keys
 *   diverge in the first few bytes).
 *
 * The home key is **injected at construction** via {@link createFilter}: the
 * bridge discovers it once at `start()` via `mcp.surveyMesh().home.publicKey`,
 * caches it, and hands it to the filter. The legacy `isRelevant` / `filterRelevant`
 * exports stay home-key-free for M1's pure structural callers (and as the
 * legacy unit-test surface); the M5 layer-2 drop is composed on top.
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
  if (!RELEVANT_KINDS.has(event.kind)) return false;
  if (isLikelyAdminWireReply(event)) return false;
  return true;
}

/**
 * Detect wire-protocol admin-reply shapes that leak into the inbound
 * contact stream. When the bridge runs an `admin` command against a
 * remote node, the device sends a short text reply back over the mesh
 * (`"OK"` on success, `"ERR: …"` on a device-side refusal). The
 * companion protocol delivers that reply as the admin tool's structured
 * result (good), but also emits it as a normal inbound `contact` event
 * (bad — it then looks like a regular DM, fires a coalesced turn, and
 * the agent reasons over it as if a human just texted "OK").
 *
 * Filtering by content shape: a contact event whose text is **exactly**
 * `OK` (case-insensitive, trimmed) or **starts with** `ERR:` is dropped
 * here, before the bridge ingestion forwards it to the event log /
 * coalescer. The cost of a false positive is bounded — humans rarely
 * DM a bot with a bare-`"OK"` token, and `ERR:` is firmly wire-shaped.
 * The cost of a false negative was observed in production (an admin
 * `OK` triggered a spurious turn that ended up with the agent
 * mis-sending a duplicate confirmation to the original operator).
 *
 * Stateless on purpose — correlating against a recent admin command's
 * target node would require a name⇄pubkey resolution + a TTL store,
 * which the content-shape filter avoids entirely.
 */
function isLikelyAdminWireReply(event: TrafficEvent): boolean {
  if (event.kind !== "contact") return false;
  const text = event.text;
  if (text === undefined) return false;
  const trimmed = text.trim();
  if (trimmed === "") return false;
  if (/^ok$/i.test(trimmed)) return true;
  if (/^err:/i.test(trimmed)) return true;
  return false;
}

/**
 * Filter a batch of events to the relevant ones, preserving input order — a thin
 * convenience over {@link isRelevant} for the ingestion path, which pulls events
 * in arrival order and forwards only the relevant ones to the event log.
 */
export function filterRelevant(events: readonly TrafficEvent[]): TrafficEvent[] {
  return events.filter(isRelevant);
}

/**
 * The §5.4 **layer 2** self-echo predicate: an event's `sender` matches the
 * home node's own public key (case-insensitive, hex-prefix).
 *
 * The home key is the full 32-byte (64-hex-character) `publicKey` from
 * `MeshSurvey.home.publicKey`. A traffic event's `sender` may be either the
 * full key or just the leading `pubKeyPrefix` bytes (PRD §9.2). The match is
 * one-directional and case-insensitive: `sender` is a prefix of the home key
 * (lowercased). An empty/whitespace `sender` does not match (defensive — never
 * shadow events with no sender at all).
 *
 * Pure and total: no I/O, no clock; behavior is fully determined by the two
 * inputs.
 */
export function isSelfBySender(
  event: TrafficEvent,
  homePublicKey: string,
): boolean {
  const sender = event.sender;
  if (sender === undefined) return false;
  const senderLc = sender.toLowerCase().trim();
  if (senderLc === "") return false;
  const homeLc = homePublicKey.toLowerCase().trim();
  if (homeLc === "") return false;
  return homeLc.startsWith(senderLc);
}

/**
 * A composed structural predicate: a {@link TrafficEvent} survives iff
 * {@link isRelevant} keeps it AND it is not a §5.4 layer-2 self-echo. The
 * `homePublicKey` is **optional** (undefined ⇒ layer-2 is a no-op) so the
 * filter is usable during the narrow startup window before `surveyMesh()`
 * resolves; the bridge re-creates the filter once the key is known and
 * tightens to the layer-2 path from there.
 */
export function isRelevantWithHome(
  event: TrafficEvent,
  homePublicKey: string | undefined,
): boolean {
  if (!isRelevant(event)) return false;
  if (homePublicKey === undefined) return true;
  return !isSelfBySender(event, homePublicKey);
}

/** Inputs to {@link createFilter}. */
export interface CreateFilterInputs {
  /**
   * The home node's public key as a hex string (the full 64-char key from
   * `MeshSurvey.home.publicKey`). `undefined` ⇒ layer-2 self-echo is a no-op
   * (the M1 callers' contract); the bridge tightens this once
   * `surveyMesh()` resolves at startup.
   */
  homePublicKey?: string;
}

/**
 * A configured filter — `predicate(event)` is the boolean keep/drop call,
 * `filter(batch)` is the batch convenience. Both close over the optional
 * `homePublicKey` so the bridge can swap the filter at startup once the key is
 * discovered without touching the ingestion path.
 */
export interface ConfiguredFilter {
  /** Keep/drop a single event. */
  predicate(event: TrafficEvent): boolean;
  /** Filter a batch, preserving input order. */
  filter(events: readonly TrafficEvent[]): TrafficEvent[];
}

/**
 * Build a configured filter with the optional home public key folded in. M1
 * callers can construct one with no `homePublicKey` for a pure-structural
 * filter; M5 callers (`bridge.ts`) pass the discovered home key for the
 * layer-2 self-echo drop. The returned object closes over the key so
 * downstream code (e.g. the ingestion `filterRelevant` callback) does not
 * need to re-thread it.
 */
export function createFilter(
  inputs: CreateFilterInputs = {},
): ConfiguredFilter {
  const homePublicKey = inputs.homePublicKey;
  const predicate = (event: TrafficEvent): boolean =>
    isRelevantWithHome(event, homePublicKey);
  return {
    predicate,
    filter(events: readonly TrafficEvent[]): TrafficEvent[] {
      return events.filter(predicate);
    },
  };
}

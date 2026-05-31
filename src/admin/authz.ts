/**
 * The §8.4 admin-channel authority gate — turn-context → authority resolution
 * + the policy decision (PRD §8.3 Layer 2, §8.4, §8.6).
 *
 * Two small pure functions:
 *
 * - {@link resolveTurnAuthority} maps a {@link TurnContext} + the resolved
 *   `adminChannelIdx` to one of `"operator"` / `"autonomous"` / `undefined`
 *   (no admin authority). This is the §8.4 algorithm step 3 verbatim — the
 *   bridge's "where did the turn come from?" classifier.
 * - {@link decide} folds that authority against the §8.6 required-authority
 *   value the {@link AdminPolicy} produced into one of `"allow"`, `"confirm"`,
 *   or `"reject"`. This is the §8.6 "meets-or-exceeds" rule.
 *
 * Both functions are **pure**: no I/O, no clock, no audit dependency, no
 * `Confirmer`. The integrating layer (`src/admin/index.ts` —
 * `withAdminAuthz`) calls them in sequence and routes the decision into
 * (a) a permitted call, (b) a confirmation request, or (c) an audited reject.
 *
 * Keeping the gate split this way lets the unit test pin every
 * `(kind × channelIdx × decryptVerified)` resolution and every
 * `(turnAuthority × requiredAuthority)` decision in isolation, without
 * dragging the confirmer, audit, or executor seams in.
 */

import type { Authority } from "../config.js";
import type { TurnContext } from "../agent/session.js";

/**
 * What a §8.4 turn carries for admin purposes (PRD §8.4 extended, see
 * `docs/plans/2026-05-31-trusted-operators.md`):
 *
 * - `"operator"` — the turn comes from a recognized operator. **Two paths**
 *   grant this:
 *
 *   1. **Admin channel** (PRD §8.2 original model): a decrypt-verified
 *      channel post whose `channelIdx` matches the resolved
 *      `adminChannelIdx`. Possession of the channel secret is the
 *      membership credential.
 *   2. **Operator DM**: a decrypt-verified `contact` (DM) whose `sender` /
 *      `contactKey` prefix-matches an entry in the configured
 *      `operatorPubkeys` allowlist. MeshCore DM crypto authenticates the
 *      sender's identity key; the allowlist names which keys are operators.
 *
 *   Either path → `"operator"`. An operator posting on a public channel
 *   does NOT carry operator authority on that turn (PRD §8.3 — operators
 *   speak ops on the ops venues, not in casual traffic).
 *
 * - `"autonomous"` — the turn is a scheduled check (`kind: "autonomous"`).
 *   No triggering message, no operator. Only commands the per-node policy
 *   marks `autonomous` for the relevant tier may run.
 * - `undefined` — anything else: a DM from a non-allowlisted sender, an
 *   admin-channel turn whose `adminChannelIdx` didn't resolve, an
 *   unverified frame on any channel, a public channel post. **No admin
 *   authority.** Every operator-tier command rejects.
 */
export type TurnAuthority = "operator" | "autonomous" | undefined;

/**
 * How a `"operator"` authority was granted — surfaced into the audit
 * record so the audit answers not just "who got authority?" but "via which
 * path?". `undefined` when there is no authority on the turn.
 *
 * `"bootstrap"` is the special system-initiated source: at startup the
 * bridge may write a channel slot (the admin-channel auto-create path,
 * `ELMER_AUTO_CREATE_ADMIN_CHANNEL`) before any turn exists. There is no
 * operator; the action is initiated by the bridge's own configuration.
 * Recorded so the audit log answers "did the bridge mutate the radio
 * itself, or did an operator?" without ambiguity.
 */
export type AuthoritySource =
  | "admin-channel"
  | "operator-dm"
  | "autonomous"
  | "bootstrap"
  | undefined;

/**
 * The combined output of {@link resolveTurnAuthority} — the authority
 * itself plus the path that granted it. Audit always wants both.
 *
 * `matchedPubkey` is set only on the `"operator-dm"` path; it is the
 * (normalized, lowercase) allowlist entry whose prefix matched the
 * sender's `contactKey`. Captured here so the §8.7 audit record can
 * answer "which operator?" after an incident — the bidirectional
 * prefix match is one-to-many in principle, and without the matched
 * entry the audit can't distinguish operator-Alice from operator-Bob.
 */
export interface ResolvedAuthority {
  authority: TurnAuthority;
  source: AuthoritySource;
  matchedPubkey?: string;
}

/**
 * Minimum length we require of an inbound contact's pubkey/prefix before
 * we attempt operator matching. The configured allowlist's per-entry
 * floor is `{12,}` hex (48 bits — the accidental-collision-resistance
 * argument). With bidirectional prefix matching, a *sender* shorter than
 * 12 hex would collapse the effective key space to whatever the device
 * emitted — so we enforce the same floor symmetrically here.
 */
const MIN_OPERATOR_CONTACT_KEY_HEX = 12;

/**
 * The output of {@link decide}: what the integrating wrap should do with
 * this call.
 *
 * - `"allow"` ⇒ dispatch the inner executor immediately.
 * - `"confirm"` ⇒ surface the `Confirmer` request; only on `approved:true`
 *   dispatch the inner executor.
 * - `"reject"` ⇒ return an error-shaped `ToolResult` and never dispatch
 *   the inner executor. The `reason` is surfaced into the agent's content
 *   string and the audit record.
 */
export type GateDecision =
  | { kind: "allow" }
  | { kind: "confirm" }
  | { kind: "reject"; reason: string };

/**
 * Inputs to {@link resolveTurnAuthority} — the two pieces of resolved
 * config the bridge consults to classify a turn.
 */
export interface ResolveTurnAuthorityInputs {
  /**
   * The resolved admin channel slot index, or `undefined` if the channel
   * couldn't be resolved at startup. `undefined` ⇒ the admin-channel path
   * is closed (fail-closed; PRD §8.7).
   */
  adminChannelIdx: number | undefined;
  /**
   * The static operator pubkey allowlist (PRD §8.4 extended). Each entry
   * is a lowercase hex string of the operator's identity public key (or a
   * prefix thereof). DM `contactKey`s prefix-match against this set.
   */
  operatorPubkeys: readonly string[];
}

/**
 * Resolve the turn authority from a {@link TurnContext} and the bridge's
 * configured admin venues (PRD §8.4 extended).
 *
 * The two operator paths (see {@link TurnAuthority}):
 *
 * 1. **Admin channel**: `kind === "channel"`, `channelIdx === adminChannelIdx`,
 *    `decryptVerified === true`. Source: `"admin-channel"`.
 * 2. **Operator DM**: `kind === "contact"`, `decryptVerified === true`,
 *    `contactKey` hex-prefix-matches an entry in `operatorPubkeys`. Source:
 *    `"operator-dm"`. Match is case-insensitive; either side may be the
 *    prefix of the other (the device layer emits `sender` as a hex prefix,
 *    not the full key — same convention self-echo layer 2 uses).
 *
 * **Fail-closed when the admin channel didn't resolve at startup.** An
 * `adminChannelIdx === undefined` short-circuits the admin-channel path;
 * the DM path is independent and still works (the operator allowlist is
 * config, not device state).
 *
 * **Operators on public channels carry no authority.** A turn whose
 * triggering window came from a non-admin channel never resolves to
 * `"operator"`, even if the sender's pubkey is on the allowlist — operators
 * have two structural venues (admin channel post, DM); everywhere else is
 * conversation.
 */
export function resolveTurnAuthority(
  ctx: TurnContext,
  inputs: ResolveTurnAuthorityInputs,
): ResolvedAuthority {
  if (ctx.kind === "autonomous") {
    return { authority: "autonomous", source: "autonomous" };
  }
  if (ctx.kind === "channel") {
    if (inputs.adminChannelIdx === undefined) {
      return { authority: undefined, source: undefined };
    }
    if (ctx.channelIdx !== inputs.adminChannelIdx) {
      return { authority: undefined, source: undefined };
    }
    if (ctx.decryptVerified !== true) {
      return { authority: undefined, source: undefined };
    }
    return { authority: "operator", source: "admin-channel" };
  }
  if (ctx.kind === "contact") {
    if (ctx.decryptVerified !== true) {
      return { authority: undefined, source: undefined };
    }
    if (ctx.contactKey === undefined) {
      return { authority: undefined, source: undefined };
    }
    const senderLc = ctx.contactKey.trim().toLowerCase();
    // Short-sender floor: the bidirectional prefix matcher gives whatever
    // bits the sender carries — a 6-hex sender against a 64-hex allowlist
    // entry would match on only 24 bits. Reject below the same 12-hex
    // collision-resistance floor `parseOperatorPubkeys` enforces on
    // allowlist entries.
    if (senderLc.length < MIN_OPERATOR_CONTACT_KEY_HEX) {
      return { authority: undefined, source: undefined };
    }
    const matched = matchOperatorPubkey(senderLc, inputs.operatorPubkeys);
    if (matched !== undefined) {
      return {
        authority: "operator",
        source: "operator-dm",
        matchedPubkey: matched,
      };
    }
    return { authority: undefined, source: undefined };
  }
  return { authority: undefined, source: undefined };
}

/**
 * Case-insensitive hex-prefix match between a `contactKey` (from
 * `TrafficEvent.sender`, often a `pubKeyPrefix` rather than the full 64-hex
 * pubkey) and the configured operator pubkey allowlist. Either side may be
 * the prefix of the other — what we want is "do they refer to the same
 * identity?".
 *
 * Returns the matched allowlist entry (already normalized — `parseOperatorPubkeys`
 * lowercases + trims) so the audit record can name which operator was
 * recognized, or `undefined` for no match.
 *
 * **Longest-match-wins for ambiguity reduction.** With short allowlist
 * entries (the 12-hex floor — see {@link MIN_OPERATOR_CONTACT_KEY_HEX} and
 * `parseOperatorPubkeys`), bidirectional prefix matching can legitimately
 * hit more than one entry — for example `["abc123def456", "abc123def4567890…"]`
 * (two operators whose keys share a 12-hex prefix, or the same operator
 * listed both as a short prefix and as the full key). We scan the entire
 * allowlist and return the LONGEST matching entry, so the audit record's
 * `matchedPubkey` names the most-specific identity available. When all
 * entries are full 64-hex pubkeys (the recommended config — see the
 * config-load warning in `parseOperatorPubkeys`) this is the unambiguous
 * full key. When entries are short prefixes the audit attribution still
 * MAY be one-of-many in principle — the longest-match heuristic only
 * narrows it; full pubkeys are the only way to fully eliminate it.
 *
 * The caller MUST pre-normalize `senderLc` (lowercase + trim) AND enforce
 * {@link MIN_OPERATOR_CONTACT_KEY_HEX} on its length; both are done at the
 * one caller, `resolveTurnAuthority`.
 */
function matchOperatorPubkey(
  senderLc: string,
  operatorPubkeys: readonly string[],
): string | undefined {
  let best: string | undefined;
  for (const pk of operatorPubkeys) {
    if (pk.startsWith(senderLc) || senderLc.startsWith(pk)) {
      if (best === undefined || pk.length > best.length) {
        best = pk;
      }
    }
  }
  return best;
}

/**
 * Apply the §8.6 "meets-or-exceeds" rule to a `(turnAuthority,
 * requiredAuthority)` pair.
 *
 * The strict ordering (PRD §8.6):
 *
 *  | `requiredAuthority`  | satisfied by `turnAuthority`                 |
 *  |----------------------|-----------------------------------------------|
 *  | `"never"`            | nothing — always rejects                      |
 *  | `"autonomous"`       | `"autonomous"` OR `"operator"`                |
 *  | `"operator"`         | `"operator"` only                             |
 *  | `"operator+confirm"` | `"operator"` only, AND the call is confirmed  |
 *
 * Key non-obvious cases (pinned in `authz.test.ts`):
 *
 * - **autonomous cannot satisfy operator.** An autonomous turn that finds
 *   `required === "operator"` is rejected. The bridge intentionally never
 *   escalates an autonomous turn into operator authority — that would
 *   defeat the channel-as-credential model.
 * - **operator+confirm requires operator AND confirmation.** An autonomous
 *   turn against an `operator+confirm` policy rejects, not confirms — the
 *   confirmer would have no operator to confirm with. (PRD §4.3's approval
 *   is an operator action.)
 * - **A `turnAuthority === undefined` always rejects**, regardless of the
 *   required value. This is what makes the §8.3 Layer-2 boundary fully
 *   tool-enforced: no triggering window from the admin channel → no
 *   admin call.
 */
export function decide(
  turn: TurnAuthority,
  required: Authority,
): GateDecision {
  if (required === "never") {
    return {
      kind: "reject",
      reason: "policy says never for this command's tier on this node",
    };
  }

  if (turn === undefined) {
    return {
      kind: "reject",
      reason:
        "no admin authority: state-changing commands are honored only when " +
        "the triggering window comes from the designated admin channel",
    };
  }

  if (required === "autonomous") {
    // autonomous ⊂ operator — both satisfy.
    return { kind: "allow" };
  }

  if (required === "operator") {
    if (turn === "operator") return { kind: "allow" };
    return {
      kind: "reject",
      reason:
        "policy requires operator authority; this turn carries only " +
        "autonomous authority",
    };
  }

  // required === "operator+confirm"
  if (turn === "operator") return { kind: "confirm" };
  return {
    kind: "reject",
    reason:
      "policy requires operator authority with confirmation; this turn " +
      "carries only autonomous authority",
  };
}

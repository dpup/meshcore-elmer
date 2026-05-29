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
 * What a §8.4 turn carries for admin purposes (PRD §8.4 step 3):
 *
 * - `"operator"` — the turn was triggered on the admin channel, the
 *   triggering frame was decrypt-verified, and `channelIdx` matched the
 *   resolved `adminChannelIdx`. Possession of the channel secret is the
 *   operator credential (PRD §8.2).
 * - `"autonomous"` — the turn is a scheduled check (`kind: "autonomous"`).
 *   No triggering message, no operator. Only commands the per-node policy
 *   marks `autonomous` for the relevant tier may run.
 * - `undefined` — anything else: a DM (`kind: "contact"`), a non-admin
 *   channel, an unverified admin-channel datagram, an admin-channel turn
 *   whose `adminChannelIdx` did not resolve at startup. **No admin
 *   authority.** Every admin command rejects.
 */
export type TurnAuthority = "operator" | "autonomous" | undefined;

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
 * Resolve the §8.4 turn authority from a {@link TurnContext} and the
 * resolved `adminChannelIdx`.
 *
 * Per PRD §8.4 step 3 verbatim:
 *
 * - `ctx.kind === "channel"` AND `ctx.channelIdx === adminChannelIdx` AND
 *   `ctx.decryptVerified === true` ⇒ `"operator"`.
 * - `ctx.kind === "autonomous"` ⇒ `"autonomous"`.
 * - Anything else ⇒ `undefined` (no admin authority).
 *
 * **Fail-closed when the admin channel did not resolve at startup.** PRD
 * §8.7 / plan §6 decision #7: an unresolved `adminChannelIdx` ⇒ operator
 * authority is **never** granted. The caller signals this by passing
 * `adminChannelIdx === undefined`; this function then short-circuits the
 * operator branch and returns `"autonomous"` only for autonomous turns
 * (read-only and autonomous-permitted commands continue working) and
 * `undefined` for everything else.
 */
export function resolveTurnAuthority(
  ctx: TurnContext,
  adminChannelIdx: number | undefined,
): TurnAuthority {
  if (ctx.kind === "autonomous") return "autonomous";
  if (ctx.kind === "channel") {
    if (adminChannelIdx === undefined) return undefined; // fail-closed
    if (ctx.channelIdx !== adminChannelIdx) return undefined;
    if (ctx.decryptVerified !== true) return undefined;
    return "operator";
  }
  // kind === "contact" (a DM) ⇒ never operator (PRD §8.2 — admin channel
  // is the sole locus).
  return undefined;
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

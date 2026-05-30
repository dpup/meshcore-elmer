/**
 * The durable §8.7 audit log — every `admin_command` invocation produces an
 * {@link AdminAuditRecord}, allow or reject.
 *
 * PRD §8.7 verbatim: *"Every admin tool invocation produces a durable audit
 * record: target node, command, tier, authority, turn context (the
 * triggering channel), the agent's stated reasoning, and outcome. Rejections
 * are logged too. If a repeater drops, the audit log must answer 'did the
 * bot do that.'"*
 *
 * ### Secret handling — load-bearing
 *
 * `ADMIN_COMMANDS[command]?.secret === true` marks commands whose params
 * and/or replies carry a credential the device layer must not retain (PRD
 * §8.5: `set-admin-password` is the canonical case). The bridge **must
 * never** write that secret into the audit record:
 *
 * - When a secret command is recorded, {@link AdminAudit.record} replaces
 *   `params` with a fixed redaction marker (`"[redacted: secret command]"`).
 * - When a secret command is recorded, any `resultSummary` text is replaced
 *   with the same marker (the reply for a secret command may echo the value
 *   back; PRD §8.5).
 *
 * This is the **only** place secret redaction happens in M8. The sink
 * receives an already-redacted record; the production stderr sink and the
 * test in-memory sink both see the same redacted view.
 *
 * ### Clock discipline
 *
 * Per PRD §9.1 and the eslint guard: **never `Date.now()`**. The audit log
 * stamps every record via the injected {@link Clock}; tests stamp via the
 * `SimClock`. The audit record's `ts` is the only clock-derived field and
 * is set by the audit sink, not by the caller.
 *
 * ### Production sink
 *
 * The production sink in `src/index.ts` writes one JSON line per record to
 * **stderr** — stdout is reserved for the MCP subprocess's JSON-RPC framing
 * (plan §5). The factory is sink-injected so tests can use an in-memory
 * array.
 */

import type { Clock, RiskTier } from "@dpup/meshcore-mcp";
import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import type { Authority } from "../config.js";
import type { AuthoritySource, TurnAuthority } from "./authz.js";

/**
 * A compact view of the §8.4 turn context preserved on the audit record
 * (PRD §8.7 — "the triggering channel"). Only the fields the §8 gate keys
 * on are retained, so the log scrubs nothing load-bearing while staying
 * compact.
 */
export interface AuditTrigger {
  /** The {@link TurnContext.kind} that opened the turn. */
  kind: "channel" | "contact" | "autonomous";
  /** Present for `kind === "channel"`. */
  channelIdx?: number;
  /** Present for `kind === "contact"`. */
  contactKey?: string;
  /** Whether the triggering frame was decrypt-verified. */
  decryptVerified?: boolean;
}

/**
 * One audit-log record (PRD §8.7). Emitted for every `admin_command`
 * invocation — allow, confirm-approved, confirm-denied, or rejected.
 *
 * The {@link tier} is `"unknown"` only for an unknown command (not in
 * `ADMIN_COMMANDS`); the {@link requiredAuthority} is `"unknown"` for the
 * same reason (a non-allowlisted target leaves it as `"never"` since that
 * is the policy answer).
 *
 * Secret commands have `params` and `resultSummary` replaced with a fixed
 * marker before the sink ever sees the record — see module docstring.
 */
export interface AdminAuditRecord {
  /** Injected-clock ms (never `Date.now()`). Stamped by the sink. */
  ts: number;
  /** The `admin_command` `target_node` input. */
  targetNode: string;
  /** The `admin_command` `command` input. */
  command: string;
  /** Tier from `ADMIN_COMMANDS`, or `"unknown"` for an unknown command. */
  tier: RiskTier | "unknown";
  /**
   * The original `params` shape — **redacted** for secret commands (see
   * module docstring). Undefined when the agent did not pass params.
   */
  params?: unknown;
  /** Resolved §8.4 turn authority — `undefined` ⇒ no admin authority. */
  turnAuthority: TurnAuthority;
  /**
   * How the operator authority was granted (PRD §8.4 extended): the admin
   * channel post, an operator-allowlisted DM, or the autonomous scheduled
   * check. `undefined` ⇒ no authority on this turn (rejected). Lets the
   * audit log answer "did this come from the admin channel or from
   * operator-X's DM?" at a glance.
   */
  authoritySource: AuthoritySource;
  /**
   * The §8.6 required-authority value the policy returned, or `"unknown"`
   * for an unknown command (where the policy was not consulted).
   */
  requiredAuthority: Authority | "unknown";
  /** Which branch of the §8.4 gate the call took. */
  decision: "allow" | "confirm-approved" | "confirm-denied" | "rejected";
  /** Optional one-line justification, set on every reject / denial. */
  rejectReason?: string;
  /** The §8.4 trigger shape, compact. */
  trigger: AuditTrigger;
  /**
   * The agent's stated reasoning, if the integrating layer surfaced one
   * (PRD §8.7 — "the agent's stated reasoning"). M8 may leave this
   * undefined: `admin_command` does not require a reason field on its
   * input schema and the agent's free-form text is not threaded through
   * the executor seam. Kept on the record so a future milestone can plumb
   * it through without reshaping the audit format.
   */
  agentReason?: string;
  /** What actually happened. */
  outcome: "executed" | "rejected" | "denied";
  /**
   * A compact summary of the executor's reply (the M3 `summarizeAdminResult`
   * output, typically). **Redacted** for secret commands (see module
   * docstring). Absent when the call never reached the inner executor.
   */
  resultSummary?: string;
}

/**
 * The audit sink the §8 admin wrap writes through. Implementations are
 * synchronous so the wrap can write the record before returning the tool
 * result without an extra await — the sink is structurally cheap (an
 * in-memory array push or one `process.stderr.write` line).
 */
export interface AdminAudit {
  /** Append one record to the audit log. */
  record(rec: AdminAuditRecord): void;
}

/** Inputs to {@link createAudit}. */
export interface CreateAuditInputs {
  /** Where each record goes — stderr in prod, an in-memory array in tests. */
  sink: (rec: AdminAuditRecord) => void;
  /** The injected clock used to stamp `ts`. */
  clock: Clock;
}

/** The fixed redaction marker for secret commands (PRD §8.5). */
const REDACTED = "[redacted: secret command]";

/**
 * Build an {@link AdminAudit}. The returned object:
 *
 * 1. Stamps the record's `ts` from `inputs.clock.now()` (never wall-clock).
 * 2. If `ADMIN_COMMANDS[command]?.secret === true`, replaces `params` and
 *    `resultSummary` with {@link REDACTED} on the record before it reaches
 *    the sink. The original record the caller passed in is not mutated;
 *    a redacted shallow copy is forwarded.
 * 3. Calls `inputs.sink(redacted)`. Sink throws propagate so a misconfigured
 *    log destination fails loudly rather than swallowing the record.
 *
 * The redaction is keyed on `command`, not on a per-call "did we see a
 * secret?" sniff — the registry is the single source of truth (PRD §8.5)
 * and a future secret-bearing command opt-in is automatic.
 */
export function createAudit(inputs: CreateAuditInputs): AdminAudit {
  return {
    record(rec: AdminAuditRecord): void {
      const def = ADMIN_COMMANDS[rec.command];
      const isSecret = def?.secret === true;
      const redacted: AdminAuditRecord = {
        ...rec,
        ts: inputs.clock.now(),
        params: isSecret && rec.params !== undefined ? REDACTED : rec.params,
        resultSummary:
          isSecret && rec.resultSummary !== undefined
            ? REDACTED
            : rec.resultSummary,
      };
      inputs.sink(redacted);
    },
  };
}

/**
 * The fixed redaction marker, exported so tests can assert on it without
 * re-deriving a magic string.
 */
export const REDACTED_MARKER = REDACTED;

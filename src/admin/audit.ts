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
 * The redaction is **default-deny**: a command not in {@link ADMIN_COMMANDS}
 * (e.g. the bridge-side `join_channel` tool, which carries a 32-hex
 * channel secret in its `params`) has no registry entry to consult, so the
 * sink treats `def === undefined` the same as `def.secret === true` — the
 * safe direction when the alternative is leaking a credential to stderr.
 * Known-safe bridge tools may opt out via {@link KNOWN_NON_SECRET_COMMANDS}.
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
 *
 * `"bootstrap"` is the special system-initiated kind: the bridge writes
 * a channel slot at startup (admin-channel auto-create) before any turn
 * exists. There is no triggering frame and no operator.
 */
export interface AuditTrigger {
  /** The {@link TurnContext.kind} that opened the turn, or `"bootstrap"`. */
  kind: "channel" | "contact" | "autonomous" | "bootstrap";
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
   * For `authoritySource === "operator-dm"` only: the normalized allowlist
   * entry whose prefix matched the sender's `contactKey`. Captured so the
   * §8.7 audit can name *which* operator authorized the action — without
   * this, a stolen-key incident response can't grep the log to ask "what
   * did operator-Alice do?". Absent on every other path.
   */
  matchedPubkey?: string;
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
  /**
   * What actually happened.
   *
   * - `"executed"` — the gate allowed the call AND the inner executor
   *   returned a non-error {@link ToolResult}.
   * - `"error"` — the gate allowed the call but the inner executor's
   *   {@link ToolResult.content} began with `"error:"` (e.g. the M3 facade
   *   caught a transport throw from `meshcore-mcp`). The audit log
   *   distinguishes "the bridge dispatched and the device acted" from
   *   "the bridge dispatched and the device call failed" so operators
   *   grepping `outcome:"executed"` don't conflate successes with failures.
   * - `"rejected"` — the gate rejected the call; inner never ran.
   * - `"denied"` — the §4.3 confirmer (or preview builder) refused;
   *   inner never ran.
   */
  outcome: "executed" | "error" | "rejected" | "denied";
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
 * Bridge-side commands the audit knows are safe to log unredacted — i.e.
 * commands whose `params` and `resultSummary` carry no credential.
 *
 * Two groups:
 *
 * 1. The bridge's own facade tools that the gate intercepts (`admin_command`
 *    itself, which delegates secret-ness to the `ADMIN_COMMANDS` registry
 *    via its `command` field — and the `""` / unknown command names
 *    produced by the reject paths).
 *
 * 2. Home-only `home_admin` actions (PRD §8.5 split) whose `params` are
 *    public — contact pubkeys, channel names, path bytes, boolean flags.
 *    They have no analog in the remote `ADMIN_COMMANDS` registry, so a
 *    name lookup misses; without this opt-out they'd be redacted by
 *    default and the audit log would lose the actual params the
 *    operator wants to see.
 *
 *    **Not** in this list (intentionally redacted):
 *    - `join-channel` — params carry the 32-hex channel secret.
 *
 * Default-deny: any name not in this set AND not in `ADMIN_COMMANDS` has
 * its `params` / `resultSummary` redacted. The list is short and
 * explicit so adding a new bridge-side tool requires an audit decision.
 */
const KNOWN_NON_SECRET_COMMANDS: ReadonlySet<string> = new Set([
  "admin_command",
  "",
  // home-only `home_admin` actions whose params are public (PRD §8.5).
  "join-hashtag-channel",
  "import-contact",
  "remove-contact",
  "share-contact",
  "reset-path",
  "set-auto-add-contacts",
  "set-contact-path",
  "export-contact",
]);

/**
 * Build an {@link AdminAudit}. The returned object:
 *
 * 1. Stamps the record's `ts` from `inputs.clock.now()` (never wall-clock).
 * 2. Decides whether the record's `command` is secret-bearing:
 *    - `ADMIN_COMMANDS[command]?.secret === true` ⇒ secret.
 *    - `command` not in `ADMIN_COMMANDS` AND not in
 *      {@link KNOWN_NON_SECRET_COMMANDS} ⇒ secret (default-deny: a bridge-
 *      side tool not on the opt-out list is assumed to carry credentials
 *      until proven otherwise; see module docstring).
 *    - everything else ⇒ not secret.
 * 3. If secret, replaces `params` and `resultSummary` with {@link REDACTED}
 *    on the record before it reaches the sink. The original record the
 *    caller passed in is not mutated; a redacted shallow copy is forwarded.
 * 4. Calls `inputs.sink(redacted)`. Sink throws propagate so a misconfigured
 *    log destination fails loudly rather than swallowing the record.
 *
 * The registry is the single source of truth for `meshcore-mcp`'s commands
 * (PRD §8.5); the opt-out list above is the single source of truth for
 * bridge-side ones.
 */
export function createAudit(inputs: CreateAuditInputs): AdminAudit {
  return {
    record(rec: AdminAuditRecord): void {
      const def = ADMIN_COMMANDS[rec.command];
      const isSecret =
        def === undefined
          ? !KNOWN_NON_SECRET_COMMANDS.has(rec.command)
          : def.secret === true;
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

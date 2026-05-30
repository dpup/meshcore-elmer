/**
 * The M8 admin authorization wrap — the integrating layer that replaces M7's
 * `withConfirmation` in the production composition (PRD §8; plan §7 "M8";
 * plan §6 decision #2 / #4 / #7).
 *
 * meshcore-elmer is a policy bridge: the agent above and the device layer
 * below both decline to enforce admin authority. M8 owns that enforcement
 * end-to-end at the executor seam, with one layered pipeline:
 *
 * 1. **Tier classify** (`src/admin/commands.ts`). Look up the agent's
 *    `command` in the imported `ADMIN_COMMANDS` registry. An unknown name
 *    is rejected here with an audit record — no `meshcore-mcp` call.
 * 2. **Resolve turn authority** (`src/admin/authz.ts`
 *    `resolveTurnAuthority`). The §8.4 algorithm step 3 verbatim:
 *    decrypt-verified admin-channel turn ⇒ `"operator"`, scheduled check
 *    ⇒ `"autonomous"`, anything else ⇒ `undefined` (no authority).
 * 3. **Policy lookup** (`src/admin/policy.ts` `required`). Per-node, per-
 *    tier required-authority value, with fail-closed defaults: an
 *    unspecified tier or a non-allowlisted target ⇒ `"never"`.
 * 4. **Decide** (`src/admin/authz.ts` `decide`). Fold the resolved
 *    authority against the required value into `allow` / `confirm` /
 *    `reject` — PRD §8.6's meets-or-exceeds rule.
 * 5. **Execute / confirm / reject** — each path writes one
 *    {@link AdminAuditRecord} (PRD §8.7).
 *
 * ### What this replaces from M7
 *
 * M7's {@link withConfirmation} composed a single check — *"does this call
 * need approval?"* — around the executor for home-node `config` /
 * `destructive` admin only. M8 subsumes that gate: every `admin_command`
 * call (home or remote) flows through this wrap, and the wrap **reuses
 * M7's `Confirmer`/`PreviewBuilder`** interfaces for the `confirm` branch
 * — the M7 module stays, but it is no longer in the production chain.
 *
 * Composition order in `src/index.ts` becomes:
 *
 * ```
 *   createTools(...).executor            ← M3 facade (policy-free)
 *     ↓ withAdminAuthz(...)              ← M8: this module
 *       ↓ createCoalescer({ executor })  ← M5: refractory + windows
 * ```
 *
 * The coalescer's internal `wrappedExecutor` (refractory) runs first; if
 * it short-circuits a `send_mesh_message` it never reaches the M8 wrap.
 * The wrap intercepts only `admin_command`; every other tool name passes
 * through to `inner` unchanged.
 *
 * ### Fail-closed
 *
 * Every error path returns an error-shaped `ToolResult` and an audit
 * record. The wrap **never throws** across the boundary (PRD §9.3). A
 * confirmer throw is treated as `confirm-denied` and audited as such; a
 * `previewBuilder` throw is the same. The inner executor is never called
 * on any of these paths.
 *
 * ### `inner` is the M3 facade — `admin_command` is gated, not wrapped
 *
 * The wrap intercepts the call **before** the inner executor and dispatches
 * the inner only on `allow` or `confirm-approved`. So:
 *
 * - On `reject` / `confirm-denied`, the inner executor never sees
 *   `admin_command` and the device layer is never contacted.
 * - On `allow` / `confirm-approved`, the inner executor runs the M3 facade,
 *   which calls `meshcore-mcp`'s `admin` — the established path.
 */

import type { Clock, RiskTier } from "@dpup/meshcore-mcp";

import type {
  ToolExecutor,
  ToolResult,
  TurnContext,
} from "../agent/session.js";
import { TOOL_NAMES } from "../agent/tools.js";
import type {
  Confirmer,
  ConfirmationRequest,
  PreviewBuilder,
} from "../confirm.js";

import { isKnownCommand, tierOf } from "./commands.js";
import { decide, resolveTurnAuthority } from "./authz.js";
import type { GateDecision, TurnAuthority } from "./authz.js";
import type { AdminAudit, AdminAuditRecord, AuditTrigger } from "./audit.js";
import type { AdminPolicy } from "./policy.js";
import type { Authority } from "../config.js";

// ---------------------------------------------------------------------------
// Inputs / wrap
// ---------------------------------------------------------------------------

/** Inputs to {@link withAdminAuthz}. */
export interface WithAdminAuthzInputs {
  /** The §8.6 per-node policy lookup. */
  policy: AdminPolicy;
  /**
   * The resolved admin-channel slot index, or `undefined` when the channel
   * could not be resolved at startup (PRD §8.7 fail-closed). When
   * undefined, operator authority is never granted (read-only and
   * autonomous-permitted commands continue to work via the autonomous
   * authority branch).
   */
  adminChannelIdx: number | undefined;
  /**
   * Operator pubkey allowlist — the second source of operator authority
   * (PRD §8.4 extended; `docs/plans/2026-05-31-trusted-operators.md`). A
   * verified DM whose sender matches an entry here resolves to operator
   * authority, same as a verified admin-channel post. Empty array ⇒ DM
   * path is closed; admin-channel remains the only operator venue.
   */
  operatorPubkeys: readonly string[];
  /**
   * The home node's advertised name (`MeshSurvey.home.name`). Threaded
   * through to the audit record's trigger context and used by the
   * {@link PreviewBuilder} for the home-targeted preview lookup.
   */
  homeNodeName: string;
  /** The §4.3 approval seam (the M7 {@link Confirmer} interface, reused). */
  confirmer: Confirmer;
  /** Build the preview string surfaced to the confirmer (M7 reused). */
  previewBuilder: PreviewBuilder;
  /** The §8.7 audit log. */
  audit: AdminAudit;
  /** The injected clock — passed to the audit sink; never `Date.now()`. */
  clock: Clock;
  /**
   * Diagnostic hook for a confirmer/preview-builder throw or any non-
   * `ToolResult` error path. Errors here MUST NOT tear the bridge down
   * (PRD §3 error isolation) — the wrap converts every internal error
   * into an error-shaped `ToolResult` + an audit record.
   */
  onError?: (err: unknown) => void;
}

/**
 * Compose the M8 admin authorization wrap around an inner {@link
 * ToolExecutor}. Non-`admin_command` calls pass through to `inner`
 * unchanged. `admin_command` calls flow through the 5-step pipeline at the
 * top of this file.
 *
 * The returned executor never throws across the boundary; every error
 * path is encoded as an error-shaped {@link ToolResult} and a
 * corresponding {@link AdminAuditRecord}.
 */
export function withAdminAuthz(
  inner: ToolExecutor,
  inputs: WithAdminAuthzInputs,
): ToolExecutor {
  const resolveOpts = {
    adminChannelIdx: inputs.adminChannelIdx,
    operatorPubkeys: inputs.operatorPubkeys,
  };
  return async (name, input, ctx): Promise<ToolResult> => {
    // Two operator-gated tools at present: admin_command and join_channel.
    // Everything else passes through unchanged. set_node_password joins this
    // list in Phase 2 (see docs/plans/2026-05-31-trusted-operators.md).
    if (name === TOOL_NAMES.JOIN_CHANNEL) {
      return handleJoinChannel(inner, inputs, resolveOpts, input, ctx);
    }
    if (name !== TOOL_NAMES.ADMIN_COMMAND) {
      return inner(name, input, ctx);
    }

    // ---- parse input shape -----------------------------------------------
    const parsed = parseAdminCommandInput(input);
    if (parsed.error !== undefined) {
      const resolved = resolveTurnAuthority(ctx, resolveOpts);
      const rec: AdminAuditRecord = {
        ts: 0, // sink stamps via clock
        targetNode: parsed.targetNode ?? "",
        command: parsed.command ?? "",
        tier: "unknown",
        params: undefined,
        turnAuthority: resolved.authority,
        authoritySource: resolved.source,
        requiredAuthority: "unknown",
        decision: "rejected",
        rejectReason: parsed.error,
        trigger: triggerOf(ctx),
        outcome: "rejected",
      };
      safeAudit(inputs, rec);
      return errorResult(parsed.error);
    }

    const { targetNode, command, params } = parsed;

    // ---- step 1: tier classification (the registry) ----------------------
    if (!isKnownCommand(command)) {
      const reason = `unknown admin command "${command}"`;
      const resolved = resolveTurnAuthority(ctx, resolveOpts);
      const rec: AdminAuditRecord = {
        ts: 0,
        targetNode,
        command,
        tier: "unknown",
        params,
        turnAuthority: resolved.authority,
        authoritySource: resolved.source,
        requiredAuthority: "unknown",
        decision: "rejected",
        rejectReason: reason,
        trigger: triggerOf(ctx),
        outcome: "rejected",
      };
      safeAudit(inputs, rec);
      return errorResult(`admin_command rejected: ${reason}`);
    }

    // tierOf returns RiskTier because isKnownCommand is true. The `?? "read"`
    // is unreachable defense — `tierOf` cannot return undefined here, but
    // the type narrows that way and asserting non-null would be a lie.
    const tier: RiskTier = tierOf(command) ?? "read";

    // ---- step 2: target allowlist ----------------------------------------
    if (!inputs.policy.isAllowlisted(targetNode)) {
      const reason =
        `target "${targetNode}" is not on the admin node allowlist ` +
        `(home is implicit; remote nodes must be configured)`;
      const resolved = resolveTurnAuthority(ctx, resolveOpts);
      const rec: AdminAuditRecord = {
        ts: 0,
        targetNode,
        command,
        tier,
        params,
        turnAuthority: resolved.authority,
        authoritySource: resolved.source,
        requiredAuthority: "never",
        decision: "rejected",
        rejectReason: reason,
        trigger: triggerOf(ctx),
        outcome: "rejected",
      };
      safeAudit(inputs, rec);
      return errorResult(`admin_command rejected: ${reason}`);
    }

    // ---- step 3: resolve turn authority ----------------------------------
    const resolvedAuthority = resolveTurnAuthority(ctx, resolveOpts);
    const turnAuthority: TurnAuthority = resolvedAuthority.authority;

    // ---- step 4: policy lookup -------------------------------------------
    const requiredAuthority: Authority = inputs.policy.required(
      targetNode,
      tier,
    );

    // ---- step 5: decide --------------------------------------------------
    const decision: GateDecision = decide(turnAuthority, requiredAuthority);

    if (decision.kind === "reject") {
      const rec: AdminAuditRecord = {
        ts: 0,
        targetNode,
        command,
        tier,
        params,
        turnAuthority,
        authoritySource: resolvedAuthority.source,
        requiredAuthority,
        decision: "rejected",
        rejectReason: decision.reason,
        trigger: triggerOf(ctx),
        outcome: "rejected",
      };
      safeAudit(inputs, rec);
      return errorResult(`admin_command rejected: ${decision.reason}`);
    }

    if (decision.kind === "confirm") {
      // Build the preview (M7-style). A preview-builder throw is treated
      // as a confirm-denied — the wrap won't fall through to allow.
      let preview: string;
      try {
        preview = inputs.previewBuilder(name, input);
      } catch (err) {
        if (inputs.onError !== undefined) inputs.onError(err);
        const reason =
          `preview synthesis failed — ${describeError(err)}`;
        const rec: AdminAuditRecord = {
          ts: 0,
          targetNode,
          command,
          tier,
          params,
          turnAuthority,
          authoritySource: resolvedAuthority.source,
          requiredAuthority,
          decision: "confirm-denied",
          rejectReason: reason,
          trigger: triggerOf(ctx),
          outcome: "denied",
        };
        safeAudit(inputs, rec);
        return errorResult(`admin_command denied: ${reason}`);
      }

      const req: ConfirmationRequest = {
        toolName: name,
        input,
        ctx,
        preview,
      };

      let approved: boolean;
      let approverReason: string | undefined;
      try {
        const result = await inputs.confirmer(req);
        approved = result.approved;
        approverReason = result.reason;
      } catch (err) {
        // Fail-closed: a confirmer throw must NEVER pass the call through.
        if (inputs.onError !== undefined) inputs.onError(err);
        const reason = `confirmation path failed — ${describeError(err)}`;
        const rec: AdminAuditRecord = {
          ts: 0,
          targetNode,
          command,
          tier,
          params,
          turnAuthority,
          authoritySource: resolvedAuthority.source,
          requiredAuthority,
          decision: "confirm-denied",
          rejectReason: reason,
          trigger: triggerOf(ctx),
          outcome: "denied",
        };
        safeAudit(inputs, rec);
        return errorResult(`admin_command denied: ${reason}`);
      }

      if (!approved) {
        const reason = approverReason ?? "no reason provided";
        const rec: AdminAuditRecord = {
          ts: 0,
          targetNode,
          command,
          tier,
          params,
          turnAuthority,
          authoritySource: resolvedAuthority.source,
          requiredAuthority,
          decision: "confirm-denied",
          rejectReason: reason,
          trigger: triggerOf(ctx),
          outcome: "denied",
        };
        safeAudit(inputs, rec);
        return errorResult(`admin_command denied: ${reason}`);
      }

      // approved: dispatch the inner executor, record executed.
      const result = await inner(name, input, ctx);
      const rec: AdminAuditRecord = {
        ts: 0,
        targetNode,
        command,
        tier,
        params,
        turnAuthority,
        authoritySource: resolvedAuthority.source,
        requiredAuthority,
        decision: "confirm-approved",
        trigger: triggerOf(ctx),
        outcome: "executed",
        resultSummary: result.content,
      };
      safeAudit(inputs, rec);
      return result;
    }

    // decision.kind === "allow"
    const result = await inner(name, input, ctx);
    const rec: AdminAuditRecord = {
      ts: 0,
      targetNode,
      command,
      tier,
      params,
      turnAuthority,
      authoritySource: resolvedAuthority.source,
      requiredAuthority,
      decision: "allow",
      trigger: triggerOf(ctx),
      outcome: "executed",
      resultSummary: result.content,
    };
    safeAudit(inputs, rec);
    return result;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Gate `join_channel` (PRD §8.4 extended). Operator authority is required;
 * autonomous turns and unauthenticated DMs reject. There is no per-node
 * policy table to consult (the action targets the home radio only and is
 * locally reversible via `delete_channel`); a single
 * `requiredAuthority: "operator"` decision drives the gate.
 *
 * Every branch writes one {@link AdminAuditRecord} with `command:
 * "join_channel"`, `tier: "config"`, the resolved
 * {@link AuthoritySource}, and the outcome. The wrap never throws.
 */
async function handleJoinChannel(
  inner: ToolExecutor,
  inputs: WithAdminAuthzInputs,
  resolveOpts: {
    adminChannelIdx: number | undefined;
    operatorPubkeys: readonly string[];
  },
  input: unknown,
  ctx: TurnContext,
): Promise<ToolResult> {
  const resolved = resolveTurnAuthority(ctx, resolveOpts);
  const baseRec = {
    ts: 0 as const,
    targetNode: inputs.homeNodeName,
    command: "join_channel" as const,
    tier: "config" as const,
    turnAuthority: resolved.authority,
    authoritySource: resolved.source,
    requiredAuthority: "operator" as const,
    trigger: triggerOf(ctx),
  };

  if (resolved.authority !== "operator") {
    const reason =
      "join_channel requires operator authority — either a verified " +
      "admin-channel post or a DM from an allowlisted operator";
    safeAudit(inputs, {
      ...baseRec,
      decision: "rejected",
      rejectReason: reason,
      outcome: "rejected",
    });
    return errorResult(`join_channel rejected: ${reason}`);
  }

  const result = await inner(TOOL_NAMES.JOIN_CHANNEL, input, ctx);
  safeAudit(inputs, {
    ...baseRec,
    decision: "allow",
    outcome: "executed",
    resultSummary: result.content,
  });
  return result;
}

/** Parsed `admin_command` input + a one-line error string on a bad shape. */
interface ParsedAdminInput {
  targetNode: string;
  command: string;
  params?: Record<string, unknown>;
  /** Defined ⇒ rejection short-circuit; the other fields are best-effort. */
  error?: string;
}

/**
 * Pull `target_node` / `command` / `params` off the agent's input. The M3
 * facade's parser is stricter (and produces a friendlier error string), but
 * the M8 wrap runs **before** the M3 executor — so we re-validate the
 * structural shape here so a malformed admin call is rejected + audited at
 * the gate, not at the inner facade.
 *
 * `dryRun` is deliberately ignored at this layer: the M3 facade honors it
 * verbatim, and a dryRun admin call still goes through the gate — a preview
 * of a never-allowed command is still a policy violation worth auditing.
 */
function parseAdminCommandInput(input: unknown): ParsedAdminInput {
  if (input === null || typeof input !== "object") {
    return {
      targetNode: "",
      command: "",
      error: "admin_command input must be an object",
    };
  }
  const obj = input as Record<string, unknown>;
  const targetRaw = obj.target_node;
  const commandRaw = obj.command;
  const paramsRaw = obj.params;
  if (typeof targetRaw !== "string" || targetRaw.trim() === "") {
    return {
      targetNode: "",
      command: typeof commandRaw === "string" ? commandRaw.trim() : "",
      error: "admin_command requires a non-empty `target_node`",
    };
  }
  if (typeof commandRaw !== "string" || commandRaw.trim() === "") {
    return {
      targetNode: targetRaw.trim(),
      command: "",
      error: "admin_command requires a non-empty `command`",
    };
  }
  if (
    paramsRaw !== undefined &&
    (typeof paramsRaw !== "object" || paramsRaw === null || Array.isArray(paramsRaw))
  ) {
    return {
      targetNode: targetRaw.trim(),
      command: commandRaw.trim(),
      error: "admin_command `params` must be an object when present",
    };
  }
  return {
    targetNode: targetRaw.trim(),
    command: commandRaw.trim(),
    params: paramsRaw as Record<string, unknown> | undefined,
  };
}

/** The compact §8.4 trigger shape for the audit record. */
function triggerOf(ctx: TurnContext): AuditTrigger {
  const out: AuditTrigger = { kind: ctx.kind };
  if (ctx.channelIdx !== undefined) out.channelIdx = ctx.channelIdx;
  if (ctx.contactKey !== undefined) out.contactKey = ctx.contactKey;
  if (ctx.decryptVerified !== undefined) {
    out.decryptVerified = ctx.decryptVerified;
  }
  return out;
}

/** Build a uniform error-shaped `ToolResult` for every rejection path. */
function errorResult(message: string): ToolResult {
  return { content: `error: ${message}` };
}

/**
 * Call the audit sink, routing any throw through `onError`. An audit-sink
 * throw must not propagate through the executor seam — the worst case for
 * a misconfigured sink is a missing record + a diagnostic, not a torn-down
 * bridge.
 */
function safeAudit(
  inputs: WithAdminAuthzInputs,
  rec: AdminAuditRecord,
): void {
  try {
    inputs.audit.record(rec);
  } catch (err) {
    if (inputs.onError !== undefined) inputs.onError(err);
  }
}

/** Render a caught value as a human string for error / audit text. */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

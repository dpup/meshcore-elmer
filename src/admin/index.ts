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
 * The wrap intercepts the operator-gated tools registered in
 * {@link GATED_TOOL_HANDLERS} (`admin_command`, `join_channel`, and Phase-2
 * `set_node_password`); every other tool name passes through to `inner`
 * unchanged.
 *
 * ### Fail-closed
 *
 * Every error path returns an error-shaped `ToolResult` and an audit
 * record. The wrap **never throws** across the boundary (PRD §9.3). A
 * confirmer throw is treated as `confirm-denied` and audited as such; a
 * `previewBuilder` throw is the same. The inner executor is never called
 * on any of these paths.
 *
 * ### `inner` is the M3 facade — gated tools are intercepted, not wrapped
 *
 * The wrap intercepts the call **before** the inner executor and dispatches
 * the inner only on `allow` or `confirm-approved`. So:
 *
 * - On `reject` / `confirm-denied`, the inner executor never sees the
 *   gated tool call and the device layer is never contacted.
 * - On `allow` / `confirm-approved`, the inner executor runs the M3 facade,
 *   which calls `meshcore-mcp`'s `admin` / `set_channel` — the
 *   established path.
 *
 * The post-dispatch audit distinguishes a real success
 * (`outcome: "executed"`) from a transport failure that the M3 facade
 * error-shaped (`outcome: "error"`, content begins with `"error:"`) so
 * operators grepping `outcome:"executed"` aren't conflating the two.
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
import type {
  GateDecision,
  ResolvedAuthority,
  TurnAuthority,
} from "./authz.js";
import type { AdminAudit, AdminAuditRecord, AuditTrigger } from "./audit.js";
import type { AdminPolicy } from "./policy.js";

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
  /**
   * The admin-command catalogue (one `  • name [tier, scope] — params`
   * line per enumerated command). Appended to the
   * `admin_command rejected: unknown admin command "X"` error so a
   * guess at a wrong name teaches the agent the valid set in the
   * failure response — defense in depth against the prompt-time
   * catalogue (which lives in `admin_command`'s tool description)
   * either drifting or being deprioritized by the agent.
   *
   * Optional so the existing test corpus keeps passing without
   * threading a catalogue through every fixture; absent ⇒ the
   * rejection error is the bare reason, the pre-catalogue behavior.
   * Production wires the same {@link buildAdminCatalogue} result both
   * here and in `createTools`.
   */
  adminCatalogue?: string;
}

/**
 * Compose the M8 admin authorization wrap around an inner {@link
 * ToolExecutor}. Operator-gated tools (`admin_command`, `join_channel` —
 * `set_node_password` in Phase 2) flow through per-tool handlers
 * registered in {@link GATED_TOOL_HANDLERS}; every other tool name passes
 * through to `inner` unchanged.
 *
 * Adding a new operator-gated tool means writing one handler and adding
 * one entry to the registry — no third branch added to a switch.
 *
 * The returned executor never throws across the boundary; every error
 * path is encoded as an error-shaped {@link ToolResult} and a
 * corresponding {@link AdminAuditRecord}.
 */
export function withAdminAuthz(
  inner: ToolExecutor,
  inputs: WithAdminAuthzInputs,
): ToolExecutor {
  const resolveOpts: ResolveOpts = {
    adminChannelIdx: inputs.adminChannelIdx,
    operatorPubkeys: inputs.operatorPubkeys,
  };
  return async (name, input, ctx): Promise<ToolResult> => {
    const handler = GATED_TOOL_HANDLERS.get(name);
    if (handler === undefined) return inner(name, input, ctx);
    return handler({ inner, inputs, resolveOpts, name, input, ctx });
  };
}

// ---------------------------------------------------------------------------
// Per-tool gated handlers — registered in GATED_TOOL_HANDLERS below. Each
// handler owns its own audit-record shape and decides the flow (parse →
// authority → policy → decide → confirm? → dispatch); the shared helpers
// (resolveTurnAuthority, decide, confirm wrap, outcome derivation) keep
// the wiring uniform across handlers.
// ---------------------------------------------------------------------------

type ResolveOpts = {
  adminChannelIdx: number | undefined;
  operatorPubkeys: readonly string[];
};

interface GateCtx {
  inner: ToolExecutor;
  inputs: WithAdminAuthzInputs;
  resolveOpts: ResolveOpts;
  name: string;
  input: unknown;
  ctx: TurnContext;
}

type GatedToolHandler = (gate: GateCtx) => Promise<ToolResult>;

/**
 * Gate `admin_command` — the §8.4 / §8.6 pipeline:
 *
 *  1. Parse the agent's input.
 *  2. Tier-classify (`ADMIN_COMMANDS`); unknown ⇒ reject.
 *  3. Resolve turn authority + look up `policy.required(target, tier)`
 *     — for any node not in `adminPolicy` this falls back to the
 *     conservative default (the implicit allowlist).
 *  4. `decide` → allow / confirm / reject.
 *  5. Allow ⇒ dispatch; confirm ⇒ M7 confirmer; reject ⇒ audit + error.
 *
 * Every branch writes one {@link AdminAuditRecord}. Never throws.
 */
const handleAdminCommand: GatedToolHandler = async (gate) => {
  const { inputs, resolveOpts, input, ctx } = gate;

  // ---- parse input shape -------------------------------------------------
  const parsed = parseAdminCommandInput(input);
  if (parsed.error !== undefined) {
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode: parsed.targetNode ?? "",
      command: parsed.command ?? "",
      tier: "unknown",
      params: undefined,
      ...authorityFields(resolved),
      requiredAuthority: "unknown",
      decision: "rejected",
      rejectReason: parsed.error,
      trigger: triggerOf(ctx),
      outcome: "rejected",
    });
    return errorResult(parsed.error);
  }

  const { targetNode, command, params } = parsed;

  // ---- step 1: tier classification (the registry) ------------------------
  if (!isKnownCommand(command)) {
    const reason = `unknown admin command "${command}"`;
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode,
      command,
      tier: "unknown",
      params,
      ...authorityFields(resolved),
      requiredAuthority: "unknown",
      decision: "rejected",
      rejectReason: reason,
      trigger: triggerOf(ctx),
      outcome: "rejected",
    });
    // Append the catalogue so the failure response teaches the agent
    // the valid command set. The audit record stays terse (the
    // catalogue is static at boot — repeating it in every audit line
    // would just bloat the log); only the agent-facing error grows.
    const catalogue = inputs.adminCatalogue;
    const message =
      catalogue !== undefined && catalogue !== ""
        ? `admin_command rejected: ${reason}. Valid commands:\n${catalogue}`
        : `admin_command rejected: ${reason}`;
    return errorResult(message);
  }

  // tierOf returns RiskTier because isKnownCommand is true. The `?? "read"`
  // is unreachable defense — `tierOf` cannot return undefined here, but
  // the type narrows that way and asserting non-null would be a lie.
  const tier: RiskTier = tierOf(command) ?? "read";

  // ---- steps 2-4: authority + policy + decide ----------------------------
  // Every node is implicitly reachable (`policy.isAllowlisted` returns
  // true for any non-empty name); per-tier values from `policy.required`
  // — backed by the conservative default for nodes the operator did not
  // pin — decide what authority each call needs. The supervisor-era
  // "must explicitly allowlist remote nodes" gate is gone.
  const resolved = resolveTurnAuthority(ctx, resolveOpts);
  const requiredAuthority = inputs.policy.required(targetNode, tier);
  const baseRec = {
    ts: 0 as const,
    targetNode,
    command,
    tier,
    params,
    ...authorityFields(resolved),
    requiredAuthority,
    trigger: triggerOf(ctx),
  };

  return runGateDecision({
    gate,
    resolved,
    baseRec,
    errorLabel: "admin_command",
  });
};

/**
 * Build the gate handler for a channel-join tool (`join_channel` for
 * private channels with a shared secret, `join_hashtag_channel` for
 * public hashtag channels whose key derives from the name). Both flow
 * through the same §8.6 pipeline:
 *
 *  1. Resolve turn authority.
 *  2. Pre-decide guard: an agent-supplied `index` that collides with the
 *     resolved {@link WithAdminAuthzInputs.adminChannelIdx} would silently
 *     overwrite the admin channel secret on the radio's NVS — locking
 *     subsequent admin-channel posts out (decryptVerified=false on every
 *     frame). Reject + audit before consulting policy.
 *  3. `policy.required(homeNode, "config")` — the same config-tier
 *     authority the operator's policy declares for `admin_command` on the
 *     home node (default `operator+confirm` per the §8.6 conservative
 *     home default).
 *  4. `decide` → allow / confirm / reject; rest of flow same as
 *     `admin_command`.
 *
 * Every branch writes one {@link AdminAuditRecord}. Never throws.
 *
 * Factored over the tool name so adding a third channel-join verb (e.g.
 * a future `join_public_channel` for the well-known universal key)
 * lands as one more registry entry.
 */
function makeChannelJoinGate(
  command: "join_channel" | "join_hashtag_channel",
): GatedToolHandler {
  return async (gate) => {
    const { inputs, resolveOpts, ctx, input } = gate;
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    const baseRec = {
      ts: 0 as const,
      targetNode: inputs.homeNodeName,
      command,
      tier: "config" as const,
      ...authorityFields(resolved),
      requiredAuthority: inputs.policy.required(inputs.homeNodeName, "config"),
      trigger: triggerOf(ctx),
    };

    // Pre-decide: reject any request to overwrite the admin channel slot.
    // The check runs before policy/decide so the audit reason names the
    // structural violation rather than a generic policy reject.
    const idx = readNumberProp(input, "index");
    if (
      idx !== undefined &&
      inputs.adminChannelIdx !== undefined &&
      idx === inputs.adminChannelIdx
    ) {
      const reason =
        `${command} rejected: cannot overwrite the admin channel slot ` +
        `(index=${idx}) — operators would lose admin-channel authority`;
      safeAudit(inputs, {
        ...baseRec,
        decision: "rejected",
        rejectReason: reason,
        outcome: "rejected",
      });
      return errorResult(reason);
    }

    return runGateDecision({
      gate,
      resolved,
      baseRec,
      errorLabel: command,
    });
  };
}

/**
 * Gate `set_node_password` / `forget_node_password` (PRD §8.4 extended,
 * Phase 2 of the trusted-operators spec). Both tools take `{ node }`
 * and write to `meshcore-mcp`'s **bridge-side credential store** —
 * no mesh traffic, no device-side mutation. The stored credential is
 * the login password the bridge uses to admin or read telemetry from
 * the node; it is *not* the node's own password.
 *
 * The per-node policy table is **not consulted** for these tools. Both
 * are hardcoded to `operator+confirm` regardless of node:
 *
 *  - They affect bridge-local cache only; nothing on the device changes.
 *  - They are locally reversible — a wrong stored credential is undone
 *    by `forget_node_password` or by setting the right one.
 *  - The original Phase 2 spec for these tools specified the hardcoded
 *    tier; this matches that.
 *
 * Operators do NOT have to pre-configure a node for the bridge to
 * remember credentials for it. (Device-side `admin_command set-admin-
 * password` — which actually rewrites the node's password — still
 * routes through the per-node policy, where the conservative default
 * for sensitive tier remains `never`.)
 *
 * Every branch writes one {@link AdminAuditRecord}. The default-deny
 * audit redaction (`src/admin/audit.ts`) strips any params /
 * resultSummary on these tool names since they aren't in `ADMIN_COMMANDS`
 * and aren't on the `KNOWN_NON_SECRET_COMMANDS` opt-out list — the
 * password never reaches the sink, even on rejected calls.
 */
function makeCredentialGate(
  command: "set_node_password" | "forget_node_password",
): GatedToolHandler {
  return async (gate) => {
    const { inputs, resolveOpts, ctx, input } = gate;
    const targetNode = readStringProp(input, "node");
    if (targetNode === undefined || targetNode.trim() === "") {
      const reason = `${command} requires a non-empty \`node\``;
      const resolved = resolveTurnAuthority(ctx, resolveOpts);
      safeAudit(inputs, {
        ts: 0,
        targetNode: "",
        command,
        tier: "sensitive",
        ...authorityFields(resolved),
        requiredAuthority: "unknown",
        decision: "rejected",
        rejectReason: reason,
        trigger: triggerOf(ctx),
        outcome: "rejected",
      });
      return errorResult(`${command} rejected: ${reason}`);
    }
    const node = targetNode.trim();

    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    const baseRec = {
      ts: 0 as const,
      targetNode: node,
      command,
      tier: "sensitive" as const,
      ...authorityFields(resolved),
      requiredAuthority: "operator+confirm" as const,
      trigger: triggerOf(ctx),
    };

    return runGateDecision({
      gate,
      resolved,
      baseRec,
      errorLabel: command,
    });
  };
}

/** Pull a string prop off an input object — used for early target-node parsing. */
function readStringProp(input: unknown, key: string): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const v = (input as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

/**
 * Gate the contact-management facade tools (`import_contact`,
 * `remove_contact`, `share_contact`, `reset_path`). All operate on the
 * home node's contact roster / path cache — there is no per-node
 * dimension to look up policy on, so the gate targets the home node
 * uniformly. Tier varies per tool so the authority requirement
 * matches the operation's blast radius:
 *
 *  - `import_contact`  config       → operator+confirm (adds entry)
 *  - `remove_contact`  destructive  → operator (drops entry; reversible
 *                                     via re-import or auto-add)
 *  - `share_contact`   config       → operator+confirm (sends mesh
 *                                     traffic; airtime cost)
 *  - `reset_path`      benign       → autonomous OK (clears local
 *                                     cache; auto-rediscovers on next
 *                                     send; useful during scheduled
 *                                     checks)
 *
 * `export_contact` is read-only and **not gated** — it bypasses the
 * wrap entirely (no entry in {@link GATED_TOOL_HANDLERS}).
 *
 * The shape mirrors {@link makeCredentialGate}: hardcoded targetNode
 * (the home node) since these tools have no per-node argument; the
 * required-authority is the per-tier value from {@link AdminPolicy}
 * (so an operator override pinning `config: operator` on home would
 * relax `import_contact` / `share_contact` from operator+confirm to
 * operator). Every branch writes one {@link AdminAuditRecord}; audit
 * redaction strips params / resultSummary by default for any tool
 * not in `KNOWN_NON_SECRET_COMMANDS`.
 */
function makeContactGate(
  command:
    | "import_contact"
    | "remove_contact"
    | "share_contact"
    | "reset_path",
  tier: RiskTier,
): GatedToolHandler {
  return async (gate) => {
    const { inputs, resolveOpts, ctx } = gate;
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    const baseRec = {
      ts: 0 as const,
      targetNode: inputs.homeNodeName,
      command,
      tier,
      ...authorityFields(resolved),
      requiredAuthority: inputs.policy.required(inputs.homeNodeName, tier),
      trigger: triggerOf(ctx),
    };
    return runGateDecision({
      gate,
      resolved,
      baseRec,
      errorLabel: command,
    });
  };
}

/** Operator-gated tools. Add a new entry to gate a new tool — no switch edit. */
const GATED_TOOL_HANDLERS: ReadonlyMap<string, GatedToolHandler> = new Map([
  [TOOL_NAMES.ADMIN_COMMAND, handleAdminCommand],
  [TOOL_NAMES.JOIN_CHANNEL, makeChannelJoinGate("join_channel")],
  [
    TOOL_NAMES.JOIN_HASHTAG_CHANNEL,
    makeChannelJoinGate("join_hashtag_channel"),
  ],
  [TOOL_NAMES.SET_NODE_PASSWORD, makeCredentialGate("set_node_password")],
  [TOOL_NAMES.FORGET_NODE_PASSWORD, makeCredentialGate("forget_node_password")],
  [TOOL_NAMES.IMPORT_CONTACT, makeContactGate("import_contact", "config")],
  [TOOL_NAMES.REMOVE_CONTACT, makeContactGate("remove_contact", "destructive")],
  [TOOL_NAMES.SHARE_CONTACT, makeContactGate("share_contact", "config")],
  [TOOL_NAMES.RESET_PATH, makeContactGate("reset_path", "benign")],
]);

// ---------------------------------------------------------------------------
// Shared gate primitives — decide → confirm → dispatch → audit, parameterized
// so each handler reuses the same flow without duplicating the M7 confirm or
// the post-dispatch outcome derivation.
// ---------------------------------------------------------------------------

/**
 * Fields every audit record needs from the resolved turn authority — kept
 * in one helper so a new field (e.g. `matchedPubkey` on the §8.4 extended
 * operator-DM path) lands once and propagates to every record site.
 */
function authorityFields(resolved: ResolvedAuthority): {
  turnAuthority: TurnAuthority;
  authoritySource: ResolvedAuthority["source"];
  matchedPubkey?: string;
} {
  return resolved.matchedPubkey === undefined
    ? { turnAuthority: resolved.authority, authoritySource: resolved.source }
    : {
        turnAuthority: resolved.authority,
        authoritySource: resolved.source,
        matchedPubkey: resolved.matchedPubkey,
      };
}

/**
 * Per-handler fields shared across allow / confirm / reject branches. Each
 * handler builds this once and spreads it into whichever record literal
 * the branch needs. `outcome` / `decision` / `resultSummary` / `rejectReason`
 * are filled by the branch.
 */
type BaseRec = Omit<
  AdminAuditRecord,
  "outcome" | "decision" | "resultSummary" | "rejectReason"
>;

interface RunGateDecisionInputs {
  gate: GateCtx;
  resolved: ResolvedAuthority;
  baseRec: BaseRec;
  errorLabel: string;
}

/**
 * The shared decide → (confirm) → dispatch → audit flow. Called by every
 * gated-tool handler once it has resolved `requiredAuthority` and built
 * the per-handler `baseRec`.
 *
 * - On `reject` ⇒ audit + return error.
 * - On `confirm` ⇒ build preview, await confirmer, then either deny
 *   (audit + error) or fall through to dispatch.
 * - On `allow` (or confirm-approved) ⇒ dispatch inner, derive outcome
 *   from `result.content` (the M3 facade error-shapes transport failures
 *   with an `"error:"` prefix; the audit distinguishes those from a
 *   real success), audit, return.
 *
 * Never throws.
 */
async function runGateDecision(
  args: RunGateDecisionInputs,
): Promise<ToolResult> {
  const { gate, resolved, baseRec, errorLabel } = args;
  const { inner, inputs, name, input, ctx } = gate;
  const requiredAuthority = baseRec.requiredAuthority;
  if (requiredAuthority === "unknown") {
    // The handler should never reach runGateDecision with "unknown" —
    // unknown-command paths audit + return at the per-handler level. Guard
    // explicitly so the type narrows and a future regression surfaces.
    safeAudit(inputs, {
      ...baseRec,
      decision: "rejected",
      rejectReason: "internal: requiredAuthority unresolved",
      outcome: "rejected",
    });
    return errorResult(`${errorLabel} rejected: internal policy resolution`);
  }
  const decision: GateDecision = decide(resolved.authority, requiredAuthority);

  if (decision.kind === "reject") {
    safeAudit(inputs, {
      ...baseRec,
      decision: "rejected",
      rejectReason: decision.reason,
      outcome: "rejected",
    });
    return errorResult(`${errorLabel} rejected: ${decision.reason}`);
  }

  if (decision.kind === "confirm") {
    let preview: string;
    try {
      preview = inputs.previewBuilder(name, input);
    } catch (err) {
      if (inputs.onError !== undefined) inputs.onError(err);
      const reason = `preview synthesis failed — ${describeError(err)}`;
      safeAudit(inputs, {
        ...baseRec,
        decision: "confirm-denied",
        rejectReason: reason,
        outcome: "denied",
      });
      return errorResult(`${errorLabel} denied: ${reason}`);
    }

    const req: ConfirmationRequest = { toolName: name, input, ctx, preview };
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
      safeAudit(inputs, {
        ...baseRec,
        decision: "confirm-denied",
        rejectReason: reason,
        outcome: "denied",
      });
      return errorResult(`${errorLabel} denied: ${reason}`);
    }

    if (!approved) {
      const reason = approverReason ?? "no reason provided";
      safeAudit(inputs, {
        ...baseRec,
        decision: "confirm-denied",
        rejectReason: reason,
        outcome: "denied",
      });
      return errorResult(`${errorLabel} denied: ${reason}`);
    }

    // approved: dispatch and audit.
    return dispatchAndAudit({
      inner,
      inputs,
      name,
      input,
      ctx,
      baseRec,
      gateDecision: "confirm-approved",
    });
  }

  // decision.kind === "allow"
  return dispatchAndAudit({
    inner,
    inputs,
    name,
    input,
    ctx,
    baseRec,
    gateDecision: "allow",
  });
}

interface DispatchAndAuditInputs {
  inner: ToolExecutor;
  inputs: WithAdminAuthzInputs;
  name: string;
  input: unknown;
  ctx: TurnContext;
  baseRec: BaseRec;
  gateDecision: "allow" | "confirm-approved";
}

/**
 * Run the inner executor and audit the outcome. Distinguishes a real
 * success (`outcome: "executed"`) from a transport-failure that the M3
 * facade error-shaped (`outcome: "error"`) so an operator grepping audit
 * lines for executed actions doesn't conflate the two.
 */
async function dispatchAndAudit(
  args: DispatchAndAuditInputs,
): Promise<ToolResult> {
  const { inner, inputs, name, input, ctx, baseRec, gateDecision } = args;
  const result = await inner(name, input, ctx);
  const outcome: "executed" | "error" = result.content.startsWith("error:")
    ? "error"
    : "executed";
  safeAudit(inputs, {
    ...baseRec,
    decision: gateDecision,
    outcome,
    resultSummary: result.content,
  });
  return result;
}

/**
 * Pull a numeric prop off an input object without parsing the whole shape
 * — used by `handleJoinChannel` to read `index` early (before policy)
 * for the admin-slot-overwrite guard. The full input parser runs in the
 * M3 facade (`parseJoinChannelInput`) and re-validates.
 */
function readNumberProp(input: unknown, key: string): number | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const v = (input as Record<string, unknown>)[key];
  // Reject NaN and ±Infinity: `typeof NaN === "number"` is true, and
  // `NaN === N` is always false — so without this guard, `index: NaN`
  // would bypass the admin-slot-overwrite check (which compares idx
  // against `inputs.adminChannelIdx`) and reach the device layer where
  // the coerced value may silently overwrite the admin slot.
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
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

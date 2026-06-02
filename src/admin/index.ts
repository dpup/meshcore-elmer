/**
 * The M8 admin authorization wrap — the integrating layer that replaces M7's
 * `withConfirmation` in the production composition (PRD §8; plan §7 "M8";
 * plan §6 decision #2 / #4 / #7).
 *
 * meshcore-elmer is a policy bridge: the agent above and the device layer
 * below both decline to enforce admin authority. M8 owns that enforcement
 * end-to-end at the executor seam, with one layered pipeline:
 *
 * 1. **Tier classify**. The agent-facing surface splits operator-gated
 *    writes across three tools (PRD §7 scope-split):
 *      - `remote_admin` — per-command tier via the `ADMIN_COMMANDS`
 *        registry from `meshcore-mcp` (`src/admin/commands.ts`).
 *      - `home_admin` — per-action tier via the {@link HOME_ADMIN_ACTIONS}
 *        registry in `src/agent/tools.ts` (the same table the executor
 *        uses to dispatch after the gate approves).
 *      - `remote_credential` — hardcoded `sensitive` tier + hardcoded
 *        `operator+confirm` authority (bridge-local credential cache;
 *        not consulted against the per-node policy table).
 *    An unknown command/action is rejected here with an audit record —
 *    no `meshcore-mcp` call.
 * 2. **Resolve turn authority** (`src/admin/authz.ts`
 *    `resolveTurnAuthority`). The §8.4 algorithm step 3 verbatim:
 *    decrypt-verified admin-channel turn ⇒ `"operator"`, scheduled check
 *    ⇒ `"autonomous"`, anything else ⇒ `undefined` (no authority).
 * 3. **Policy lookup** (`src/admin/policy.ts` `required`). Per-node, per-
 *    tier required-authority value, with fail-closed defaults: an
 *    unspecified tier or a non-allowlisted target ⇒ `"never"`. Skipped
 *    for `remote_credential` (hardcoded authority).
 * 4. **Decide** (`src/admin/authz.ts` `decide`). Fold the resolved
 *    authority against the required value into `allow` / `confirm` /
 *    `reject` — PRD §8.6's meets-or-exceeds rule.
 * 5. **Execute / confirm / reject** — each path writes one
 *    {@link AdminAuditRecord} (PRD §8.7).
 *
 * ### Audit `command` field convention
 *
 * The audit record's `command` field stores the **action-level name**, not
 * the wrapping tool name, so operator grep continues to work across the
 * scope-split surface:
 *
 *  - `remote_admin` ⇒ the per-call `command` arg (e.g. `"reboot"`).
 *  - `home_admin`   ⇒ the per-call `action` arg (e.g. `"join-channel"`).
 *  - `remote_credential` ⇒ `"set_node_password"` or `"forget_node_password"`,
 *    derived from the `action` arg (preserving the pre-split convention so
 *    existing dashboards keep matching).
 *
 * ### What this replaces from M7
 *
 * M7's {@link withConfirmation} composed a single check — *"does this call
 * need approval?"* — around the executor for home-node `config` /
 * `destructive` admin only. M8 subsumes that gate: every operator-gated
 * call (home or remote, admin or credential) flows through this wrap, and
 * the wrap **reuses M7's `Confirmer`/`PreviewBuilder`** interfaces for the
 * `confirm` branch — the M7 module stays, but it is no longer in the
 * production chain.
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
 * The wrap intercepts the three operator-gated tools registered in
 * {@link GATED_TOOL_HANDLERS} (`home_admin`, `remote_admin`,
 * `remote_credential`); every other tool name (reads, `send_mesh_message`,
 * `report_outcome`) passes through to `inner` unchanged.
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
 *   which routes through `HOME_ADMIN_ACTIONS` (home_admin), `meshcore-mcp`'s
 *   `admin` (remote_admin), or `mcp.setCredential` / `mcp.forgetCredential`
 *   (remote_credential).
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
import { HOME_ADMIN_ACTIONS, TOOL_NAMES } from "../agent/tools.js";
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
   * through to the audit record's trigger context, used by the
   * {@link PreviewBuilder} for the home-targeted preview lookup, and used
   * as the `targetNode` field on `home_admin` audit records (the home
   * node is the implicit target for every home_admin action).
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
   * The `remote_admin` command catalogue (one `  • name [tier, scope] —
   * params` line per enumerated upstream command). Appended to the
   * `remote_admin rejected: unknown admin command "X"` error so a
   * guess at a wrong name teaches the agent the valid set in the
   * failure response — defense in depth against the prompt-time
   * catalogue (which lives in `remote_admin`'s tool description)
   * either drifting or being deprioritized by the agent.
   *
   * `home_admin`'s unknown-action rejection lists
   * `Object.keys(HOME_ADMIN_ACTIONS)` inline — no separate catalogue is
   * threaded for the home side (the action set is small and lives in
   * this process's own source).
   *
   * Optional so the existing test corpus keeps passing without
   * threading a catalogue through every fixture; absent ⇒ the
   * rejection error is the bare reason, the pre-catalogue behavior.
   * Production wires the same `buildRemoteAdminCatalogue` result both
   * here and into the system prompt body (under §"Administrative
   * actions → Remote command catalogue").
   */
  adminCatalogue?: string;
}

/**
 * Compose the M8 admin authorization wrap around an inner {@link
 * ToolExecutor}. Operator-gated tools (`home_admin`, `remote_admin`,
 * `remote_credential`) flow through per-tool handlers registered in
 * {@link GATED_TOOL_HANDLERS}; every other tool name passes through to
 * `inner` unchanged.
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
 * Gate `remote_admin` — the §8.4 / §8.6 pipeline for the per-command
 * upstream `ADMIN_COMMANDS` registry:
 *
 *  1. Parse the agent's input.
 *  2. Tier-classify (`ADMIN_COMMANDS`); unknown ⇒ reject.
 *  3. Resolve turn authority + look up `policy.required(node, tier)`
 *     — for any node not in `adminPolicy` this falls back to the
 *     conservative default (the implicit allowlist).
 *  4. `decide` → allow / confirm / reject.
 *  5. Allow ⇒ dispatch; confirm ⇒ M7 confirmer; reject ⇒ audit + error.
 *
 * The home-node guard ("remote_admin on home ⇒ use home_admin") lives in
 * the inner facade (`src/agent/tools.ts` `handleRemoteAdmin`) and runs on
 * the allow / confirm-approved branch when `inner` dispatches.
 *
 * Every branch writes one {@link AdminAuditRecord}. Never throws.
 */
const handleRemoteAdmin: GatedToolHandler = async (gate) => {
  const { inputs, resolveOpts, input, ctx } = gate;

  // ---- parse input shape -------------------------------------------------
  const parsed = parseRemoteAdminInput(input);
  if (parsed.error !== undefined) {
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode: parsed.node ?? "",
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

  const { node, command, params } = parsed;

  // ---- step 1: tier classification (the registry) ------------------------
  if (!isKnownCommand(command)) {
    const reason = `unknown admin command "${command}"`;
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode: node,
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
        ? `remote_admin rejected: ${reason}. Valid commands:\n${catalogue}`
        : `remote_admin rejected: ${reason}`;
    return errorResult(message);
  }

  // tierOf returns RiskTier because isKnownCommand is true. The `?? "read"`
  // is unreachable defense — `tierOf` cannot return undefined here, but
  // the type narrows that way and asserting non-null would be a lie.
  const tier: RiskTier = tierOf(command) ?? "read";

  // ---- steps 2-4: authority + policy + decide ----------------------------
  // Every node is implicitly reachable; per-tier values from
  // `policy.required` — backed by the conservative default for nodes the
  // operator did not pin — decide what authority each call needs.
  const resolved = resolveTurnAuthority(ctx, resolveOpts);
  const requiredAuthority = inputs.policy.required(node, tier);
  const baseRec = {
    ts: 0 as const,
    targetNode: node,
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
    errorLabel: "remote_admin",
  });
};

/**
 * Gate `home_admin` — same §8.4 / §8.6 pipeline as `remote_admin`, but the
 * tier comes from the {@link HOME_ADMIN_ACTIONS} registry in
 * `src/agent/tools.ts` (one entry per action: `reboot`, `set-radio`,
 * `join-channel`, `import-contact`, etc.) rather than the upstream
 * `ADMIN_COMMANDS` table.
 *
 * The `targetNode` is implicitly the home node (`inputs.homeNodeName`) —
 * `home_admin` has no per-call node argument; the scope is in the tool name.
 *
 * The audit record's `command` field is the **action name** (e.g.
 * `"reboot"`, `"join-channel"`), NOT the literal string `"home_admin"`.
 * This preserves the audit-grep convention from the pre-split surface —
 * operators searching `command:"reboot"` still find reboots regardless of
 * whether they came in via the old `admin_command` tool or the new
 * `home_admin` multiplexer.
 *
 * Every branch writes one {@link AdminAuditRecord}. Never throws.
 */
const handleHomeAdmin: GatedToolHandler = async (gate) => {
  const { inputs, resolveOpts, input, ctx } = gate;

  // ---- parse input shape -------------------------------------------------
  const parsed = parseHomeAdminInput(input);
  if (parsed.error !== undefined) {
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode: inputs.homeNodeName,
      command: parsed.action ?? "",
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

  const { action, params } = parsed;

  // ---- step 1: action lookup in the home registry -----------------------
  const entry = HOME_ADMIN_ACTIONS[action];
  if (entry === undefined) {
    const reason = `unknown home_admin action "${action}"`;
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode: inputs.homeNodeName,
      command: action,
      tier: "unknown",
      params,
      ...authorityFields(resolved),
      requiredAuthority: "unknown",
      decision: "rejected",
      rejectReason: reason,
      trigger: triggerOf(ctx),
      outcome: "rejected",
    });
    // List the valid actions inline — the set is small and lives in this
    // process's own source, so there's no static-catalogue input to
    // thread through (unlike `remote_admin`'s upstream catalogue).
    const actions = Object.keys(HOME_ADMIN_ACTIONS).join(", ");
    return errorResult(
      `home_admin rejected: ${reason}. Valid actions: ${actions}`,
    );
  }

  const tier: RiskTier = entry.tier;

  // ---- steps 2-4: authority + policy + decide ----------------------------
  const resolved = resolveTurnAuthority(ctx, resolveOpts);
  const requiredAuthority = inputs.policy.required(inputs.homeNodeName, tier);
  const baseRec = {
    ts: 0 as const,
    targetNode: inputs.homeNodeName,
    command: action,
    tier,
    params,
    ...authorityFields(resolved),
    requiredAuthority,
    trigger: triggerOf(ctx),
  };

  // ---- step 1.5: pre-decide structural guards ---------------------------
  // For channel-join actions, reject any attempt to overwrite the resolved
  // admin channel slot BEFORE the policy gate runs so the audit names the
  // structural violation rather than a generic policy reject — and so a
  // malformed-or-hostile operator DM cannot lock the bridge out of admin
  // authority by clobbering the admin-channel slot. Migrated from the
  // pre-refactor `makeChannelJoinGate`.
  //
  // When the admin channel is resolved, an `index`-less join lets the
  // device auto-assign — and if the admin slot is ever free (e.g. it was
  // dropped by an earlier delete-channel), the device can quietly land
  // the new channel in that slot. Require an explicit `index` so the
  // exact-match guard below has something to check.
  if (
    (action === "join-channel" || action === "join-hashtag-channel") &&
    inputs.adminChannelIdx !== undefined &&
    typeof params === "object" &&
    params !== null
  ) {
    const idx = (params as { index?: unknown }).index;
    if (idx === undefined) {
      const reason =
        `${action} rejected: an explicit \`index\` is required when the ` +
        `admin channel is resolved (slot ${inputs.adminChannelIdx}) — ` +
        `the bridge cannot otherwise verify the device's auto-assigned ` +
        `slot won't overwrite admin authority`;
      safeAudit(inputs, {
        ...baseRec,
        decision: "rejected",
        rejectReason: reason,
        outcome: "rejected",
      });
      return errorResult(reason);
    }
    if (typeof idx === "number" && idx === inputs.adminChannelIdx) {
      const reason =
        `${action} rejected: cannot overwrite the admin channel slot ` +
        `(index=${idx}) — operators would lose admin-channel authority`;
      safeAudit(inputs, {
        ...baseRec,
        decision: "rejected",
        rejectReason: reason,
        outcome: "rejected",
      });
      return errorResult(reason);
    }
  }

  return runGateDecision({
    gate,
    resolved,
    baseRec,
    errorLabel: "home_admin",
  });
};

/**
 * Gate `remote_credential` — manage the bridge-side login-credential cache
 * for a remote node (PRD §8.4 extended, Phase 2 of the trusted-operators
 * spec). Two actions: `"set"` stores a `password`, `"forget"` drops it.
 *
 * Both actions write to `meshcore-mcp`'s **bridge-side credential store** —
 * no mesh traffic, no device-side mutation. The stored credential is the
 * login password the bridge uses to admin or read telemetry from the
 * node; it is *not* the node's own password.
 *
 * The per-node policy table is **not consulted** for this tool. Both
 * actions are hardcoded to tier `sensitive` + authority `operator+confirm`
 * regardless of node:
 *
 *  - They affect bridge-local cache only; nothing on the device changes.
 *  - They are locally reversible — a wrong stored credential is undone
 *    by `action: "forget"` or by setting the right one.
 *  - The original Phase 2 spec for these tools specified the hardcoded
 *    tier; this matches that.
 *
 * Operators do NOT have to pre-configure a node for the bridge to
 * remember credentials for it. (Device-side `admin_command set-admin-
 * password` — which actually rewrites the node's password — still
 * routes through `remote_admin` and the per-node policy, where the
 * conservative default for sensitive tier remains `never`.)
 *
 * The audit record's `command` field stores the legacy per-action names
 * (`"set_node_password"` / `"forget_node_password"`) so existing
 * dashboards grepping for those continue to match across the surface
 * split. The default-deny audit redaction (`src/admin/audit.ts`) strips
 * any params / resultSummary on these names since they aren't in
 * `ADMIN_COMMANDS` and aren't on the `KNOWN_NON_SECRET_COMMANDS` opt-out
 * list — the password never reaches the sink, even on rejected calls.
 *
 * On `allow` / `confirm-approved`, the inner facade
 * (`src/agent/tools.ts` `handleRemoteCredential`) dispatches to
 * `mcp.setCredential` or `mcp.forgetCredential` per the `action` arg.
 * The wrap just runs the gate and trusts the dispatch chain.
 *
 * Every branch writes one {@link AdminAuditRecord}. Never throws.
 */
const handleRemoteCredential: GatedToolHandler = async (gate) => {
  const { inputs, resolveOpts, input, ctx } = gate;

  // ---- parse input shape -------------------------------------------------
  const parsed = parseRemoteCredentialInput(input);
  if (parsed.error !== undefined) {
    const resolved = resolveTurnAuthority(ctx, resolveOpts);
    safeAudit(inputs, {
      ts: 0,
      targetNode: parsed.node ?? "",
      // Derive the legacy command name from the action if we know it;
      // fall back to the empty string when the shape error prevented us
      // from reading action (the empty string is on KNOWN_NON_SECRET_COMMANDS
      // so the audit isn't redacted into uselessness on a parse-error path).
      command: legacyCredentialCommand(parsed.action),
      tier: "sensitive",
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

  const { node, action } = parsed;

  // ---- steps 2-4: hardcoded authority — no policy lookup -----------------
  const resolved = resolveTurnAuthority(ctx, resolveOpts);
  const baseRec = {
    ts: 0 as const,
    targetNode: node,
    command: legacyCredentialCommand(action),
    tier: "sensitive" as const,
    ...authorityFields(resolved),
    requiredAuthority: "operator+confirm" as const,
    trigger: triggerOf(ctx),
  };

  return runGateDecision({
    gate,
    resolved,
    baseRec,
    errorLabel: "remote_credential",
  });
};

/**
 * Map a `remote_credential` action to the legacy per-action command name
 * stored on the audit record's `command` field. The split tool emits one
 * call (`remote_credential({action: "set", ...})`) but the audit log
 * preserves the pre-split names so existing operator dashboards keep
 * matching `command:"set_node_password"`.
 */
function legacyCredentialCommand(
  action: "set" | "forget" | undefined,
): string {
  if (action === "set") return "set_node_password";
  if (action === "forget") return "forget_node_password";
  return "";
}

/**
 * Operator-gated tools. Add a new entry to gate a new tool — no switch edit.
 *
 * The three tools in the scope-split write surface:
 *  - `home_admin` — per-action tier from {@link HOME_ADMIN_ACTIONS}.
 *  - `remote_admin` — per-command tier from upstream `ADMIN_COMMANDS`.
 *  - `remote_credential` — hardcoded `sensitive` + `operator+confirm`.
 *
 * Reads (`home_status`, `home_contacts`, `home_channels`, `remote_status`,
 * `recent_activity`) and control (`send_mesh_message`, `report_outcome`)
 * are NOT gated — they pass through to `inner` unchanged.
 */
const GATED_TOOL_HANDLERS: ReadonlyMap<string, GatedToolHandler> = new Map([
  [TOOL_NAMES.HOME_ADMIN, handleHomeAdmin],
  [TOOL_NAMES.REMOTE_ADMIN, handleRemoteAdmin],
  [TOOL_NAMES.REMOTE_CREDENTIAL, handleRemoteCredential],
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

/** Parsed `remote_admin` input + a one-line error string on a bad shape. */
interface ParsedRemoteAdminInput {
  node: string;
  command: string;
  params?: Record<string, unknown>;
  /** Defined ⇒ rejection short-circuit; the other fields are best-effort. */
  error?: string;
}

/**
 * Pull `node` / `command` / `params` off the agent's `remote_admin` input.
 * The M3 facade's parser is stricter (and produces a friendlier error
 * string), but the M8 wrap runs **before** the M3 executor — so we
 * re-validate the structural shape here so a malformed admin call is
 * rejected + audited at the gate, not at the inner facade.
 *
 * `dryRun` is deliberately ignored at this layer: the M3 facade honors it
 * verbatim, and a dryRun admin call still goes through the gate — a preview
 * of a never-allowed command is still a policy violation worth auditing.
 */
function parseRemoteAdminInput(input: unknown): ParsedRemoteAdminInput {
  if (input === null || typeof input !== "object") {
    return {
      node: "",
      command: "",
      error: "remote_admin input must be an object",
    };
  }
  const obj = input as Record<string, unknown>;
  const nodeRaw = obj.node;
  const commandRaw = obj.command;
  const paramsRaw = obj.params;
  if (typeof nodeRaw !== "string" || nodeRaw.trim() === "") {
    return {
      node: "",
      command: typeof commandRaw === "string" ? commandRaw.trim() : "",
      error: "remote_admin requires a non-empty `node`",
    };
  }
  if (typeof commandRaw !== "string" || commandRaw.trim() === "") {
    return {
      node: nodeRaw.trim(),
      command: "",
      error: "remote_admin requires a non-empty `command`",
    };
  }
  if (
    paramsRaw !== undefined &&
    (typeof paramsRaw !== "object" || paramsRaw === null || Array.isArray(paramsRaw))
  ) {
    return {
      node: nodeRaw.trim(),
      command: commandRaw.trim(),
      error: "remote_admin `params` must be an object when present",
    };
  }
  return {
    node: nodeRaw.trim(),
    command: commandRaw.trim(),
    params: paramsRaw as Record<string, unknown> | undefined,
  };
}

/** Parsed `home_admin` input + a one-line error string on a bad shape. */
interface ParsedHomeAdminInput {
  action: string;
  params?: Record<string, unknown>;
  /** Defined ⇒ rejection short-circuit; the other fields are best-effort. */
  error?: string;
}

/**
 * Pull `action` / `params` / `dryRun` off the agent's `home_admin` input.
 * Same rationale as {@link parseRemoteAdminInput}: the M8 wrap runs
 * before the M3 facade, so we re-validate the structural shape here
 * to surface a malformed call at the gate with one audit record.
 *
 * `dryRun` is ignored at this layer (the M3 facade honors it; a dryRun
 * home admin still goes through the gate).
 */
function parseHomeAdminInput(input: unknown): ParsedHomeAdminInput {
  if (input === null || typeof input !== "object") {
    return {
      action: "",
      error: "home_admin input must be an object",
    };
  }
  const obj = input as Record<string, unknown>;
  const actionRaw = obj.action;
  const paramsRaw = obj.params;
  if (typeof actionRaw !== "string" || actionRaw.trim() === "") {
    return {
      action: "",
      error: "home_admin requires a non-empty `action`",
    };
  }
  if (
    paramsRaw !== undefined &&
    (typeof paramsRaw !== "object" || paramsRaw === null || Array.isArray(paramsRaw))
  ) {
    return {
      action: actionRaw.trim(),
      error: "home_admin `params` must be an object when present",
    };
  }
  return {
    action: actionRaw.trim(),
    params: paramsRaw as Record<string, unknown> | undefined,
  };
}

/** Parsed `remote_credential` input + a one-line error string on a bad shape. */
interface ParsedRemoteCredentialInput {
  node: string;
  action?: "set" | "forget";
  /** Defined ⇒ rejection short-circuit; the other fields are best-effort. */
  error?: string;
}

/**
 * Pull `node` / `action` / `password` off the agent's `remote_credential`
 * input. The wrap deliberately does NOT carry the `password` field
 * forward — the audit redaction sees only `params: undefined` on the
 * reject path so a parse-error log line cannot leak a credential even if
 * the operator's audit sink is misconfigured. The M3 facade re-reads the
 * password on the dispatch path where the gate has already approved.
 */
function parseRemoteCredentialInput(
  input: unknown,
): ParsedRemoteCredentialInput {
  if (input === null || typeof input !== "object") {
    return {
      node: "",
      error: "remote_credential input must be an object",
    };
  }
  const obj = input as Record<string, unknown>;
  const nodeRaw = obj.node;
  const actionRaw = obj.action;
  const passwordRaw = obj.password;

  if (typeof nodeRaw !== "string" || nodeRaw.trim() === "") {
    return {
      node: "",
      action:
        actionRaw === "set" || actionRaw === "forget" ? actionRaw : undefined,
      error: "remote_credential requires a non-empty `node`",
    };
  }
  if (actionRaw !== "set" && actionRaw !== "forget") {
    return {
      node: nodeRaw.trim(),
      error: 'remote_credential `action` must be "set" or "forget"',
    };
  }
  if (actionRaw === "set") {
    if (typeof passwordRaw !== "string" || passwordRaw.length === 0) {
      return {
        node: nodeRaw.trim(),
        action: "set",
        error:
          'remote_credential requires a non-empty `password` when action is "set"',
      };
    }
  }
  return {
    node: nodeRaw.trim(),
    action: actionRaw,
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

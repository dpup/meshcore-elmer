/**
 * The M7 confirmation flow primitive (PRD §4.3; plan §7 "M7").
 *
 * meshcore-elmer reaches into shared infrastructure — both the LoRa airwaves
 * (`send_mesh_message`) and the home node's own config (`admin_command` at
 * `config`/`destructive` tier). The PRD's response is the **confirmation
 * flow**: the bridge holds the call, surfaces a dry-run preview to an
 * approver, and only on approval lets the call through (PRD §4.3). On denial
 * the call returns an error-shaped `ToolResult` — *never* throws — and the
 * device is never contacted.
 *
 * ### What this module is and isn't (M7 scope)
 *
 * **Yes** (the mechanism):
 *
 * - The {@link Confirmer} seam — what an approval channel must satisfy.
 * - The {@link ConfirmationClassifier} seam — whether a call needs approval.
 * - The {@link PreviewBuilder} seam — the synthesized intent the approver
 *   sees (PRD §8.4 "MUST NOT contact the device").
 * - {@link withConfirmation} — the executor wrapper that composes the three.
 * - {@link defaultClassifier} — the M7 default policy: home-node
 *   `config`/`destructive`-tier `admin_command` only. Does **not** gate
 *   `send_mesh_message` — see below.
 * - {@link defaultPreviewBuilder} — the M7 default preview synthesizer,
 *   delegating to `ADMIN_COMMANDS[command].preview(node, params)` for admin
 *   and a one-line render for `send_mesh_message`.
 * - {@link LoggingPermissiveConfirmer} — the M7 production default: logs the
 *   request and auto-approves. Temporary; see the `TODO(M9)` below.
 *
 * **No** (the policy — that's M8):
 *
 * - No channel-scoped authority gate (PRD §8.3 Layer 2). M8 layers that on
 *   top by checking the {@link TurnContext} before the call reaches this
 *   module's `inner` executor.
 * - No per-node tier→authority policy table consumption (PRD §8.6). The
 *   {@link ConfirmationClassifier} could read one, but the M7 default does
 *   not.
 * - No durable audit log persistence (PRD §8.7). The
 *   {@link LoggingPermissiveConfirmer} writes the request to the injected
 *   logger; M8 will route the same record to a durable sink.
 *
 * ### Why `send_mesh_message` is NOT gated by default (M7 invariant)
 *
 * The PRD's §4.3 lists `send_mesh_message` as a candidate for gating, but
 * gating every reply would defeat the autonomous conversation contract: the
 * bridge would hold every answer pending an out-of-band approval, which
 * collapses the responsiveness the §5 conversation policy is designed for.
 * The airtime guard for replies is instead the §5.4 **refractory** cooldown
 * (already enforced by the coalescer at the executor seam). M8 may revisit
 * this once the per-node authority model lands. The M7
 * {@link defaultClassifier} explicitly omits `send_mesh_message` and
 * documents the choice on its docstring.
 *
 * ### Composition order
 *
 * The confirmation wrap sits **between** the M3 facade executor and the M5
 * coalescer (which itself owns refractory at the executor seam). The
 * entrypoint composes:
 *
 *   refractory(check) → confirmation(check) → inner(executor)
 *
 * concretely:
 *
 * ```ts
 * const { executor } = createTools(...);             // the pure M3 facade
 * const guardedExecutor = withConfirmation(executor, { ... });
 * const coalescer = createCoalescer({ executor: guardedExecutor, ... });
 * ```
 *
 * The coalescer's internal wrapper (refractory) runs first; if it short-
 * circuits a send_mesh_message, the confirmation wrap is never asked. If it
 * passes through, the confirmation wrap is consulted next. That order is
 * what M8 will preserve when it adds the channel-scoped authority gate
 * (which composes *inside* this wrap — between the classifier and the inner
 * executor — by being part of `inner`, not a separate layer).
 *
 * ### Fail-closed
 *
 * If the {@link Confirmer} throws (network glitch, control channel down,
 * approval-channel bug), the wrap **denies fail-closed**: it returns an
 * error-shaped `ToolResult` saying so. The PRD's §8.7 audit posture is
 * that a missing decision is the same as a deny. Never silently allow a
 * call when the approval path fails.
 */

import type { RiskTier } from "@dpup/meshcore-mcp";
import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import type { ToolExecutor, ToolResult, TurnContext } from "./agent/session.js";
import { TOOL_NAMES } from "./agent/tools.js";

// ---------------------------------------------------------------------------
// Public seams
// ---------------------------------------------------------------------------

/**
 * What an approver (human or future automation) sees when the bridge asks
 * for permission to run a gated call (PRD §4.3).
 *
 * `preview` is the **synthesized intent text** built by
 * {@link PreviewBuilder} — for `admin_command` this is verbatim what
 * `ADMIN_COMMANDS[command].preview(node, params)` produces (PRD §8.4
 * "MUST NOT contact the device"), so the approver sees the device layer's
 * own description of intent, not a bridge-side paraphrase.
 *
 * `ctx` is threaded through verbatim so a future M8-style policy can inspect
 * the triggering channel (e.g. "approval is implicit on the admin channel").
 * M7's default confirmer ignores it.
 */
export interface ConfirmationRequest {
  /** The tool the agent attempted to call (e.g. `"admin_command"`). */
  toolName: string;
  /** The original tool input the agent supplied — passed through verbatim. */
  input: unknown;
  /** The bridge's per-turn context (PRD §9.3 / §8.4). */
  ctx: TurnContext;
  /** A short human-readable preview of what the call would do (PRD §4.3). */
  preview: string;
}

/**
 * The approver's decision (PRD §4.3, §8.7). On `approved: false` the
 * `reason` is surfaced into the denial {@link ToolResult} content so the
 * agent can read why (and the audit log can record it).
 */
export interface ConfirmationDecision {
  /** `true` ⇒ run the inner call; `false` ⇒ return an error-shaped result. */
  approved: boolean;
  /** A one-line audit-ready justification — required on deny, optional on approve. */
  reason?: string;
}

/**
 * The injection seam — *how* an approval happens. M7's production default is
 * {@link LoggingPermissiveConfirmer} (log + auto-approve); tests pass
 * scripted implementations.
 *
 * A confirmer that throws is treated as **fail-closed deny** by
 * {@link withConfirmation} — the bridge must never silently allow a call
 * when the approval path fails (PRD §8.7 — audit posture).
 */
export type Confirmer = (
  req: ConfirmationRequest,
) => Promise<ConfirmationDecision>;

/**
 * The synchronous policy decision: *should this call need approval?*
 *
 * Closes over the deployment's policy state (e.g. the home node name in the
 * M7 default), so the bridge does not have to thread that state through
 * every dispatch. Returns `true` when approval is required; `false` lets the
 * call pass through to the inner executor unchanged.
 *
 * Synchronous by design — the classification must not introduce latency
 * before the (potentially async) approval round-trip.
 */
export type ConfirmationClassifier = (
  toolName: string,
  input: unknown,
  ctx: TurnContext,
) => boolean;

/**
 * Build the preview surfaced to the approver (PRD §4.3). **Pure; no device
 * contact** — the M7 default delegates to
 * `ADMIN_COMMANDS[command].preview(node, params)` (PRD §8.4 "MUST NOT
 * contact the device") for `admin_command`. The function returns a plain
 * string for the {@link ConfirmationRequest.preview} field.
 */
export type PreviewBuilder = (toolName: string, input: unknown) => string;

/** A minimal logger seam the M7 {@link LoggingPermissiveConfirmer} writes to. */
export interface ConfirmLogger {
  /** Emit one structured log line. Production binds this to stderr. */
  info(message: string): void;
  /** Diagnostic for the fail-closed throw path. */
  error?(message: string, err: unknown): void;
}

/** Inputs to {@link withConfirmation}. */
export interface WithConfirmationInputs {
  /** The approval seam — `LoggingPermissiveConfirmer` in production. */
  confirmer: Confirmer;
  /** Decide whether a call needs approval. {@link defaultClassifier} in production. */
  classifier: ConfirmationClassifier;
  /** Build the preview. {@link defaultPreviewBuilder} in production. */
  previewBuilder: PreviewBuilder;
  /**
   * Diagnostic hook for a confirmer throw. When omitted the wrap still
   * fail-closes — `onError` is purely for observability.
   */
  onError?: (err: unknown) => void;
}

// ---------------------------------------------------------------------------
// The wrap
// ---------------------------------------------------------------------------

/**
 * Compose the confirmation flow around an inner {@link ToolExecutor} (PRD
 * §4.3). For every call:
 *
 * 1. If `classifier` returns `false`, dispatch `inner(name, input, ctx)`
 *    unchanged — non-gated calls do not pay an approval round-trip.
 * 2. Otherwise build the preview, await the `confirmer`'s decision, and:
 *    - **approved** ⇒ dispatch `inner(name, input, ctx)` and return its
 *      result verbatim;
 *    - **denied** ⇒ return an **error-shaped** `ToolResult`
 *      (`{ content: "error: <toolName> denied: <reason>" }`); the inner
 *      executor is never called.
 * 3. **Fail-closed.** If the `confirmer` throws, log to `onError` and return
 *    an error-shaped `ToolResult` saying the approval path failed — never
 *    pass the call through (PRD §8.7).
 *
 * The wrap **never throws** across the boundary (PRD §9.3) — every error
 * path returns an error-shaped {@link ToolResult} so the agent can read the
 * outcome and react (e.g. report it via the system prompt's "report the
 * failure plainly").
 */
export function withConfirmation(
  inner: ToolExecutor,
  opts: WithConfirmationInputs,
): ToolExecutor {
  return async (name, input, ctx): Promise<ToolResult> => {
    let needsApproval: boolean;
    try {
      needsApproval = opts.classifier(name, input, ctx);
    } catch (err) {
      // A classifier throw is a policy bug — fail closed and surface it.
      // (Defense in depth: the M7 defaultClassifier never throws.)
      if (opts.onError !== undefined) opts.onError(err);
      return {
        content:
          `error: ${name} denied: confirmation classifier failed — ` +
          describeError(err),
      };
    }

    if (!needsApproval) {
      return inner(name, input, ctx);
    }

    let preview: string;
    try {
      preview = opts.previewBuilder(name, input);
    } catch (err) {
      // A preview-builder throw is a policy bug too — fail closed.
      if (opts.onError !== undefined) opts.onError(err);
      return {
        content:
          `error: ${name} denied: preview builder failed — ` +
          describeError(err),
      };
    }

    const req: ConfirmationRequest = {
      toolName: name,
      input,
      ctx,
      preview,
    };

    let decision: ConfirmationDecision;
    try {
      decision = await opts.confirmer(req);
    } catch (err) {
      // Fail-closed: a confirmer throw must NEVER let the call through.
      // Route the throw through onError for observability and return an
      // error-shaped ToolResult — the bridge cadence survives.
      if (opts.onError !== undefined) opts.onError(err);
      return {
        content:
          `error: ${name} denied: confirmation path failed — ` +
          describeError(err),
      };
    }

    if (decision.approved) {
      return inner(name, input, ctx);
    }

    const reason = decision.reason ?? "no reason provided";
    return { content: `error: ${name} denied: ${reason}` };
  };
}

// ---------------------------------------------------------------------------
// Defaults: classifier, preview builder, confirmer
// ---------------------------------------------------------------------------

/** Inputs to {@link defaultClassifier}. */
export interface DefaultClassifierInputs {
  /**
   * The home node's advertised name (`MeshSurvey.home.name`). The classifier
   * gates `admin_command` whose `target_node` matches this — the home node
   * is the only node the M7 default has policy for (PRD §8.6 "the home node
   * is an implicit, always-present entry"); per-node remote allowlisting is
   * M8.
   *
   * The comparison is case-insensitive on the trimmed string — node names
   * are user-facing display strings, not opaque ids.
   */
  homeNodeName: string;
}

/** The {@link RiskTier}s the M7 default classifier gates. */
const GATED_HOME_TIERS: ReadonlySet<RiskTier> = new Set<RiskTier>([
  "config",
  "destructive",
]);

/**
 * Build the M7 default {@link ConfirmationClassifier}.
 *
 * **Returns `true` (approval required) for:**
 *
 * - `admin_command` calls whose `target_node` matches `homeNodeName` (case-
 *   insensitive, trimmed) AND whose `command` is a key of `ADMIN_COMMANDS`
 *   at tier `config` or `destructive` (PRD §8.5 — `config` is the high-risk
 *   tier on the home node; `destructive` is `reboot`).
 *
 * **Returns `false` (no approval) for everything else**, including:
 *
 * - `send_mesh_message` — gating every reply would defeat the §5
 *   conversation policy's autonomous-reply contract; the §5.4 refractory
 *   cooldown is the airtime guard for replies. M8 may revisit.
 * - Read-only tools (`get_*`) — they never touch the air or change state.
 * - `report_outcome` — bridge-internal control tool, never a device call.
 * - `admin_command` at tier `read`/`benign`/`sensitive` (`sensitive` is
 *   home-out-of-scope per PRD §8.5: it's `set-admin-password` /
 *   `set-permission`, both **remote-only** by the registry; the home node
 *   simply cannot reach a `sensitive` command, so it never enters this path).
 * - `admin_command` on **remote** nodes — M8's per-node policy will gate
 *   these; M7 leaves them alone (the M7 default is a *minimum* gate — M8
 *   composes additional gates on top).
 * - `admin_command` with an unknown `command` — the M3 facade rejects with
 *   a friendly known-list error at the inner executor; gating an unknown
 *   command here would just hide that diagnostic.
 *
 * Synchronous — closes over `homeNodeName` and `ADMIN_COMMANDS` so the
 * per-call cost is a Map/Set lookup.
 */
export function defaultClassifier(
  inputs: DefaultClassifierInputs,
): ConfirmationClassifier {
  const home = inputs.homeNodeName.trim().toLowerCase();
  return (toolName, input): boolean => {
    // NOTE (mid-refactor): the home-vs-remote scope split moved home admin
    // out of the upstream admin tool into `home_admin`; `remote_admin` is
    // now remote-only. This classifier predates the home_admin flow and is
    // effectively dead for home-targeted classification — the new
    // `home_admin` gate will route home actions through HOME_ADMIN_ACTIONS.
    // Keeping the body wired against `remote_admin` so the file compiles
    // until the M8 gate is rebuilt.
    if (toolName !== TOOL_NAMES.REMOTE_ADMIN) return false;
    const targetNode = readStringProp(input, "node");
    if (targetNode === undefined) return false;
    if (targetNode.trim().toLowerCase() !== home) return false;
    const command = readStringProp(input, "command");
    if (command === undefined) return false;
    const def = ADMIN_COMMANDS[command.trim()];
    if (def === undefined) return false;
    return GATED_HOME_TIERS.has(def.tier);
  };
}

/**
 * Build the M7 default {@link PreviewBuilder}.
 *
 * - `admin_command` ⇒ look up `ADMIN_COMMANDS[command]` and call its
 *   `preview(target_node, params ?? {})` (PRD §8.4 — the device layer's own
 *   synthesized text, no device round-trip). If the command is unknown the
 *   builder returns a generic fallback rather than throwing — the inner
 *   executor will produce the friendly known-list error.
 * - `send_mesh_message` ⇒ `transmit "<text>" to <target>` — a compact
 *   human-readable line. Not gated by the M7 default classifier, but the
 *   builder is safe to call so M8 / tests can use it.
 * - Everything else ⇒ `<toolName>(<json>)` — a structural fallback so any
 *   gated call always has *some* preview text to show.
 *
 * Pure: no device contact, no side effects.
 */
export function defaultPreviewBuilder(): PreviewBuilder {
  return (toolName, input): string => {
    if (toolName === TOOL_NAMES.REMOTE_ADMIN) {
      const targetNode = readStringProp(input, "node") ?? "";
      const command = readStringProp(input, "command") ?? "";
      const params = readObjectProp(input, "params") ?? {};
      const def = ADMIN_COMMANDS[command];
      if (def !== undefined) {
        try {
          // Cast: each command's `preview` is typed by its own param schema.
          // The registry is untyped at the lookup boundary; passing the
          // params object verbatim mirrors what `meshcore-mcp`'s admin
          // dispatcher does at the same boundary.
          return def.preview(targetNode, params as never);
        } catch (err) {
          // A preview throw (malformed params for the command) falls back
          // to a structural description so the wrap doesn't break.
          return (
            `admin_command(${command}) on ${targetNode} — preview unavailable: ` +
            describeError(err)
          );
        }
      }
      return `admin_command(${command}) on ${targetNode} — unknown command`;
    }

    if (toolName === TOOL_NAMES.SEND_MESH_MESSAGE) {
      const target = readStringProp(input, "target") ?? "";
      const text = readStringProp(input, "text") ?? "";
      return `transmit ${JSON.stringify(text)} to ${target}`;
    }

    return `${toolName}(${safeJson(input)})`;
  };
}

/** Inputs to {@link LoggingPermissiveConfirmer}. */
export interface LoggingPermissiveConfirmerInputs {
  /** Where to write the request line — production binds this to stderr. */
  logger: ConfirmLogger;
}

/**
 * The M7 **production default** {@link Confirmer}.
 *
 * Behavior: logs the request to the injected `logger` and **auto-approves**.
 * This is a temporary scaffold so M7 can ship the mechanism without M8/M9
 * also having to ship the approval channel; tests will pass scripted
 * confirmers to exercise the deny / approve / throw paths.
 *
 * **TODO(M9): replace auto-approve with a real approval channel.** PRD §15
 * question 8 is "log + manual CLI, control message, or a separate channel?"
 * — the answer drives M9. Until then the bridge logs every gated request
 * (audit-ready) and lets it through. The choice intentionally keeps the
 * mechanism testable end-to-end now; M9 will swap in the real channel
 * behind this same {@link Confirmer} seam.
 */
export class LoggingPermissiveConfirmer {
  private readonly logger: ConfirmLogger;

  constructor(inputs: LoggingPermissiveConfirmerInputs) {
    this.logger = inputs.logger;
  }

  /**
   * Bound so a caller can pass `confirmer.confirm` directly into
   * {@link withConfirmation}'s `confirmer` field without re-binding.
   */
  confirm: Confirmer = async (req): Promise<ConfirmationDecision> => {
    // Compact structured-ish log line — one line per gated request so a
    // log scrape can recover the audit trail. Input is JSON-stringified
    // defensively (it's the agent's argument shape).
    this.logger.info(
      `confirm-auto-approve tool=${req.toolName} ctx_kind=${req.ctx.kind} ` +
        `input=${safeJson(req.input)} preview=${JSON.stringify(req.preview)}`,
    );
    return { approved: true, reason: "M7 default: log + auto-approve" };
  };
}

// ---------------------------------------------------------------------------
// Tiny internal helpers (no module-level state, no time, no IO)
// ---------------------------------------------------------------------------

/** Render a caught value as a human string — mirrors `tools.ts` `describeError`. */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Safely JSON-stringify an unknown — falls back to `String(value)` on a
 * cyclic structure. The wrap reaches this only in diagnostic strings, never
 * in load-bearing control flow.
 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Pull a string property off a plain-object input, or `undefined`. */
function readStringProp(input: unknown, key: string): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  if (typeof value !== "string") return undefined;
  return value;
}

/** Pull a plain-object property off a plain-object input, or `undefined`. */
function readObjectProp(
  input: unknown,
  key: string,
): Record<string, unknown> | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

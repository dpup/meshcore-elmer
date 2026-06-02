/**
 * Confirmation-flow primitives shared between the bridge entrypoint and the
 * M8 admin authority gate (PRD §4.3 / §8).
 *
 * The original M7 wrap (`withConfirmation` + `defaultClassifier`) has been
 * superseded by `src/admin/index.ts::withAdminAuthz`, which composes the
 * authority check, the per-node tier policy lookup, and the confirmation
 * flow into one. What stays in this module are the **seams** the M8 gate
 * reuses verbatim:
 *
 * - {@link Confirmer} — the approval seam (the approver, human or future
 *   automation, returns a {@link ConfirmationDecision}).
 * - {@link PreviewBuilder} — the synthesized-intent text shown to the
 *   approver; {@link defaultPreviewBuilder} is the production builder.
 * - {@link LoggingPermissiveConfirmer} — the production default: logs the
 *   request and auto-approves (the approval-channel work is deferred).
 *
 * **Fail-closed.** When a confirmer throws, the M8 gate returns an
 * error-shaped `ToolResult` and never lets the call through (PRD §8.7) —
 * the rule lives at the gate, not here.
 */

import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import type { TurnContext } from "./agent/session.js";
import { TOOL_NAMES } from "./agent/tools.js";

// ---------------------------------------------------------------------------
// Public seams
// ---------------------------------------------------------------------------

/**
 * What an approver (human or future automation) sees when the bridge asks
 * for permission to run a gated call (PRD §4.3).
 *
 * `preview` is the **synthesized intent text** built by
 * {@link PreviewBuilder} — for the remote `admin` path this is verbatim what
 * `ADMIN_COMMANDS[command].preview(node, params)` produces (PRD §8.4
 * "MUST NOT contact the device"), so the approver sees the device layer's
 * own description of intent, not a bridge-side paraphrase.
 *
 * `ctx` is threaded through verbatim so the M8 gate can inspect the
 * triggering channel (e.g. "approval is implicit on the admin channel").
 */
export interface ConfirmationRequest {
  /** The tool the agent attempted to call (e.g. `"remote_admin"`). */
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
 * `reason` is surfaced into the denial `ToolResult` content so the agent
 * can read why (and the audit log can record it).
 */
export interface ConfirmationDecision {
  /** `true` ⇒ run the inner call; `false` ⇒ return an error-shaped result. */
  approved: boolean;
  /** A one-line audit-ready justification — required on deny, optional on approve. */
  reason?: string;
}

/**
 * The injection seam — *how* an approval happens. The production default is
 * {@link LoggingPermissiveConfirmer} (log + auto-approve); tests pass
 * scripted implementations.
 *
 * A confirmer that throws is treated as **fail-closed deny** by the M8 gate
 * (`src/admin/index.ts`) — the bridge must never silently allow a call when
 * the approval path fails (PRD §8.7).
 */
export type Confirmer = (
  req: ConfirmationRequest,
) => Promise<ConfirmationDecision>;

/**
 * The synchronous policy decision: *should this call need approval?*
 *
 * Closes over the deployment's policy state so the bridge does not have to
 * thread that state through every dispatch. Returns `true` when approval is
 * required; `false` lets the call pass through to the inner executor
 * unchanged.
 *
 * Synchronous by design — the classification must not introduce latency
 * before the (potentially async) approval round-trip. Retained as a public
 * type for `withAdminAuthz` callers that compose their own classifier.
 */
export type ConfirmationClassifier = (
  toolName: string,
  input: unknown,
  ctx: TurnContext,
) => boolean;

/**
 * Build the preview surfaced to the approver (PRD §4.3). **Pure; no device
 * contact** — the default delegates to
 * `ADMIN_COMMANDS[command].preview(node, params)` (PRD §8.4 "MUST NOT
 * contact the device") for `remote_admin`. The function returns a plain
 * string for the {@link ConfirmationRequest.preview} field.
 */
export type PreviewBuilder = (toolName: string, input: unknown) => string;

/** A minimal logger seam {@link LoggingPermissiveConfirmer} writes to. */
export interface ConfirmLogger {
  /** Emit one structured log line. Production binds this to stderr. */
  info(message: string): void;
  /** Diagnostic for the fail-closed throw path. */
  error?(message: string, err: unknown): void;
}

// ---------------------------------------------------------------------------
// Defaults: preview builder, confirmer
// ---------------------------------------------------------------------------

/**
 * Build the default {@link PreviewBuilder}.
 *
 * - `remote_admin` ⇒ look up `ADMIN_COMMANDS[command]` and call its
 *   `preview(target_node, params ?? {})` (PRD §8.4 — the device layer's own
 *   synthesized text, no device round-trip). If the command is unknown the
 *   builder returns a generic fallback rather than throwing — the inner
 *   executor will produce the friendly known-list error.
 * - `send_mesh_message` ⇒ `transmit "<text>" to <target>` — a compact
 *   human-readable line.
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
 * The production default {@link Confirmer}.
 *
 * Behavior: logs the request to the injected `logger` and **auto-approves**.
 * A scaffold so the gate can compose end-to-end while the real approval
 * channel (PRD §15 question 8 — log + manual CLI, control message, or a
 * separate channel?) is deferred. Tests pass scripted confirmers to
 * exercise the deny / approve / throw paths.
 */
export class LoggingPermissiveConfirmer {
  private readonly logger: ConfirmLogger;

  constructor(inputs: LoggingPermissiveConfirmerInputs) {
    this.logger = inputs.logger;
  }

  /**
   * Bound so a caller can pass `confirmer.confirm` directly into a
   * gate's `confirmer` field without re-binding.
   */
  confirm: Confirmer = async (req): Promise<ConfirmationDecision> => {
    this.logger.info(
      `confirm-auto-approve tool=${req.toolName} ctx_kind=${req.ctx.kind} ` +
        `input=${safeJson(req.input)} preview=${JSON.stringify(req.preview)}`,
    );
    return { approved: true, reason: "default: log + auto-approve" };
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
 * cyclic structure.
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

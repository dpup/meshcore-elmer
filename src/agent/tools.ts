/**
 * The agent-facing **custom tool facade** (PRD §7). The bridge presents the
 * Managed Agents session with a scope-split surface (**home** / **remote** /
 * **mesh runtime**), not the device layer's wider catalogue.
 *
 * Per PRD §7 ("the agent never sees `meshcore-mcp`'s tools directly"), this
 * module owns:
 *
 * 1. **The {@link CustomToolDef} array** registered on the agent at
 *    `beta.agents.create` time — names, agent-facing descriptions, and minimal
 *    JSON-Schema `input_schema`s for the facade tools.
 * 2. **The {@link ToolExecutor}** the bridge wires into `runTurn`. It dispatches
 *    each `agent.custom_tool_use` to a per-tool handler, threading the
 *    {@link TurnContext}, validates the agent's input minimally, delegates to
 *    {@link MeshcoreMcpClient} (read + send), the local {@link EventLog}
 *    (`recent_activity`), or the bridge-internal outcome recorder
 *    (`report_outcome`), and returns a compact summary content string.
 * 3. **The {@link HOME_ADMIN_ACTIONS} registry** — the per-action tier + dispatch
 *    table the `home_admin` multiplexer routes through, and the same table the
 *    M8 admin gate (`src/admin/index.ts`) consults for `policy.required()`
 *    lookups.
 *
 * ### Boundary contract (PRD §9.3 — "implementations must return a
 *    {@link ToolResult} — never throw across the boundary")
 *
 * Every handler — and the top-level executor — returns a {@link ToolResult}.
 * On a boundary failure (a thrown `MeshCoreError` from `meshcore-mcp`, an
 * unknown tool name, a malformed input the schema would have caught, etc.) the
 * content is **error-shaped** ("error: ...") so the agent can read it and react
 * (e.g. report the failure plainly per the system prompt) — *never* a thrown
 * exception that would tear down the runner.
 */

import { createHash } from "node:crypto";

import type {
  AdminResult,
  MeshSurvey,
  NodeHealth,
  RiskTier,
  SendMessageResult,
  TrafficEvent,
} from "@dpup/meshcore-mcp";

import type { EventLog } from "../meshcore/eventlog.js";
import type { MeshcoreMcpClient } from "../meshcore/mcp-client.js";
import type {
  CustomToolDef,
  ToolExecutor,
  ToolResult,
  TurnContext,
  TurnOutcome,
} from "./session.js";

/**
 * Tool name constants — the wire names the agent addresses each tool
 * by. The surface is organised around an explicit **scope** axis:
 *
 * - **Home** (the bridge's own companion node — "self"). Reads are
 *   split per-resource (`home_status` / `home_contacts` /
 *   `home_channels`); writes funnel through one multiplexer
 *   (`home_admin`) keyed by an `action` arg.
 * - **Remote** (other nodes the bridge reaches over the mesh — usually
 *   repeaters, sometimes other companions for telemetry). Same split:
 *   `remote_status` reads, `remote_admin` is the per-command write
 *   multiplexer (the upstream meshcore-mcp admin catalogue), and
 *   `remote_credential` is the bridge-local login-password cache.
 * - **Mesh runtime / control.** `send_mesh_message`, `recent_activity`,
 *   `report_outcome` — bridge-wide; not scoped to a single node.
 *
 * The home/remote split surfaces meshcore-mcp's actual capability
 * boundary at the tool name level: the agent never needs to ask
 * "does this command work on home?" — the tool name carries that.
 */
export const TOOL_NAMES = {
  // Home (self) — separate per-resource reads; one write multiplexer.
  HOME_STATUS: "home_status",
  HOME_CONTACTS: "home_contacts",
  HOME_CHANNELS: "home_channels",
  HOME_ADMIN: "home_admin",
  // Remote (other) — one read, one write multiplexer, one credential cache.
  REMOTE_STATUS: "remote_status",
  REMOTE_ADMIN: "remote_admin",
  REMOTE_CREDENTIAL: "remote_credential",
  // Mesh runtime + control.
  SEND_MESH_MESSAGE: "send_mesh_message",
  RECENT_ACTIVITY: "recent_activity",
  REPORT_OUTCOME: "report_outcome",
} as const;

// ---------------------------------------------------------------------------
// home_admin action registry — single source of truth for the per-action
// tier + dispatch shape. The M8 admin gate (`src/admin/index.ts`) imports
// this registry to look up `tier` per action when computing
// `policy.required(homeNodeName, tier)`; this module uses it to dispatch
// after the gate approves.
//
// The action names are HYPHENATED (e.g. `"join-channel"`, `"set-radio"`) —
// matching the convention used by the upstream meshcore-mcp admin
// catalogue surfaced through `remote_admin`. Operators reading audit logs
// see one consistent naming style across both gates.
// ---------------------------------------------------------------------------

/**
 * A single `home_admin` action's tier + dispatch shape.
 *
 * - `tier` is the {@link RiskTier} the §8.6 policy lookup keys on. The M8
 *   gate calls `policy.required(homeNodeName, tier)` to decide which
 *   authority the action requires.
 * - `kind` is `"admin"` for actions that dispatch through the upstream
 *   `admin` tool (`mcp.admin(homeNodeName, action, params, {dryRun})`), or
 *   `"facade"` for actions that fold over one or more bridge-facade calls
 *   (`mcp.setChannel`, `mcp.importContact`, etc.).
 * - `handler` (facade only) runs the per-action dispatch and returns the
 *   summary string content. The gate already validated authority before
 *   invoking the executor — handlers assume authority and just execute.
 * - `parser` (optional) is an early input validator. It receives the
 *   `params` object the agent supplied and returns either an `error`
 *   string (the executor wraps into an error-shaped ToolResult) or the
 *   typed shape to pass downstream.
 */
export interface HomeAdminAction {
  readonly tier: RiskTier;
  readonly kind: "admin" | "facade";
  /**
   * Facade dispatch — required when `kind === "facade"`. Receives the raw
   * params object and returns the content string to surface on the
   * ToolResult. Throws are caught by the top-level executor and mapped
   * to an error-shaped ToolResult (PRD §9.3).
   */
  readonly handler?: (
    mcp: MeshcoreMcpClient,
    params: Record<string, unknown>,
  ) => Promise<string>;
  /**
   * Optional shape validator. Return `{error}` to short-circuit; return
   * `{valid}` to hand the typed params back to `handler` (facade) or
   * straight to `mcp.admin` (admin-tier dispatch).
   */
  readonly parser?: (params: Record<string, unknown>) =>
    | { error: string; valid?: undefined }
    | { error?: undefined; valid: Record<string, unknown> };
}

/**
 * The complete `home_admin` action catalogue. Adding a new home action
 * means one entry here + (optionally) one parser + (for `"facade"` kind)
 * one handler. The agent-facing tool description points at this table via
 * the system prompt — no extra branches added to the executor switch.
 */
export const HOME_ADMIN_ACTIONS: Readonly<Record<string, HomeAdminAction>> = {
  // ---- 7 admin-tool verbs (dispatch via mcp.admin) ----------------------
  reboot: { tier: "destructive", kind: "admin" },
  advert: {
    tier: "benign",
    kind: "admin",
    parser: parseAdvertParams,
  },
  "sync-time": { tier: "benign", kind: "admin" },
  "set-radio": {
    tier: "config",
    kind: "admin",
    parser: parseSetRadioParams,
  },
  "set-tx-power": {
    tier: "config",
    kind: "admin",
    parser: parseSetTxPowerParams,
  },
  "set-name": {
    tier: "config",
    kind: "admin",
    parser: parseSetNameParams,
  },
  "set-location": {
    tier: "config",
    kind: "admin",
    parser: parseSetLocationParams,
  },

  // ---- 9 facade-call verbs (dispatch via mcp.X bridge wrappers) ---------
  "join-channel": {
    tier: "config",
    kind: "facade",
    parser: parseJoinChannelParams,
    handler: async (mcp, params) => {
      const result = await mcp.setChannel({
        name: params.name as string,
        secret: params.secret as string,
        index: params.index as number | undefined,
      });
      return (
        `joined channel index=${result.index} ` +
        `name=${JSON.stringify(result.name)}`
      );
    },
  },
  "join-hashtag-channel": {
    tier: "config",
    kind: "facade",
    parser: parseJoinHashtagChannelParams,
    handler: async (mcp, params) => {
      // Name is already `#`-prefixed by the parser.
      const name = params.name as string;
      const secret = deriveHashtagChannelKey(name);
      const result = await mcp.setChannel({
        name,
        secret,
        index: params.index as number | undefined,
      });
      return (
        `joined hashtag channel index=${result.index} ` +
        `name=${JSON.stringify(result.name)}`
      );
    },
  },
  "import-contact": {
    tier: "config",
    kind: "facade",
    parser: parseImportContactParams,
    handler: async (mcp, params) => {
      const result = await mcp.importContact(params.advertHex as string);
      return `imported contact from ${result.lengthBytes} advert bytes`;
    },
  },
  "remove-contact": {
    tier: "destructive",
    kind: "facade",
    parser: parseTargetParams("remove-contact"),
    handler: async (mcp, params) => {
      const result = await mcp.removeContact(params.target as string);
      return (
        `removed "${result.name}" from contacts ` +
        `(pubkey=${result.publicKey})`
      );
    },
  },
  "share-contact": {
    tier: "config",
    kind: "facade",
    parser: parseTargetParams("share-contact"),
    handler: async (mcp, params) => {
      const result = await mcp.shareContact(params.target as string);
      return (
        `shared "${result.name}"'s advert mesh-wide ` +
        `(pubkey=${result.publicKey})`
      );
    },
  },
  "reset-path": {
    tier: "benign",
    kind: "facade",
    parser: parseTargetParams("reset-path"),
    handler: async (mcp, params) => {
      const result = await mcp.resetContactPath(params.target as string);
      return (
        `cleared cached path to "${result.name}" — next direct send ` +
        `re-discovers (pubkey=${result.publicKey})`
      );
    },
  },
  "set-auto-add-contacts": {
    tier: "config",
    kind: "facade",
    parser: parseSetAutoAddContactsParams,
    handler: async (mcp, params) => {
      const result = await mcp.setAutoAddContacts(params.autoAdd as boolean);
      return `set auto_add_contacts=${result.autoAdd}`;
    },
  },
  "set-contact-path": {
    tier: "config",
    kind: "facade",
    parser: parseSetContactPathParams,
    handler: async (mcp, params) => {
      const result = await mcp.setContactPath(
        params.target as string,
        params.pathHex as string,
      );
      return (
        `set explicit path for "${result.name}" ` +
        `(pubkey=${result.publicKey} bytes=${result.pathHex.length / 2})`
      );
    },
  },
  "export-contact": {
    tier: "read",
    kind: "facade",
    parser: parseExportContactParams,
    handler: async (mcp, params) => {
      const target = params.target as string | undefined;
      const result = await mcp.exportContact(target);
      return (
        `exported "${result.name}" pubkey=${result.publicKey} ` +
        `advert_bytes=${result.advertHex.length / 2} ` +
        `advert_hex=${result.advertHex}`
      );
    },
  },
};

/**
 * Inputs to {@link createTools} — the bridge dependencies the executor closes
 * over. The factory pattern keeps the seam pure (no module-level state) so
 * `bridge.ts` can construct one per process startup and tests can construct one
 * per scenario.
 */
export interface CreateToolsInputs {
  /** The connected `meshcore-mcp` client — the device layer transport (PRD §3). */
  mcp: MeshcoreMcpClient;
  /** The rolling event log fed by M1 ingestion — backs `recent_activity` (PRD §7 note). */
  eventLog: EventLog;
  /**
   * The home node's advertised name. Used by `home_admin` to dispatch
   * actions against the home node (the upstream `admin` tool keys on
   * `node`), and by `remote_admin` to reject calls that would target the
   * home node by mistake (the agent should use `home_admin` for that).
   * Required — production wires from `MeshSurvey.home.name` at startup;
   * tests must supply it explicitly.
   */
  homeNodeName: string;
  /**
   * The bridge's per-turn outcome recorder. Called by `report_outcome` with the
   * decoded {@link TurnOutcome}; the bridge persists it (audit log, refractory
   * arming, etc.). The callback returning a promise lets later milestones
   * extend it without reshaping this seam.
   */
  recordOutcome: (outcome: TurnOutcome) => void | Promise<void>;
  /**
   * Upper bound (chars) on `send_mesh_message` text. The MeshCore mobile
   * client caps at 142 — over-limit sends are rejected at the bridge with
   * an actionable error instead of landing as a silent device timeout the
   * agent has to guess at. The cap is surfaced in the tool description so
   * the agent knows it at prompt time.
   *
   * Optional so tests can omit it; defaults to {@link Infinity} (no cap),
   * which keeps the existing test corpus unchanged. Production wires
   * `config.messageMaxChars` from {@link ElmerConfig}.
   */
  messageMaxChars?: number;
  /**
   * Returns `true` iff a non-error, non-refractory-blocked
   * `send_mesh_message` has succeeded in the current turn. Used by
   * `report_outcome` to **enforce the reply→send invariant**: an agent
   * cannot report `decision: "reply"` without having actually
   * transmitted, because the agent's free-form text output never
   * reaches operators (only `send_mesh_message` does). Without this
   * gate the agent can silently regress to chatbot semantics — emit a
   * helpful-looking assistant message, report `reply`, the operator
   * gets nothing.
   *
   * The bridge maintains the underlying flag in `src/index.ts` via the
   * coalescer's `onToolResult` hook; this callback exposes a read to
   * the tool handler without coupling them. Optional so tests omit it;
   * absent ⇒ the invariant is not enforced (legacy behavior, kept for
   * unit tests of the facade that don't construct a full
   * coalescer + bridge wire-up).
   */
  turnHadSuccessfulSend?: () => boolean;
  /**
   * Returns the set of `target` strings the agent has successfully sent
   * to via `send_mesh_message` in the current turn (non-error, non-
   * refractory-blocked). Used by `report_outcome` to **enforce the
   * reply-target invariant** on contact (DM) turns: if the agent
   * reports `decision: "reply"` on a DM turn, at least one of those
   * successful sends must have targeted the DM's sender (the
   * `ctx.contactKey`). Without this guard the agent can silently cross
   * wires — observed in a production incident where a device admin-
   * reply leaked as a DM turn, the agent assumed it was follow-up
   * context for the prior operator request, and re-sent the same
   * confirmation to the original operator (who got the message twice).
   *
   * Match is case-insensitive bidirectional prefix: either the target
   * starts with the contact key or the contact key starts with the
   * target (mirroring the existing operator-pubkey matcher).
   *
   * The bridge maintains the set in `src/index.ts` via the coalescer's
   * `onToolResult` hook; this callback exposes a read to the tool
   * handler without coupling them. Optional so tests omit it; absent ⇒
   * the invariant is not enforced (legacy behavior, kept for unit
   * tests of the facade that don't construct a full coalescer +
   * bridge wire-up).
   */
  turnReplyTargets?: () => ReadonlySet<string>;
}

/** The shape {@link createTools} returns — the registry + dispatcher pair. */
export interface CreatedTools {
  /** The {@link CustomToolDef} array to pass to `beta.agents.create({ tools })`. */
  tools: CustomToolDef[];
  /** The dispatcher the bridge passes into `AgentSession.runTurn`. */
  executor: ToolExecutor;
}

/**
 * Build the agent's custom tool definitions plus the executor that dispatches
 * calls to them — the PRD §7 facade. The returned `tools` and `executor` are
 * designed to be passed straight into the bootstrap path
 * (`beta.agents.create({ tools })`) and `AgentSession.runTurn(..., executor)`
 * respectively.
 *
 * The factory does **no** I/O at construction time; it captures `mcp` /
 * `eventLog` / `recordOutcome` / `homeNodeName` in closures so per-call
 * dispatch routes directly without re-resolving them.
 */
export function createTools(inputs: CreateToolsInputs): CreatedTools {
  const messageMaxChars = inputs.messageMaxChars ?? Infinity;
  const sendMeshMessageDef = buildSendMeshMessageDef(messageMaxChars);
  const tools: CustomToolDef[] = [
    HOME_STATUS_DEF,
    HOME_CONTACTS_DEF,
    HOME_CHANNELS_DEF,
    HOME_ADMIN_DEF,
    REMOTE_STATUS_DEF,
    REMOTE_ADMIN_DEF,
    REMOTE_CREDENTIAL_DEF,
    sendMeshMessageDef,
    RECENT_ACTIVITY_DEF,
    REPORT_OUTCOME_DEF,
  ];

  const executor: ToolExecutor = async (name, input, ctx) => {
    try {
      switch (name) {
        case TOOL_NAMES.HOME_STATUS:
          return await handleHomeStatus(inputs.mcp);
        case TOOL_NAMES.HOME_CONTACTS:
          return await handleHomeContacts(inputs.mcp);
        case TOOL_NAMES.HOME_CHANNELS:
          return await handleHomeChannels(inputs.mcp);
        case TOOL_NAMES.HOME_ADMIN:
          return await handleHomeAdmin(inputs.mcp, input, inputs.homeNodeName);
        case TOOL_NAMES.REMOTE_STATUS:
          return await handleRemoteStatus(inputs.mcp, input);
        case TOOL_NAMES.REMOTE_ADMIN:
          return await handleRemoteAdmin(
            inputs.mcp,
            input,
            inputs.homeNodeName,
          );
        case TOOL_NAMES.REMOTE_CREDENTIAL:
          return await handleRemoteCredential(inputs.mcp, input);
        case TOOL_NAMES.RECENT_ACTIVITY:
          return await handleRecentActivity(inputs.eventLog, input);
        case TOOL_NAMES.SEND_MESH_MESSAGE:
          return await handleSendMeshMessage(
            inputs.mcp,
            input,
            messageMaxChars,
          );
        case TOOL_NAMES.REPORT_OUTCOME:
          return await handleReportOutcome(
            inputs.recordOutcome,
            input,
            ctx,
            inputs.turnHadSuccessfulSend,
            inputs.turnReplyTargets,
          );
        default:
          return errorResult(
            `unknown tool "${name}" — not part of the elmer facade`,
          );
      }
    } catch (err) {
      // PRD §9.3: never throw across the boundary. Any error a handler missed
      // (e.g. an MCP transport failure surfaced by callStructured) is mapped
      // to an error-shaped ToolResult.
      return errorResult(describeError(err), { tool: name, ctx });
    }
  };

  return { tools, executor };
}

// ---------------------------------------------------------------------------
// Tool definitions — PRD §7 table. JSON Schema is minimal but explicit; the
// executor re-validates so a malformed input surfaces a clear error string
// rather than crashing.
// ---------------------------------------------------------------------------

const HOME_STATUS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.HOME_STATUS,
  description:
    "Health snapshot of the home node: name, role, **firmware** " +
    "(hardware model + build date), full **radio** config (freq, BW, " +
    "SF, CR, txPower + max), battery (mV), uptime, tx queue, device " +
    "clock, advertised location (if set), auto-add-contacts setting, " +
    "and packet/radio counters. Read-only, no airtime. Use to answer " +
    '"what hardware am I on?", "what\'s my SF?", "where am I?", and ' +
    "similar — for a remote node use `remote_status` instead.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

const HOME_CONTACTS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.HOME_CONTACTS,
  description:
    "List the home node and the known contact roster with last-heard " +
    "times. Useful to resolve a name to a key, or to spot a quiet node. " +
    "Read-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

const HOME_CHANNELS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.HOME_CHANNELS,
  description:
    "List the channel slots configured on the home radio: slot index + " +
    "display name. Secrets are never returned. Use to answer \"what " +
    'channels do I know?" or to check whether a named channel is ' +
    "already configured. To add a channel, use `home_admin` with " +
    'action `"join-channel"` (private, shared secret) or ' +
    '`"join-hashtag-channel"` (public, key derived from the name). ' +
    "Read-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

/**
 * `home_admin` tool def. The Anthropic API caps `tools[].description` at
 * 1024 chars, so the per-action catalogue lives in the **system prompt
 * body** (see `src/agent/prompt.ts`'s catalogue interpolation). This
 * description stays compact and points the agent at that section.
 */
const HOME_ADMIN_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.HOME_ADMIN,
  description:
    "Run one administrative action on the home node. `action` names the " +
    "action (e.g. `reboot`, `set-radio`, `join-channel`, " +
    "`import-contact`); see the home admin action catalogue section in " +
    "your system prompt for the full list with tier + params. `params` " +
    "is the per-action param object (shape varies — consult the " +
    "catalogue). Some actions are local-only (no airtime), some touch " +
    "the radio config, and some transmit on the mesh. For remote nodes " +
    "use `remote_admin` instead.",
  input_schema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        description:
          "The home admin action name (hyphenated). See the catalogue in your system prompt.",
      },
      params: {
        type: "object",
        description: "Per-action params.",
      },
    },
    required: ["action"],
  },
};

const REMOTE_STATUS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.REMOTE_STATUS,
  description:
    "Per-node health snapshot of a remote contact: battery, uptime, " +
    "radio config, tx queue, last-heard. Queries the remote node " +
    "directly — consumes airtime and times out when the node is " +
    "unreachable. Returns no link-quality data; for RSSI / SNR see " +
    "`recent_activity`. For the home node use `home_status` instead.",
  input_schema: {
    type: "object",
    properties: {
      node: {
        type: "string",
        description:
          "Node identifier: a contact display name or a hex public-key prefix.",
      },
    },
    required: ["node"],
  },
};

/**
 * `remote_admin` tool def. As with `home_admin`, the upstream admin
 * catalogue (~4.4 KB at meshcore-mcp 0.1.4) lives in the system prompt
 * body. This description stays compact and points the agent at the
 * catalogue section.
 */
const REMOTE_ADMIN_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.REMOTE_ADMIN,
  description:
    "Run one admin command on a remote node. `node` is the remote (name " +
    "or hex prefix) — not the home node; use `home_admin` for home. " +
    "`command` is the command name (see the remote admin command " +
    "catalogue section in your system prompt for the full list with " +
    "tier + scope + params). `params` is the per-command param object. " +
    "Set `dryRun: true` for a preview without contacting the device.",
  input_schema: {
    type: "object",
    properties: {
      node: {
        type: "string",
        description:
          "Remote node identifier: contact name or hex public-key prefix.",
      },
      command: {
        type: "string",
        description:
          "The admin command name. See the catalogue in your system prompt.",
      },
      params: {
        type: "object",
        description: "Per-command params.",
      },
      dryRun: {
        type: "boolean",
        description:
          "If true, return a preview without contacting the device.",
      },
    },
    required: ["node", "command"],
  },
};

const REMOTE_CREDENTIAL_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.REMOTE_CREDENTIAL,
  description:
    "Manage the BRIDGE'S LOCAL CACHE of login credentials for a remote " +
    "`node`. Does NOT change the node's own password; nothing transmits " +
    "on the mesh. `action: \"set\"` stores a `password` (max 256 chars) " +
    "the bridge uses for subsequent admin / telemetry calls to that " +
    "node; overwrites any existing entry. `action: \"forget\"` drops the " +
    "stored entry (no-op when nothing was stored). MeshCore has two " +
    "tiers: `guest` (read-only — telemetry, status) and `admin` (also " +
    "state-changing commands). The operator picks which to give; you " +
    "can't tell them apart. With a guest password `remote_status` works " +
    "but `remote_admin` fails at login. NEVER ECHO the password back.",
  input_schema: {
    type: "object",
    properties: {
      node: {
        type: "string",
        description:
          "Contact identifier of the target node: display name, or hex public-key prefix.",
      },
      action: {
        type: "string",
        enum: ["set", "forget"],
        description:
          "`set` stores the password; `forget` drops the stored entry.",
      },
      password: {
        type: "string",
        description:
          "Login password to store (max 256 chars). Required when action is `set`; omitted for `forget`.",
      },
    },
    required: ["node", "action"],
  },
};

const RECENT_ACTIVITY_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.RECENT_ACTIVITY,
  description:
    "Recent verified mesh traffic (channel + DM messages) with per-frame " +
    'rssi / snr / direction when present. Pass `since` as a relative ' +
    'duration (`"30m"`, `"2h"`) or an ISO timestamp; omit for the ' +
    "full retained log. This is where link-quality data lives — use it " +
    "for \"what's my signal?\" questions, not `remote_status`. " +
    "Read-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {
      since: {
        type: "string",
        description:
          "Optional cutoff: a relative duration like \"30m\" / \"2h\", or an ISO 8601 timestamp.",
      },
    },
  },
};

/**
 * Build the `send_mesh_message` tool def with the configured `messageMaxChars`
 * baked into the description. The agent sees the cap at prompt time and the
 * bridge enforces the same number at the executor seam — one source of truth
 * threaded through.
 */
function buildSendMeshMessageDef(messageMaxChars: number): CustomToolDef {
  const capClause = Number.isFinite(messageMaxChars)
    ? `\`text\` is capped at ${messageMaxChars} characters; over-cap calls ` +
      "return an error, so trim before sending."
    : "`text` should be short; long messages risk silent timeouts on the wire.";
  const textCapClause = Number.isFinite(messageMaxChars)
    ? `The message text (max ${messageMaxChars} characters).`
    : "The message text (keep short).";
  return {
    type: "custom",
    name: TOOL_NAMES.SEND_MESH_MESSAGE,
    description:
      `Transmit a text message on the mesh. \`target\` is a contact (name ` +
      `or hex public-key prefix) or a channel (\`#name\`, \`#index\`, or a ` +
      `bare numeric index). ${capClause} Set \`confirm: true\` to wait for ` +
      `a delivery ack on a DM (no-op for channels). Consumes shared airtime ` +
      `— only send when a reply is warranted.`,
    input_schema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "A contact (name or hex public-key prefix) or a channel (\"#name\", \"#index\", or a bare channel index).",
        },
        text: {
          type: "string",
          description: textCapClause,
        },
        confirm: {
          type: "boolean",
          description:
            "Wait for and report the delivery ack — direct messages only; ignored for channels.",
        },
      },
      required: ["target", "text"],
    },
  };
}

const REPORT_OUTCOME_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.REPORT_OUTCOME,
  description:
    "Required terminator — call exactly once at the end of every turn " +
    "with the decision (`reply`, `ignore`, or `hold`) and a one-line " +
    "reason. Does not transmit.",
  input_schema: {
    type: "object",
    properties: {
      decision: {
        type: "string",
        enum: ["reply", "ignore", "hold"],
        description: "The turn decision.",
      },
      reason: {
        type: "string",
        description: "A one-line justification.",
      },
    },
    required: ["decision", "reason"],
  },
};

// ---------------------------------------------------------------------------
// Per-tool handlers — keep summaries compact (PRD §7 "summarize large results
// rather than dumping raw frames"). Each returns a {@link ToolResult}; the
// top-level executor wraps any unhandled throw into an error-shaped result.
// ---------------------------------------------------------------------------

/** `home_status` — read the home node and summarize. */
async function handleHomeStatus(
  mcp: MeshcoreMcpClient,
): Promise<ToolResult> {
  const health = await mcp.getNodeHealth();
  return { content: summarizeNodeHealth(health) };
}

/** `home_contacts` — survey the mesh and summarize. */
async function handleHomeContacts(
  mcp: MeshcoreMcpClient,
): Promise<ToolResult> {
  const survey = await mcp.surveyMesh();
  return { content: summarizeSurvey(survey) };
}

/**
 * `home_channels` — read the home radio's channel slot roster. The
 * summarizer explicitly **drops the secret** field on each slot: the
 * bridge does not surface channel secrets through any agent-visible
 * surface, regardless of turn authority.
 */
async function handleHomeChannels(
  mcp: MeshcoreMcpClient,
): Promise<ToolResult> {
  const slots = await mcp.getChannels();
  return { content: summarizeChannels(slots) };
}

/**
 * `home_admin` — dispatch one home-scoped admin action via the
 * {@link HOME_ADMIN_ACTIONS} registry. The M8 admin gate gates this call
 * (looking up `tier` per action in the same registry) **before** this
 * handler runs — by the time we get here, authority is established and
 * the handler just executes.
 */
async function handleHomeAdmin(
  mcp: MeshcoreMcpClient,
  input: unknown,
  homeNodeName: string,
): Promise<ToolResult> {
  const parsed = parseHomeAdminInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);

  const entry = HOME_ADMIN_ACTIONS[parsed.action];
  if (entry === undefined) {
    return errorResult(
      `home_admin: unknown action "${parsed.action}" — see the home admin ` +
        `action catalogue in your system prompt for the valid set`,
    );
  }

  // Per-action input validation (parser is optional — actions like
  // `reboot` and `sync-time` take no params).
  let params = parsed.params;
  if (entry.parser !== undefined) {
    const v = entry.parser(params);
    if (v.error !== undefined) return errorResult(v.error);
    params = v.valid;
  }

  if (entry.kind === "facade") {
    if (entry.handler === undefined) {
      return errorResult(
        `home_admin: facade action "${parsed.action}" has no handler ` +
          `(internal misconfiguration)`,
      );
    }
    const content = await entry.handler(mcp, params);
    return { content };
  }

  // kind === "admin" — dispatch through the upstream admin tool, keyed on
  // the home node name. The dryRun flag is honored when supplied (the
  // schema permits it via the open `params` object; absent ⇒ live call).
  const dryRun = readBoolProp(parsed.raw, "dryRun");
  const result = await mcp.admin(homeNodeName, parsed.action, params, {
    dryRun,
  });
  return { content: summarizeAdminResult(result) };
}

/** `remote_status` — read a remote node's NodeHealth via meshcore-mcp. */
async function handleRemoteStatus(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseRemoteStatusInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const health = await mcp.getNodeHealth(parsed.node);
  return { content: summarizeNodeHealth(health) };
}

/**
 * `remote_admin` — passthrough to `meshcore-mcp`'s `admin` for a remote
 * node. Rejects calls that resolve to the home node (the agent should use
 * `home_admin` for that — the home-vs-remote scope is part of the
 * surface).
 *
 * Gating (per-node policy, operator authority, confirmation) happens in
 * the M8 wrap (`src/admin/index.ts`) before this handler runs.
 */
async function handleRemoteAdmin(
  mcp: MeshcoreMcpClient,
  input: unknown,
  homeNodeName: string,
): Promise<ToolResult> {
  const parsed = parseRemoteAdminInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  if (isHomeNode(parsed.node, homeNodeName)) {
    return errorResult(
      `remote_admin: \`node\` "${parsed.node}" resolves to the home node — ` +
        `use home_admin for home-node actions`,
    );
  }
  const result = await mcp.admin(parsed.node, parsed.command, parsed.params, {
    dryRun: parsed.dryRun,
  });
  return { content: summarizeAdminResult(result) };
}

/**
 * Return true iff `node` names the home node — either matches
 * `homeNodeName` case-insensitively, or is the literal `"home"`. The
 * literal is a convenience so an agent that types `home` in the wrong
 * slot gets redirected to `home_admin` instead of silently re-resolving
 * to a fragile heuristic on the device side.
 */
function isHomeNode(node: string, homeNodeName: string): boolean {
  const norm = node.trim().toLowerCase();
  if (norm === "home") return true;
  return norm === homeNodeName.trim().toLowerCase();
}

/**
 * `remote_credential` — manage the bridge's local cache of login passwords
 * for a remote node. `action: "set"` stores; `action: "forget"` drops.
 * Does NOT transmit; does NOT change the node's own password.
 *
 * Gating happens in the M8 wrap (`src/admin/index.ts`); this handler
 * just dispatches once authority has been validated.
 */
async function handleRemoteCredential(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseRemoteCredentialInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  if (parsed.action === "set") {
    // password is guaranteed defined by the parser when action === "set".
    const result = await mcp.setCredential(parsed.node, parsed.password!);
    return { content: `stored credential for ${result.node}` };
  }
  const result = await mcp.forgetCredential(parsed.node);
  return {
    content: result.removed
      ? `forgot credential for ${result.node}`
      : `no stored credential for ${result.node} (no-op)`,
  };
}

/** `recent_activity` — read the local event log (NOT meshcore-mcp). */
async function handleRecentActivity(
  eventLog: EventLog,
  input: unknown,
): Promise<ToolResult> {
  // Resolve a relative `since` against the event log's injected clock — never
  // wall-clock (PRD §9.1). This is what keeps the read path exercisable in
  // virtual time alongside the rest of the bridge.
  const parsed = parseRecentActivityInput(input, eventLog.now());
  if (parsed.error !== undefined) return errorResult(parsed.error);

  const events =
    parsed.cutoff === undefined ? eventLog.recent() : eventLog.since(parsed.cutoff);
  return { content: summarizeRecentActivity(events) };
}

/** `send_mesh_message` — transmit on the mesh via meshcore-mcp. */
async function handleSendMeshMessage(
  mcp: MeshcoreMcpClient,
  input: unknown,
  messageMaxChars: number,
): Promise<ToolResult> {
  const parsed = parseSendMessageInput(input, messageMaxChars);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const result = await mcp.sendMessage(parsed.target, parsed.text, {
    confirm: parsed.confirm,
  });
  return { content: summarizeSendResult(result) };
}

/**
 * Derive a hashtag channel's key — first 16 bytes of SHA-256 over the
 * `#`-prefixed name. The input is expected to already include the `#`
 * (the parser normalizes). Output is lowercase hex, 32 chars.
 */
function deriveHashtagChannelKey(prefixedName: string): string {
  return createHash("sha256")
    .update(prefixedName, "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * `report_outcome` — the control terminator (PRD §7). Never touches
 * `meshcore-mcp`. Passes the decoded {@link TurnOutcome} to the injected
 * recorder and also surfaces it on {@link ToolResult.outcome} so the
 * {@link ManagedAgentSession} adapter can capture it through either path.
 *
 * **Enforces the reply→send invariant.** When `turnHadSuccessfulSend` is
 * supplied and the agent reports `decision: "reply"` without a
 * successful `send_mesh_message` having run in the same turn, the
 * handler returns an error-shaped `ToolResult` and does **not**
 * record the outcome. The agent sees the error, can correct within
 * the same turn (call `send_mesh_message`, then re-call
 * `report_outcome`), and the operator stops getting silent failures
 * caused by the agent treating its free-form assistant text as the
 * reply (chatbot-semantics regression).
 *
 * The guard is structural rather than prompt-only: the system prompt
 * already spells the rule out, but observed regressions confirmed the
 * passive warning wasn't enough. Now the rule is enforced at the
 * tool boundary — the agent literally cannot terminate the turn with
 * a fake reply.
 */
async function handleReportOutcome(
  recordOutcome: CreateToolsInputs["recordOutcome"],
  input: unknown,
  ctx: TurnContext,
  turnHadSuccessfulSend: CreateToolsInputs["turnHadSuccessfulSend"],
  turnReplyTargets: CreateToolsInputs["turnReplyTargets"],
): Promise<ToolResult> {
  const parsed = parseReportOutcomeInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  if (
    parsed.decision === "reply" &&
    turnHadSuccessfulSend !== undefined &&
    !turnHadSuccessfulSend()
  ) {
    return errorResult(
      "cannot report decision='reply' — no successful " +
        "send_mesh_message in this turn. Your free-form text output " +
        "does NOT reach the mesh; only send_mesh_message does. Either " +
        "(a) call send_mesh_message now to actually transmit, then " +
        "re-call report_outcome with decision='reply', OR " +
        "(b) if the send was blocked (refractory, transport error) or " +
        "you decided not to transmit, use decision='ignore' or 'hold' " +
        "instead.",
    );
  }
  // Reply-target guard for contact (DM) turns: the agent must have
  // sent to the DM's sender. Catches the "device admin-reply leaked as
  // a DM turn → agent cross-wired and re-sent to the previous DM
  // sender" failure mode. Channel turns are not gated here — operators
  // on a shared channel can legitimately get DM'd back in some flows.
  if (
    parsed.decision === "reply" &&
    ctx.kind === "contact" &&
    ctx.contactKey !== undefined &&
    ctx.contactKey !== "" &&
    turnReplyTargets !== undefined
  ) {
    const targets = turnReplyTargets();
    if (!targetsMatchContact(targets, ctx.contactKey)) {
      const sentTo = Array.from(targets).join(", ") || "(none)";
      return errorResult(
        "cannot report decision='reply' — no send_mesh_message in this " +
          "turn targeted the DM sender. The current turn is a DM from " +
          `${ctx.contactKey}, but your sends went to: ${sentTo}. ` +
          "Either (a) call send_mesh_message with " +
          `target: "${ctx.contactKey}" (or the sender's display name), ` +
          "then re-call report_outcome with decision='reply', OR " +
          "(b) if the DM doesn't warrant a reply (device echo, " +
          "automated ack, off-topic), use decision='ignore' instead.",
      );
    }
  }
  const outcome: TurnOutcome = {
    decision: parsed.decision,
    reason: parsed.reason,
  };
  await recordOutcome(outcome);
  return { content: "ok", outcome };
}

/**
 * Reply-target match for a DM turn. The agent's send target is whatever
 * string it passed (display name OR hex prefix); `ctx.contactKey` is
 * the hex pubkey prefix the device emitted. Either may be a prefix of
 * the other, and matching is case-insensitive after trimming — same
 * shape the operator-pubkey allowlist matcher uses.
 *
 * A display-name target (e.g. `"alice"`) is also accepted when it
 * appears in the send set; we cannot cheaply verify it resolves to the
 * same contact as `contactKey` here without a roster lookup, so we
 * accept it on the principle that the send target itself was
 * resolvable by `meshcore-mcp` (the send wouldn't have succeeded
 * otherwise) and a deliberate-but-wrong target is a separate problem
 * the audit log will surface. The structural failure mode this guard
 * catches — an agent that didn't even *try* to send to the DM sender
 * — needs only this looser check.
 */
function targetsMatchContact(
  targets: ReadonlySet<string>,
  contactKey: string,
): boolean {
  const keyLc = contactKey.trim().toLowerCase();
  if (keyLc === "") return false;
  for (const raw of targets) {
    const t = raw.trim().toLowerCase();
    if (t === "") continue;
    // Hex prefix bidirectional match (operator-pubkey style).
    if (/^[0-9a-f]+$/.test(t)) {
      if (t.startsWith(keyLc) || keyLc.startsWith(t)) return true;
      continue;
    }
    // Non-hex target — almost certainly a display name. Accept it; the
    // send succeeded so meshcore-mcp resolved it to a contact. We can't
    // cheaply prove it's the SAME contact as contactKey, but a wrong-
    // display-name send is a different failure mode (audit-grep-able)
    // than the cross-wired-target this guard exists for.
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Input parsing — minimal but explicit, matching the input_schemas above. Each
// parser returns either the typed fields or an `error` string the executor
// wraps into an error-shaped ToolResult.
// ---------------------------------------------------------------------------

/** Pull a property off a plain-object input, or `undefined`. */
function readProp(input: unknown, key: string): unknown {
  if (input === null || typeof input !== "object") return undefined;
  return (input as Record<string, unknown>)[key];
}

/** Pull a boolean prop off an input object, or `undefined` when absent. */
function readBoolProp(input: unknown, key: string): boolean | undefined {
  const v = readProp(input, key);
  return typeof v === "boolean" ? v : undefined;
}

interface RecentActivityParse {
  /** Resolved cutoff in injected-clock ms, or undefined for "all retained". */
  cutoff?: number;
  /** A diagnostic message; presence indicates failure. */
  error?: string;
}

/**
 * `recent_activity` — `{ since? }` as ISO ts or `"30m"`/`"2h"` relative.
 *
 * @param now - The injected-clock "now" the relative form resolves against.
 *   Always supplied by the handler (the {@link EventLog}'s `now()`); a default
 *   is intentionally not provided to keep this seam time-domain-honest.
 */
function parseRecentActivityInput(
  input: unknown,
  now: number,
): RecentActivityParse {
  const since = readProp(input, "since");
  if (since === undefined || since === null) return {};
  if (typeof since !== "string") {
    return { error: "`since` must be a string (relative duration or ISO timestamp)" };
  }
  const trimmed = since.trim();
  if (trimmed === "") return {};

  // Relative duration first (the preferred form per PRD §7 table).
  const rel = parseRelativeDurationMs(trimmed);
  if (rel !== undefined) {
    return { cutoff: now - rel };
  }

  // ISO timestamp fallback — `Date.parse` is allowed here: it parses a literal
  // string into an absolute ms (a unit conversion), not "current time".
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return { cutoff: parsed };
  }

  return {
    error:
      `\`since\` "${trimmed}" is neither a relative duration (e.g. "30m", "2h") ` +
      `nor a valid ISO timestamp`,
  };
}

/**
 * Parse `"30m"`, `"2h"`, `"45s"`, `"7d"`. Returns ms, or `undefined` for an
 * unrecognized form. Lifted to a small helper so the executor stays readable.
 */
function parseRelativeDurationMs(raw: string): number | undefined {
  const m = /^(\d+)\s*(s|m|h|d)$/i.exec(raw);
  if (m === null) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  const mult =
    unit === "s"
      ? 1_000
      : unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : undefined;
  if (mult === undefined) return undefined;
  return n * mult;
}

interface RemoteStatusParse {
  node: string;
  error?: string;
}

function parseRemoteStatusInput(input: unknown): RemoteStatusParse {
  const node = readProp(input, "node");
  if (typeof node !== "string" || node.trim() === "") {
    return {
      node: "",
      error: "`node` is required — a name or hex public-key prefix",
    };
  }
  return { node: node.trim() };
}

interface SendMessageParse {
  target: string;
  text: string;
  confirm?: boolean;
  error?: string;
}

function parseSendMessageInput(
  input: unknown,
  messageMaxChars: number,
): SendMessageParse {
  const target = readProp(input, "target");
  const text = readProp(input, "text");
  const confirm = readProp(input, "confirm");
  if (typeof target !== "string" || target.trim() === "") {
    return {
      target: "",
      text: "",
      error: "`target` is required — a contact or channel reference",
    };
  }
  if (typeof text !== "string" || text.length === 0) {
    return {
      target: "",
      text: "",
      error: "`text` is required — the message body to transmit",
    };
  }
  if (text.length > messageMaxChars) {
    return {
      target: "",
      text: "",
      // Naming the limit, the actual length, and what to do about it lets
      // the agent shrink the reply and retry without guessing at the cause
      // (PRD §9.3 — failures are actionable, not opaque).
      error:
        `\`text\` is ${text.length} chars, over the ${messageMaxChars}-char ` +
        `mesh message limit. Tighten the message and try again — longer ` +
        `texts are silently dropped or time out on the wire.`,
    };
  }
  if (confirm !== undefined && typeof confirm !== "boolean") {
    return {
      target: "",
      text: "",
      error: "`confirm` must be a boolean when present",
    };
  }
  return { target: target.trim(), text, confirm };
}

interface RemoteAdminParse {
  node: string;
  command: string;
  params?: Record<string, unknown>;
  dryRun?: boolean;
  error?: string;
}

function parseRemoteAdminInput(input: unknown): RemoteAdminParse {
  const node = readProp(input, "node");
  const command = readProp(input, "command");
  const params = readProp(input, "params");
  const dryRun = readProp(input, "dryRun");

  if (typeof node !== "string" || node.trim() === "") {
    return {
      node: "",
      command: "",
      error: "`node` is required — a remote node name or hex public-key prefix",
    };
  }
  if (typeof command !== "string" || command.trim() === "") {
    return {
      node: "",
      command: "",
      error: "`command` is required — see the device layer's command catalogue",
    };
  }
  if (
    params !== undefined &&
    (typeof params !== "object" || params === null || Array.isArray(params))
  ) {
    return {
      node: "",
      command: "",
      error: "`params` must be an object when present",
    };
  }
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    return {
      node: "",
      command: "",
      error: "`dryRun` must be a boolean when present",
    };
  }
  return {
    node: node.trim(),
    command: command.trim(),
    params: params as Record<string, unknown> | undefined,
    dryRun,
  };
}

interface HomeAdminParse {
  action: string;
  params: Record<string, unknown>;
  /** The full raw input object — used to read `dryRun` for `kind: "admin"` actions. */
  raw: unknown;
  error?: string;
}

function parseHomeAdminInput(input: unknown): HomeAdminParse {
  const action = readProp(input, "action");
  const params = readProp(input, "params");
  if (typeof action !== "string" || action.trim() === "") {
    return {
      action: "",
      params: {},
      raw: input,
      error:
        "`action` is required — see the home admin action catalogue in your system prompt",
    };
  }
  if (
    params !== undefined &&
    (typeof params !== "object" || params === null || Array.isArray(params))
  ) {
    return {
      action: "",
      params: {},
      raw: input,
      error: "`params` must be an object when present",
    };
  }
  return {
    action: action.trim(),
    params: (params as Record<string, unknown> | undefined) ?? {},
    raw: input,
  };
}

interface RemoteCredentialParse {
  node: string;
  action: "set" | "forget";
  /** Required for action=set; absent for action=forget. */
  password?: string;
  error?: string;
}

/** Maximum password length, matched verbatim from meshcore-mcp's `set_credential` schema. */
const MAX_NODE_PASSWORD_LENGTH = 256;

function parseRemoteCredentialInput(input: unknown): RemoteCredentialParse {
  const node = readProp(input, "node");
  const action = readProp(input, "action");
  const password = readProp(input, "password");

  if (typeof node !== "string" || node.trim() === "") {
    return {
      node: "",
      action: "forget",
      error: "`node` is required — a contact name or hex public-key prefix",
    };
  }
  if (action !== "set" && action !== "forget") {
    return {
      node: "",
      action: "forget",
      error: '`action` is required and must be "set" or "forget"',
    };
  }
  if (action === "set") {
    if (typeof password !== "string" || password.length === 0) {
      return {
        node: "",
        action: "set",
        error:
          '`password` is required when action is "set" — the login password to store',
      };
    }
    if (password.length > MAX_NODE_PASSWORD_LENGTH) {
      return {
        node: "",
        action: "set",
        error: `\`password\` must be at most ${MAX_NODE_PASSWORD_LENGTH} characters (device-layer limit)`,
      };
    }
    return { node: node.trim(), action: "set", password };
  }
  return { node: node.trim(), action: "forget" };
}

interface ReportOutcomeParse {
  decision: TurnOutcome["decision"];
  reason: string;
  error?: string;
}

function parseReportOutcomeInput(input: unknown): ReportOutcomeParse {
  const decision = readProp(input, "decision");
  const reason = readProp(input, "reason");
  if (decision !== "reply" && decision !== "ignore" && decision !== "hold") {
    return {
      decision: "ignore",
      reason: "",
      error:
        "`decision` is required and must be one of \"reply\" | \"ignore\" | \"hold\"",
    };
  }
  if (typeof reason !== "string" || reason.trim() === "") {
    return {
      decision: "ignore",
      reason: "",
      error: "`reason` is required — a one-line justification",
    };
  }
  return { decision, reason };
}

// ---------------------------------------------------------------------------
// HOME_ADMIN action parsers — small typed shape validators, one per action
// that takes structured params. Each returns `{error}` or `{valid: ...}`
// per the {@link HomeAdminAction.parser} contract.
// ---------------------------------------------------------------------------

/** `advert({mode: "flood"|"zerohop"})` */
function parseAdvertParams(params: Record<string, unknown>) {
  const mode = params.mode;
  if (mode !== "flood" && mode !== "zerohop") {
    return { error: 'advert `mode` must be "flood" or "zerohop"' };
  }
  return { valid: { mode } as Record<string, unknown> };
}

/** `set-radio({freqMhz, bwKhz, sf, cr})` — all numeric, all required. */
function parseSetRadioParams(params: Record<string, unknown>) {
  const fields: Array<[string, unknown]> = [
    ["freqMhz", params.freqMhz],
    ["bwKhz", params.bwKhz],
    ["sf", params.sf],
    ["cr", params.cr],
  ];
  for (const [name, value] of fields) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return {
        error: `set-radio \`${name}\` must be a finite number`,
      };
    }
  }
  return {
    valid: {
      freqMhz: params.freqMhz,
      bwKhz: params.bwKhz,
      sf: params.sf,
      cr: params.cr,
    } as Record<string, unknown>,
  };
}

/** `set-tx-power({dbm})` */
function parseSetTxPowerParams(params: Record<string, unknown>) {
  const dbm = params.dbm;
  if (typeof dbm !== "number" || !Number.isFinite(dbm)) {
    return { error: "set-tx-power `dbm` must be a finite number" };
  }
  return { valid: { dbm } as Record<string, unknown> };
}

/** `set-name({name})` */
function parseSetNameParams(params: Record<string, unknown>) {
  const name = params.name;
  if (typeof name !== "string" || name.trim() === "") {
    return { error: "set-name `name` must be a non-empty string" };
  }
  return { valid: { name: name.trim() } as Record<string, unknown> };
}

/** `set-location({lat, lon})` */
function parseSetLocationParams(params: Record<string, unknown>) {
  const lat = params.lat;
  const lon = params.lon;
  if (typeof lat !== "number" || !Number.isFinite(lat)) {
    return { error: "set-location `lat` must be a finite number" };
  }
  if (typeof lon !== "number" || !Number.isFinite(lon)) {
    return { error: "set-location `lon` must be a finite number" };
  }
  return { valid: { lat, lon } as Record<string, unknown> };
}

/** `join-channel({name, secret, index?})` */
function parseJoinChannelParams(params: Record<string, unknown>) {
  const name = params.name;
  const secret = params.secret;
  const index = params.index;

  if (typeof name !== "string" || name.trim() === "") {
    return { error: "join-channel `name` is required — the channel display label" };
  }
  if (typeof secret !== "string" || secret.trim() === "") {
    return {
      error:
        "join-channel `secret` is required — the 32-hex-character shared channel key",
    };
  }
  const trimmedSecret = secret.trim();
  if (!/^[0-9a-f]{32}$/i.test(trimmedSecret)) {
    return {
      error:
        "join-channel `secret` must be exactly 32 hex characters (a 16-byte MeshCore key)",
    };
  }
  if (
    index !== undefined &&
    (typeof index !== "number" || !Number.isInteger(index) || index < 0)
  ) {
    return {
      error: "join-channel `index` must be a non-negative integer when present",
    };
  }
  const valid: Record<string, unknown> = {
    name: name.trim(),
    secret: trimmedSecret,
  };
  if (index !== undefined) valid.index = index;
  return { valid };
}

/** `join-hashtag-channel({name, index?})` — normalizes name to single `#` prefix. */
function parseJoinHashtagChannelParams(params: Record<string, unknown>) {
  const rawName = params.name;
  const index = params.index;
  if (typeof rawName !== "string" || rawName.trim() === "") {
    return {
      error:
        "join-hashtag-channel `name` is required — the hashtag channel name (with or without `#`)",
    };
  }
  const trimmed = rawName.trim();
  // Reject double-prefix accidents (`##bayarea`) — operator confusion that
  // would produce a different derived key from the convention.
  if (trimmed.startsWith("##")) {
    return {
      error:
        'join-hashtag-channel `name` must not start with more than one `#` — pass either "bayarea" or "#bayarea"',
    };
  }
  // Normalize: always prefix with exactly one `#` so the derivation input
  // and the slot's display name match the MeshCore companion app's form.
  const normalized = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (
    index !== undefined &&
    (typeof index !== "number" || !Number.isInteger(index) || index < 0)
  ) {
    return {
      error:
        "join-hashtag-channel `index` must be a non-negative integer when present",
    };
  }
  const valid: Record<string, unknown> = { name: normalized };
  if (index !== undefined) valid.index = index;
  return { valid };
}

/** `import-contact({advertHex})` */
function parseImportContactParams(params: Record<string, unknown>) {
  const advertHex = params.advertHex;
  if (typeof advertHex !== "string" || advertHex.trim() === "") {
    return { error: "import-contact `advertHex` is required (string)" };
  }
  if (!/^([0-9a-fA-F]{2})+$/u.test(advertHex)) {
    return {
      error:
        "import-contact `advertHex` must be an even-length hex byte string",
    };
  }
  return { valid: { advertHex } as Record<string, unknown> };
}

/** Reusable `{target}` parser for remove-contact / share-contact / reset-path. */
function parseTargetParams(action: string) {
  return (params: Record<string, unknown>) => {
    const target = params.target;
    if (typeof target !== "string" || target.trim() === "") {
      return { error: `${action} \`target\` is required (name or hex prefix)` };
    }
    return { valid: { target: target.trim() } as Record<string, unknown> };
  };
}

/** `set-auto-add-contacts({autoAdd})` */
function parseSetAutoAddContactsParams(params: Record<string, unknown>) {
  const autoAdd = params.autoAdd;
  if (typeof autoAdd !== "boolean") {
    return { error: "set-auto-add-contacts `autoAdd` must be a boolean" };
  }
  return { valid: { autoAdd } as Record<string, unknown> };
}

/** `set-contact-path({target, pathHex})` — pathHex may be empty (= direct). */
function parseSetContactPathParams(params: Record<string, unknown>) {
  const target = params.target;
  const pathHex = params.pathHex;
  if (typeof target !== "string" || target.trim() === "") {
    return {
      error: "set-contact-path `target` is required (name or hex prefix)",
    };
  }
  if (typeof pathHex !== "string") {
    return {
      error:
        "set-contact-path `pathHex` must be a hex string (empty string for direct)",
    };
  }
  if (pathHex !== "" && !/^([0-9a-fA-F]{2})+$/u.test(pathHex)) {
    return {
      error:
        "set-contact-path `pathHex` must be an even-length hex byte string (or empty)",
    };
  }
  return {
    valid: { target: target.trim(), pathHex } as Record<string, unknown>,
  };
}

/** `export-contact({target?})` — `target` optional (omit ⇒ home own advert). */
function parseExportContactParams(params: Record<string, unknown>) {
  const target = params.target;
  if (target === undefined) return { valid: {} as Record<string, unknown> };
  if (typeof target !== "string" || target.trim() === "") {
    return {
      error: "export-contact `target` must be a non-empty string when present",
    };
  }
  return { valid: { target: target.trim() } as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Summaries — compact, agent-friendly strings (PRD §7).
// ---------------------------------------------------------------------------

function summarizeNodeHealth(h: NodeHealth): string {
  const parts: string[] = [];
  parts.push(`kind=${h.kind}`);
  parts.push(`node=${h.node}`);
  if (h.role !== undefined) parts.push(`role=${h.role}`);
  parts.push(`reachable=${h.reachable}`);
  // Firmware / hardware identity — home-only in meshcore-mcp 0.1.6+
  // (the structured equivalent of repeater `ver` + `board` CLI verbs,
  // which don't exist on companion firmware). Lets the agent answer
  // "what hardware is the home node running on?" without an admin call.
  if (h.firmware !== undefined) {
    parts.push(
      `firmware=${JSON.stringify(h.firmware.manufacturerModel)} ` +
        `build=${JSON.stringify(h.firmware.buildDate)} ` +
        `proto=${h.firmware.protocolVersion}`,
    );
  }
  if (h.battery !== undefined) parts.push(`battery_mV=${h.battery.milliVolts}`);
  if (h.radio !== undefined) {
    parts.push(
      `radio=${h.radio.freqMhz}MHz/BW${h.radio.bwKhz}kHz/SF${h.radio.sf}/CR4_${h.radio.cr}/${h.radio.txPower}dBm(max=${h.radio.maxTxPower})`,
    );
  }
  if (h.uptimeSecs !== undefined) parts.push(`uptime_s=${h.uptimeSecs}`);
  if (h.txQueueLen !== undefined) parts.push(`tx_queue=${h.txQueueLen}`);
  // deviceTimeMs is home-only — surfaces the equivalent of the repeater
  // `clock` CLI verb on the home node.
  if (h.deviceTimeMs !== undefined) parts.push(`device_time_ms=${h.deviceTimeMs}`);
  // Advertised location — home-only; present when the operator pinned
  // one via `set-location` / `set_node_location`. Two decimals is the
  // standard MeshCore precision (~1 km), fine for "where is this node?".
  if (h.location !== undefined) {
    parts.push(
      `location=${h.location.lat.toFixed(2)},${h.location.lon.toFixed(2)}`,
    );
  }
  // autoAddContacts is home-only — the setting toggled by
  // `set_auto_add_contacts` upstream. Surfacing it here lets the agent
  // read current state before recommending a change.
  if (h.autoAddContacts !== undefined) {
    parts.push(`auto_add_contacts=${h.autoAddContacts}`);
  }
  // Packet / radio counters — present on both home and remote when
  // reported. Only emit the fields the source carried so an agent can
  // tell "the field genuinely isn't available" from "we didn't ask for it".
  if (h.stats !== undefined) {
    const s = h.stats;
    const statParts: string[] = [];
    if (s.packetsReceived !== undefined) statParts.push(`rx=${s.packetsReceived}`);
    if (s.packetsSent !== undefined) statParts.push(`tx=${s.packetsSent}`);
    if (s.recvFlood !== undefined) statParts.push(`rx_flood=${s.recvFlood}`);
    if (s.recvDirect !== undefined) statParts.push(`rx_direct=${s.recvDirect}`);
    if (s.sentFlood !== undefined) statParts.push(`tx_flood=${s.sentFlood}`);
    if (s.sentDirect !== undefined) statParts.push(`tx_direct=${s.sentDirect}`);
    if (s.noiseFloor !== undefined) statParts.push(`noise=${s.noiseFloor}`);
    if (s.lastRssi !== undefined) statParts.push(`last_rssi=${s.lastRssi}`);
    if (s.lastSnr !== undefined) statParts.push(`last_snr=${s.lastSnr}`);
    if (s.totalAirTimeSecs !== undefined)
      statParts.push(`air_s=${s.totalAirTimeSecs}`);
    if (s.errEvents !== undefined) statParts.push(`err=${s.errEvents}`);
    if (statParts.length > 0) parts.push(`stats=[${statParts.join(",")}]`);
  }
  if (h.lastHeardMs !== undefined) parts.push(`last_heard_ms=${h.lastHeardMs}`);
  if (h.degraded !== undefined && h.degraded.length > 0) {
    parts.push(`degraded=[${h.degraded.join(",")}]`);
  }
  return parts.join(" ");
}

/**
 * Summarize the channel-slot roster. **Names + indices only** — the
 * `secret` field that `meshcore-mcp` returns is dropped here on
 * purpose. The agent must never see channel secrets.
 */
function summarizeChannels(
  slots: readonly { index: number; name: string }[],
): string {
  if (slots.length === 0) return "no channels configured";
  const head = `channels=${slots.length}`;
  const lines = slots.map(
    (c) => `  - index=${c.index} name=${JSON.stringify(c.name)}`,
  );
  return `${head}\n${lines.join("\n")}`;
}

function summarizeSurvey(s: MeshSurvey): string {
  const contactLines = s.contacts.map((c) => `  - ${c.name} role=${c.role} last_heard_ms=${c.lastHeardMs}`);
  const head = `home=${s.home.name} contacts=${s.contacts.length}`;
  return contactLines.length === 0 ? head : `${head}\n${contactLines.join("\n")}`;
}

function summarizeRecentActivity(events: TrafficEvent[]): string {
  if (events.length === 0) return "no recent activity";
  const head = `events=${events.length}`;
  const lines = events.map((e) => {
    const where =
      e.channelIdx !== undefined
        ? `ch=${e.channelIdx}`
        : e.sender !== undefined
          ? `from=${e.sender}`
          : "?";
    const parts = [`  - ${e.id} at=${e.at} kind=${e.kind} ${where}`];
    if (e.direction !== undefined) parts.push(`dir=${e.direction}`);
    // Per-frame link quality lives here — this is the *only* surface the
    // agent has for RSSI / SNR of a contact's last hop to home.
    // `remote_status` / `home_status` (NodeHealth) are admin-side and
    // do NOT carry RSSI/SNR.
    if (e.rssi !== undefined) parts.push(`rssi=${e.rssi}`);
    if (e.snr !== undefined) parts.push(`snr=${e.snr}`);
    if (e.text !== undefined) parts.push(`text=${JSON.stringify(e.text)}`);
    return parts.join(" ");
  });
  return `${head}\n${lines.join("\n")}`;
}

function summarizeSendResult(r: SendMessageResult): string {
  const parts: string[] = [`sent kind=${r.kind}`];
  if (r.contact !== undefined) parts.push(`contact=${r.contact}`);
  if (r.channelName !== undefined) parts.push(`channel=${r.channelName}`);
  if (r.channelIdx !== undefined) parts.push(`channelIdx=${r.channelIdx}`);
  if (r.route !== undefined) parts.push(`route=${r.route}`);
  parts.push(`text=${JSON.stringify(r.text)}`);
  if (r.delivered !== undefined) parts.push(`delivered=${r.delivered}`);
  if (r.roundTripMs !== undefined) parts.push(`rtt_ms=${r.roundTripMs}`);
  if (r.confirmationNotApplicable === true) {
    parts.push("confirmation=not_applicable");
  }
  return parts.join(" ");
}

function summarizeAdminResult(r: AdminResult): string {
  const parts: string[] = [
    `admin command=${r.command}`,
    `tier=${r.tier}`,
    `dryRun=${r.dryRun}`,
  ];
  if (r.via !== undefined) parts.push(`via=${r.via}`);
  if (r.preview !== undefined) parts.push(`preview=${JSON.stringify(r.preview)}`);
  if (r.reply !== undefined) parts.push(`reply=${JSON.stringify(r.reply)}`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Errors — uniform shape so the agent can detect failures in the content
// string per the system prompt ("If a tool fails, report the failure plainly").
// ---------------------------------------------------------------------------

/**
 * Build the error-shaped {@link ToolResult} the executor uses for every
 * boundary failure (PRD §9.3). The prefix lets the agent reliably detect a
 * failure in the content string per the system prompt.
 */
function errorResult(
  message: string,
  extra?: { tool?: string; ctx?: TurnContext },
): ToolResult {
  const ctx = extra?.ctx;
  const tool = extra?.tool;
  const where = tool !== undefined ? ` tool=${tool}` : "";
  const kind = ctx !== undefined ? ` ctx_kind=${ctx.kind}` : "";
  return { content: `error: ${message}${where}${kind}` };
}

/**
 * Render a caught value as a human string — preserves a stack-less message for
 * `Error`s (every `MeshCoreError` subclass extends `Error`), falls back to
 * `String(err)` for the unusual case of a non-`Error` rejection.
 */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

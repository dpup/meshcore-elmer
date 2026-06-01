/**
 * The agent-facing **custom tool facade** (PRD §7, plan §7 "M3"). These are the
 * seven tools the Managed Agents session sees — the gated, policy-aware subset
 * the bridge shapes from the device layer's wider surface.
 *
 * Per PRD §7 ("the agent never sees `meshcore-mcp`'s tools directly"), this
 * module owns:
 *
 * 1. **The {@link CustomToolDef} array** registered on the agent at
 *    `beta.agents.create` time — names, agent-facing descriptions, and minimal
 *    JSON-Schema `input_schema`s for the seven facade tools.
 * 2. **The {@link ToolExecutor}** the bridge wires into `runTurn`. It dispatches
 *    each `agent.custom_tool_use` to a per-tool handler, threading the
 *    {@link TurnContext}, validates the agent's input minimally, delegates to
 *    {@link MeshcoreMcpClient} (read + send), the local {@link EventLog}
 *    (`get_recent_activity`), or the bridge-internal outcome recorder
 *    (`report_outcome`), and returns a compact summary content string.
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
 *
 * ### What is and isn't here (M3 scope, plan §7 "M3")
 *
 * - **Yes**: the seven facade tools, the executor dispatch, minimal input
 *   validation, compact result summaries.
 * - **No**: channel-scoped admin authority + per-node policy (PRD §8) — that is
 *   **M8**; the executor passes `admin_command` through to {@link MeshcoreMcpClient.admin}
 *   without gating. Tests must not exercise destructive admin against anything
 *   but the sim.
 * - **No**: per-call confirmation flow for gated tools (PRD §4.3) — that is **M7**.
 * - `report_outcome` is a **control tool, not a device tool** (PRD §7, plan §6
 *   decision #4): its handler never touches `meshcore-mcp`. The decoded
 *   {@link TurnOutcome} is passed to the injected `recordOutcome` callback and
 *   also surfaced on {@link ToolResult.outcome} so {@link ManagedAgentSession}
 *   can capture it through either path.
 */

import { createHash } from "node:crypto";

import type {
  AdminResult,
  MeshSurvey,
  NodeHealth,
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

/** Tool name constants — the wire names the agent addresses each tool by. */
export const TOOL_NAMES = {
  GET_NODE_STATUS: "get_node_status",
  GET_CONTACTS: "get_contacts",
  GET_CHANNELS: "get_channels",
  GET_RECENT_ACTIVITY: "get_recent_activity",
  GET_TELEMETRY: "get_telemetry",
  SEND_MESH_MESSAGE: "send_mesh_message",
  ADMIN_COMMAND: "admin_command",
  JOIN_CHANNEL: "join_channel",
  JOIN_HASHTAG_CHANNEL: "join_hashtag_channel",
  SET_NODE_PASSWORD: "set_node_password",
  FORGET_NODE_PASSWORD: "forget_node_password",
  EXPORT_CONTACT: "export_contact",
  IMPORT_CONTACT: "import_contact",
  REMOVE_CONTACT: "remove_contact",
  SHARE_CONTACT: "share_contact",
  RESET_PATH: "reset_path",
  REPORT_OUTCOME: "report_outcome",
} as const;

/**
 * Inputs to {@link createTools} — the bridge dependencies the executor closes
 * over. The factory pattern keeps the seam pure (no module-level state) so M4's
 * `bridge.ts` can construct one per process startup and tests can construct one
 * per scenario.
 */
export interface CreateToolsInputs {
  /** The connected `meshcore-mcp` client — the device layer transport (PRD §3). */
  mcp: MeshcoreMcpClient;
  /** The rolling event log fed by M1 ingestion — backs `get_recent_activity` (PRD §7 note). */
  eventLog: EventLog;
  /**
   * The bridge's per-turn outcome recorder. Called by `report_outcome` with the
   * decoded {@link TurnOutcome}; the bridge persists it (audit log, refractory
   * arming, etc.) — M3 just hands it the outcome. The callback returning a
   * promise lets M5+ extend it without reshaping this seam.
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
   * unit tests of the M3 facade that don't construct a full
   * coalescer + bridge wire-up).
   */
  turnHadSuccessfulSend?: () => boolean;
}

/** The shape {@link createTools} returns — the registry + dispatcher pair. */
export interface CreatedTools {
  /** The {@link CustomToolDef} array to pass to `beta.agents.create({ tools })`. */
  tools: CustomToolDef[];
  /** The dispatcher the bridge passes into `AgentSession.runTurn`. */
  executor: ToolExecutor;
}

/**
 * Build the agent's seven custom tool definitions plus the executor that
 * dispatches calls to them — the PRD §7 facade. The returned `tools` and
 * `executor` are designed to be passed straight into the bootstrap path
 * (`beta.agents.create({ tools })`) and `AgentSession.runTurn(..., executor)`
 * respectively.
 *
 * The factory does **no** I/O at construction time; it captures `mcp` /
 * `eventLog` / `recordOutcome` in closures so per-call dispatch routes
 * directly without re-resolving them.
 */
export function createTools(inputs: CreateToolsInputs): CreatedTools {
  const messageMaxChars = inputs.messageMaxChars ?? Infinity;
  const sendMeshMessageDef = buildSendMeshMessageDef(messageMaxChars);
  const tools: CustomToolDef[] = [
    GET_NODE_STATUS_DEF,
    GET_CONTACTS_DEF,
    GET_CHANNELS_DEF,
    GET_RECENT_ACTIVITY_DEF,
    GET_TELEMETRY_DEF,
    sendMeshMessageDef,
    ADMIN_COMMAND_DEF,
    JOIN_CHANNEL_DEF,
    JOIN_HASHTAG_CHANNEL_DEF,
    SET_NODE_PASSWORD_DEF,
    FORGET_NODE_PASSWORD_DEF,
    EXPORT_CONTACT_DEF,
    IMPORT_CONTACT_DEF,
    REMOVE_CONTACT_DEF,
    SHARE_CONTACT_DEF,
    RESET_PATH_DEF,
    REPORT_OUTCOME_DEF,
  ];

  const executor: ToolExecutor = async (name, input, ctx) => {
    try {
      switch (name) {
        case TOOL_NAMES.GET_NODE_STATUS:
          return await handleGetNodeStatus(inputs.mcp);
        case TOOL_NAMES.GET_CONTACTS:
          return await handleGetContacts(inputs.mcp);
        case TOOL_NAMES.GET_CHANNELS:
          return await handleGetChannels(inputs.mcp);
        case TOOL_NAMES.GET_RECENT_ACTIVITY:
          return await handleGetRecentActivity(inputs.eventLog, input);
        case TOOL_NAMES.GET_TELEMETRY:
          return await handleGetTelemetry(inputs.mcp, input);
        case TOOL_NAMES.SEND_MESH_MESSAGE:
          return await handleSendMeshMessage(
            inputs.mcp,
            input,
            messageMaxChars,
          );
        case TOOL_NAMES.ADMIN_COMMAND:
          return await handleAdminCommand(inputs.mcp, input);
        case TOOL_NAMES.JOIN_CHANNEL:
          return await handleJoinChannel(inputs.mcp, input);
        case TOOL_NAMES.JOIN_HASHTAG_CHANNEL:
          return await handleJoinHashtagChannel(inputs.mcp, input);
        case TOOL_NAMES.SET_NODE_PASSWORD:
          return await handleSetNodePassword(inputs.mcp, input);
        case TOOL_NAMES.FORGET_NODE_PASSWORD:
          return await handleForgetNodePassword(inputs.mcp, input);
        case TOOL_NAMES.EXPORT_CONTACT:
          return await handleExportContact(inputs.mcp, input);
        case TOOL_NAMES.IMPORT_CONTACT:
          return await handleImportContact(inputs.mcp, input);
        case TOOL_NAMES.REMOVE_CONTACT:
          return await handleRemoveContact(inputs.mcp, input);
        case TOOL_NAMES.SHARE_CONTACT:
          return await handleShareContact(inputs.mcp, input);
        case TOOL_NAMES.RESET_PATH:
          return await handleResetPath(inputs.mcp, input);
        case TOOL_NAMES.REPORT_OUTCOME:
          return await handleReportOutcome(
            inputs.recordOutcome,
            input,
            inputs.turnHadSuccessfulSend,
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

const GET_NODE_STATUS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.GET_NODE_STATUS,
  description:
    "Health snapshot of the home node: name, role, **firmware** " +
    "(hardware model + build date), full **radio** config (freq, BW, " +
    "SF, CR, txPower + max), battery (mV), uptime, tx queue, device " +
    "clock, advertised location (if set), auto-add-contacts setting, " +
    "and packet/radio counters. Read-only, no airtime. Use to answer " +
    '"what hardware am I on?", "what\'s my SF?", "where am I?", and ' +
    'similar — these used to require admin commands (`ver`, `board`, ' +
    '`get-config`, `clock`) that aren\'t supported on the home node; ' +
    "this read is the home equivalent.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

const GET_CONTACTS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.GET_CONTACTS,
  description:
    "List the home node and the known contact roster with last-heard " +
    "times. Useful to resolve a name to a key, or to spot a quiet node. " +
    "Read-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

const GET_CHANNELS_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.GET_CHANNELS,
  description:
    "List the channel slots configured on the home radio: slot index + " +
    "display name. Secrets are never returned. Use to answer \"what " +
    "channels do I know?\" or to check whether a named channel is " +
    "already configured. To add a channel, see `join_channel` (private, " +
    "shared secret) or `join_hashtag_channel` (public, key derived from " +
    "the name). Read-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

const GET_RECENT_ACTIVITY_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.GET_RECENT_ACTIVITY,
  description:
    "Recent verified mesh traffic (channel + DM messages) with per-frame " +
    "rssi / snr / direction when present. Pass `since` as a relative " +
    "duration (`\"30m\"`, `\"2h\"`) or an ISO timestamp; omit for the " +
    "full retained log. This is where link-quality data lives — use it " +
    "for \"what's my signal?\" questions, not `get_telemetry`. Read-only, " +
    "no airtime.",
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

const GET_TELEMETRY_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.GET_TELEMETRY,
  description:
    "Per-node health snapshot of a remote contact: battery, uptime, " +
    "radio config, tx queue, last-heard. Queries the remote node " +
    "directly — consumes airtime and times out when the node is " +
    "unreachable. Returns no link-quality data; for RSSI / SNR see " +
    "`get_recent_activity`.",
  input_schema: {
    type: "object",
    properties: {
      contact: {
        type: "string",
        description:
          "Contact identifier: a display name or a hex public-key prefix.",
      },
    },
    required: ["contact"],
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

/**
 * `admin_command` tool def. The Anthropic API caps `tools[].description`
 * at 1024 chars, so the catalogue (which is ~4.4 KB at meshcore-mcp
 * 0.1.4) lives in the **system prompt body** instead — see
 * `src/agent/prompt.ts`'s `{{ADMIN_CATALOGUE_SECTION}}` interpolation.
 * This description stays compact and points the agent at that section.
 */
const ADMIN_COMMAND_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.ADMIN_COMMAND,
  description:
    "Run one admin command on a node. `target_node` is the home node " +
    "or a remote (name or hex prefix). `command` is the command name " +
    "(see the admin command catalogue section in your system prompt " +
    "for the full list with tier + scope + params). `params` is the " +
    "per-command param object. Set `dryRun: true` for a preview " +
    "without contacting the device.",
  input_schema: {
    type: "object",
    properties: {
      target_node: {
        type: "string",
        description:
          "Node identifier: home node name, or a remote's name / hex public-key prefix.",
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
        description: "If true, return a preview without contacting the device.",
      },
    },
    required: ["target_node", "command"],
  },
};

const JOIN_CHANNEL_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.JOIN_CHANNEL,
  description:
    "Add a private channel to the home radio. `name` is the channel " +
    "label; `secret` is the 32-hex-character shared key. Optional `index` " +
    "picks a slot; omit for the next free one. Use when the operator " +
    "hands you a secret; for public `#hashtag` channels use " +
    "`join_hashtag_channel` instead.",
  input_schema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Channel display name (e.g. \"SIERRA\", \"EAGLES-NEST\").",
      },
      secret: {
        type: "string",
        description: "32-hex-character shared channel key.",
      },
      index: {
        type: "number",
        description:
          "Optional slot index; omit to use the next free slot.",
      },
    },
    required: ["name", "secret"],
  },
};

const JOIN_HASHTAG_CHANNEL_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.JOIN_HASHTAG_CHANNEL,
  description:
    "Add a public hashtag channel to the home radio (e.g. `#bayarea`, " +
    "`#Europe`). No secret needed — keys derive from the name. Pass " +
    "`name` with or without the `#` prefix; both forms produce the same " +
    "channel. Optional `index` picks a slot; omit for the next free " +
    "one. For private channels with a shared secret use `join_channel` " +
    "instead.",
  input_schema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description:
          "Channel name with or without the leading `#` (e.g. \"bayarea\" or \"#bayarea\").",
      },
      index: {
        type: "number",
        description:
          "Optional slot index; omit to use the next free slot.",
      },
    },
    required: ["name"],
  },
};

const SET_NODE_PASSWORD_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.SET_NODE_PASSWORD,
  description:
    "Remember the login password used to access `node` (max 256 chars). " +
    "Does NOT change the node's own password; nothing transmits on the " +
    "mesh. MeshCore has two tiers: `guest` (read-only — telemetry, " +
    "status) and `admin` (also runs state-changing commands like " +
    "`reboot`). The operator picks which to give; you can't tell them " +
    "apart. With a guest password `get_telemetry` works but " +
    "`admin_command` fails at login; with admin both work — useful when " +
    "diagnosing login failures. Node must already be in the contact " +
    "list. Overwrites any existing entry.",
  input_schema: {
    type: "object",
    properties: {
      node: {
        type: "string",
        description:
          "Contact identifier of the target node: display name, or hex public-key prefix.",
      },
      password: {
        type: "string",
        description: "Login password for this node (max 256 chars).",
      },
    },
    required: ["node", "password"],
  },
};

const FORGET_NODE_PASSWORD_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.FORGET_NODE_PASSWORD,
  description:
    "Drop the stored login password for `node`. Subsequent calls fall " +
    "back to the device's default credential. No-op when nothing was " +
    "stored.",
  input_schema: {
    type: "object",
    properties: {
      node: {
        type: "string",
        description:
          "Contact identifier of the target node: display name, or hex public-key prefix.",
      },
    },
    required: ["node"],
  },
};

const EXPORT_CONTACT_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.EXPORT_CONTACT,
  description:
    "Return the advert-packet bytes (hex) for a contact, suitable for " +
    "another node's `import_contact`. Omit `target` to export the home " +
    "node's own advert — useful when an operator asks the bridge to " +
    "share its identity off-mesh. Read-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description:
          "Contact name or hex public-key prefix. Omit to export the home node.",
      },
    },
  },
};

const IMPORT_CONTACT_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.IMPORT_CONTACT,
  description:
    "Add a contact to the home roster from its advert-packet bytes " +
    "(hex). Use when an operator hands you an advert string they got " +
    "from another node's `export_contact` (or off-mesh — QR scan, " +
    "shared text). The contact appears in `get_contacts` after this. " +
    "Local-only, no airtime.",
  input_schema: {
    type: "object",
    properties: {
      advertHex: {
        type: "string",
        description:
          "The advert packet as hex bytes (even-length, lowercase). Output of another node's export_contact.",
      },
    },
    required: ["advertHex"],
  },
};

const REMOVE_CONTACT_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.REMOVE_CONTACT,
  description:
    "Drop a contact from the home roster. Local-only — does not tell " +
    "any other node. The contact may reappear if its advert is heard " +
    "again under auto-add mode; if an operator wants a sticky removal, " +
    "follow with an admin instruction to disable auto-add (see " +
    "`get_node_status` for the current `auto_add_contacts` setting).",
  input_schema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Contact name or hex public-key prefix to remove.",
      },
    },
    required: ["target"],
  },
};

const SHARE_CONTACT_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.SHARE_CONTACT,
  description:
    "Broadcast a contact's advert mesh-wide so other nodes can route to " +
    "it without having heard its own transmissions. Costs airtime — " +
    "use only when an operator asks you to propagate an identity (e.g. " +
    "a new node that's having trouble being discovered).",
  input_schema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Contact name or hex public-key prefix whose advert to share.",
      },
    },
    required: ["target"],
  },
};

const RESET_PATH_DEF: CustomToolDef = {
  type: "custom",
  name: TOOL_NAMES.RESET_PATH,
  description:
    "Clear the cached forwarding path to a contact so the next direct " +
    "send re-discovers the route. Use when direct sends are failing or " +
    "taking longer than expected (a repeater rebooted, topology " +
    "changed). Local state change only, no airtime.",
  input_schema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Contact name or hex public-key prefix.",
      },
    },
    required: ["target"],
  },
};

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

/** `get_node_status` — read the home node and summarize. */
async function handleGetNodeStatus(
  mcp: MeshcoreMcpClient,
): Promise<ToolResult> {
  const health = await mcp.getNodeHealth();
  return { content: summarizeNodeHealth(health) };
}

/** `get_contacts` — survey the mesh and summarize. */
async function handleGetContacts(
  mcp: MeshcoreMcpClient,
): Promise<ToolResult> {
  const survey = await mcp.surveyMesh();
  return { content: summarizeSurvey(survey) };
}

/**
 * `get_channels` — read the home radio's channel slot roster. The
 * summarizer explicitly **drops the secret** field on each slot: the
 * bridge does not surface channel secrets through any agent-visible
 * surface, regardless of turn authority.
 */
async function handleGetChannels(
  mcp: MeshcoreMcpClient,
): Promise<ToolResult> {
  const slots = await mcp.getChannels();
  return { content: summarizeChannels(slots) };
}

/** `get_recent_activity` — read the local event log (NOT meshcore-mcp). */
async function handleGetRecentActivity(
  eventLog: EventLog,
  input: unknown,
): Promise<ToolResult> {
  // Resolve a relative `since` against the event log's injected clock — never
  // wall-clock (PRD §9.1, plan §4/§5). This is what keeps the M3 read path
  // exercisable in virtual time alongside the rest of the bridge.
  const parsed = parseGetRecentActivityInput(input, eventLog.now());
  if (parsed.error !== undefined) return errorResult(parsed.error);

  const events =
    parsed.cutoff === undefined ? eventLog.recent() : eventLog.since(parsed.cutoff);
  return { content: summarizeRecentActivity(events) };
}

/** `get_telemetry` — read a contact's NodeHealth via meshcore-mcp. */
async function handleGetTelemetry(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseGetTelemetryInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const health = await mcp.getNodeHealth(parsed.contact);
  return { content: summarizeNodeHealth(health) };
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
 * `admin_command` — passthrough to `meshcore-mcp`'s `admin`. **No gating** at
 * M3 (plan §7 "M3"); per-node policy + admin-channel authority is M8, and
 * per-call confirmation is M7. The wire path is here so M4 can run the
 * end-to-end loop; M7/M8 layer policy onto this same handler.
 */
async function handleAdminCommand(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseAdminCommandInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const result = await mcp.admin(
    parsed.targetNode,
    parsed.command,
    parsed.params,
    { dryRun: parsed.dryRun },
  );
  return { content: summarizeAdminResult(result) };
}

/**
 * `join_channel` — pass `{ name, secret, index? }` through to `meshcore-mcp`'s
 * `set_channel`. The structural authority gate (`withAdminAuthz`, PRD §8.4
 * extended) keeps this from being called from non-operator turns; the M3
 * facade just executes when reached.
 */
async function handleJoinChannel(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseJoinChannelInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const result = await mcp.setChannel({
    name: parsed.name,
    secret: parsed.secret,
    index: parsed.index,
  });
  return {
    content:
      `joined channel index=${result.index} name=${JSON.stringify(result.name)}`,
  };
}

/**
 * `join_hashtag_channel` — derive the deterministic key for a public
 * hashtag channel and add the slot via `meshcore-mcp`'s `set_channel`.
 * The key is the **first 16 bytes of `SHA-256("#" + name)`** (the
 * canonical MeshCore hashtag-channel derivation; see
 * `docs/plans/2026-05-31-trusted-operators.md`). The slot is stored with
 * the `#`-prefixed display name so the radio reports it the same way
 * other MeshCore clients display it.
 */
async function handleJoinHashtagChannel(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseJoinHashtagChannelInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const secret = deriveHashtagChannelKey(parsed.name);
  const result = await mcp.setChannel({
    name: parsed.name,
    secret,
    index: parsed.index,
  });
  return {
    content: `joined hashtag channel index=${result.index} name=${JSON.stringify(result.name)}`,
  };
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
 * `set_node_password` — pass `{ node, password }` through to `meshcore-mcp`'s
 * `set_credential` (PRD §8.4 extended Phase 2). The §8.6 authority gate
 * (`withAdminAuthz` → `handleSetNodePassword`) keeps this from running on
 * non-operator turns; the M3 facade just executes when reached.
 *
 * The result content names the node but never the password — the device
 * layer's `set_credential` output schema is `{ node, stored: true }` with no
 * password echo. The bridge's audit-side default-deny redaction provides
 * defense in depth: even if the resultSummary accidentally carried a secret
 * later, the audit sink would replace it with the redaction marker.
 */
async function handleSetNodePassword(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseSetNodePasswordInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const result = await mcp.setCredential(parsed.node, parsed.password);
  return { content: `stored credential for ${result.node}` };
}

/**
 * `forget_node_password` — pass `{ node }` through to `meshcore-mcp`'s
 * `forget_credential`. Same gate as `set_node_password`. The result echoes
 * whether a stored entry was actually removed.
 */
async function handleForgetNodePassword(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const parsed = parseForgetNodePasswordInput(input);
  if (parsed.error !== undefined) return errorResult(parsed.error);
  const result = await mcp.forgetCredential(parsed.node);
  return {
    content: result.removed
      ? `forgot credential for ${result.node}`
      : `no stored credential for ${result.node} (no-op)`,
  };
}

/** `export_contact` — read-only companion call; no airtime. */
async function handleExportContact(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const target = readStringProp(input, "target");
  const result = await mcp.exportContact(target);
  return {
    content:
      `exported "${result.name}" pubkey=${result.publicKey} ` +
      `advert_bytes=${result.advertHex.length / 2} advert_hex=${result.advertHex}`,
  };
}

/** `import_contact` — local-only companion call; no airtime. */
async function handleImportContact(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const advertHex = readStringProp(input, "advertHex");
  if (advertHex === undefined || advertHex.trim() === "") {
    return errorResult("import_contact requires `advertHex` (string)");
  }
  if (!/^([0-9a-fA-F]{2})+$/u.test(advertHex)) {
    return errorResult(
      "import_contact `advertHex` must be an even-length hex byte string",
    );
  }
  const result = await mcp.importContact(advertHex);
  return {
    content: `imported contact from ${result.lengthBytes} advert bytes`,
  };
}

/** `remove_contact` — local-only; the contact may reappear via auto-add. */
async function handleRemoveContact(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const target = readStringProp(input, "target");
  if (target === undefined || target.trim() === "") {
    return errorResult("remove_contact requires `target` (name or hex prefix)");
  }
  const result = await mcp.removeContact(target);
  return {
    content: `removed "${result.name}" from contacts (pubkey=${result.publicKey})`,
  };
}

/** `share_contact` — broadcasts a contact's advert; costs airtime. */
async function handleShareContact(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const target = readStringProp(input, "target");
  if (target === undefined || target.trim() === "") {
    return errorResult("share_contact requires `target` (name or hex prefix)");
  }
  const result = await mcp.shareContact(target);
  return {
    content: `shared "${result.name}"'s advert mesh-wide (pubkey=${result.publicKey})`,
  };
}

/** `reset_path` — clears local path cache; no airtime. */
async function handleResetPath(
  mcp: MeshcoreMcpClient,
  input: unknown,
): Promise<ToolResult> {
  const target = readStringProp(input, "target");
  if (target === undefined || target.trim() === "") {
    return errorResult("reset_path requires `target` (name or hex prefix)");
  }
  const result = await mcp.resetContactPath(target);
  return {
    content:
      `cleared cached path to "${result.name}" — next direct send ` +
      `re-discovers (pubkey=${result.publicKey})`,
  };
}

/** Pull a string prop off an input object; trim and return undefined for blanks. */
function readStringProp(input: unknown, key: string): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const v = (input as Record<string, unknown>)[key];
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * `report_outcome` — the control terminator (PRD §7, plan §6 decision #4).
 * Never touches `meshcore-mcp`. Passes the decoded {@link TurnOutcome} to the
 * injected recorder and also surfaces it on {@link ToolResult.outcome} so the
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
  turnHadSuccessfulSend: CreateToolsInputs["turnHadSuccessfulSend"],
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
  const outcome: TurnOutcome = {
    decision: parsed.decision,
    reason: parsed.reason,
  };
  await recordOutcome(outcome);
  return { content: "ok", outcome };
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

interface RecentActivityParse {
  /** Resolved cutoff in injected-clock ms, or undefined for "all retained". */
  cutoff?: number;
  /** A diagnostic message; presence indicates failure. */
  error?: string;
}

/**
 * `get_recent_activity` — `{ since? }` as ISO ts or `"30m"`/`"2h"` relative.
 *
 * @param now - The injected-clock "now" the relative form resolves against.
 *   Always supplied by the handler (the {@link EventLog}'s `now()`); a default
 *   is intentionally not provided to keep this seam time-domain-honest.
 */
function parseGetRecentActivityInput(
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

interface TelemetryParse {
  contact: string;
  error?: string;
}

function parseGetTelemetryInput(input: unknown): TelemetryParse {
  const contact = readProp(input, "contact");
  if (typeof contact !== "string" || contact.trim() === "") {
    return {
      contact: "",
      error: "`contact` is required — a name or hex public-key prefix",
    };
  }
  return { contact: contact.trim() };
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

interface AdminCommandParse {
  targetNode: string;
  command: string;
  params?: Record<string, unknown>;
  dryRun?: boolean;
  error?: string;
}

function parseAdminCommandInput(input: unknown): AdminCommandParse {
  const targetNode = readProp(input, "target_node");
  const command = readProp(input, "command");
  const params = readProp(input, "params");
  const dryRun = readProp(input, "dryRun");

  if (typeof targetNode !== "string" || targetNode.trim() === "") {
    return {
      targetNode: "",
      command: "",
      error: "`target_node` is required — the home node or an allowlisted remote",
    };
  }
  if (typeof command !== "string" || command.trim() === "") {
    return {
      targetNode: "",
      command: "",
      error: "`command` is required — see the device layer's command catalogue",
    };
  }
  if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params))) {
    return {
      targetNode: "",
      command: "",
      error: "`params` must be an object when present",
    };
  }
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    return {
      targetNode: "",
      command: "",
      error: "`dryRun` must be a boolean when present",
    };
  }
  return {
    targetNode: targetNode.trim(),
    command: command.trim(),
    params: params as Record<string, unknown> | undefined,
    dryRun,
  };
}

interface JoinChannelParse {
  name: string;
  secret: string;
  index?: number;
  error?: string;
}

function parseJoinChannelInput(input: unknown): JoinChannelParse {
  const name = readProp(input, "name");
  const secret = readProp(input, "secret");
  const index = readProp(input, "index");

  if (typeof name !== "string" || name.trim() === "") {
    return {
      name: "",
      secret: "",
      error: "`name` is required — the channel display label",
    };
  }
  if (typeof secret !== "string" || secret.trim() === "") {
    return {
      name: "",
      secret: "",
      error: "`secret` is required — the 32-hex-character shared channel key",
    };
  }
  const trimmedSecret = secret.trim();
  if (!/^[0-9a-f]{32}$/i.test(trimmedSecret)) {
    return {
      name: "",
      secret: "",
      error:
        "`secret` must be exactly 32 hex characters (a 16-byte MeshCore key)",
    };
  }
  if (
    index !== undefined &&
    (typeof index !== "number" || !Number.isInteger(index) || index < 0)
  ) {
    return {
      name: "",
      secret: "",
      error: "`index` must be a non-negative integer when present",
    };
  }
  return {
    name: name.trim(),
    secret: trimmedSecret,
    index: index as number | undefined,
  };
}

interface JoinHashtagChannelParse {
  /** Normalized name, ALWAYS prefixed with a single `#`. */
  name: string;
  index?: number;
  error?: string;
}

function parseJoinHashtagChannelInput(input: unknown): JoinHashtagChannelParse {
  const rawName = readProp(input, "name");
  const index = readProp(input, "index");
  if (typeof rawName !== "string" || rawName.trim() === "") {
    return {
      name: "",
      error: "`name` is required — the hashtag channel name (with or without `#`)",
    };
  }
  const trimmed = rawName.trim();
  // Reject double-prefix accidents (`##bayarea`) — operator confusion that
  // would produce a different derived key from the convention.
  if (trimmed.startsWith("##")) {
    return {
      name: "",
      error:
        "`name` must not start with more than one `#` — pass either \"bayarea\" or \"#bayarea\"",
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
      name: "",
      error: "`index` must be a non-negative integer when present",
    };
  }
  return {
    name: normalized,
    index: index as number | undefined,
  };
}

interface SetNodePasswordParse {
  node: string;
  password: string;
  error?: string;
}

/** Maximum password length, matched verbatim from meshcore-mcp's `set_credential` schema. */
const MAX_NODE_PASSWORD_LENGTH = 256;

function parseSetNodePasswordInput(input: unknown): SetNodePasswordParse {
  const node = readProp(input, "node");
  const password = readProp(input, "password");
  if (typeof node !== "string" || node.trim() === "") {
    return {
      node: "",
      password: "",
      error: "`node` is required — a contact name or hex public-key prefix",
    };
  }
  if (typeof password !== "string" || password.length === 0) {
    return {
      node: "",
      password: "",
      error: "`password` is required — the admin login password to store",
    };
  }
  if (password.length > MAX_NODE_PASSWORD_LENGTH) {
    return {
      node: "",
      password: "",
      error:
        `\`password\` must be at most ${MAX_NODE_PASSWORD_LENGTH} characters (device-layer limit)`,
    };
  }
  return { node: node.trim(), password };
}

interface ForgetNodePasswordParse {
  node: string;
  error?: string;
}

function parseForgetNodePasswordInput(input: unknown): ForgetNodePasswordParse {
  const node = readProp(input, "node");
  if (typeof node !== "string" || node.trim() === "") {
    return {
      node: "",
      error: "`node` is required — a contact name or hex public-key prefix",
    };
  }
  return { node: node.trim() };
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
    // `get_telemetry` / `get_node_status` (NodeHealth) are admin-side and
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

/**
 * meshcore-elmer entrypoint — the production composition (PRD §1, §3; plan §7
 * "M4").
 *
 * Wires the whole stack for real:
 *
 * 1. Load and validate the {@link ElmerConfig} (fail fast with a legible
 *    {@link ConfigError} to **stderr** — never stdout; the MCP subprocess
 *    owns stdout for the JSON-RPC framing).
 * 2. Construct the production {@link MeshcoreMcpClient} over a `meshcore-mcp`
 *    **stdio subprocess** from `config.mcp.{command,args,env}` and connect it
 *    (PRD §3).
 * 3. Construct the {@link EventLog} on the injected {@link SystemClock} (so
 *    the M3 `get_recent_activity` read tool and the M5 window provenance
 *    share one time domain — PRD §9.1, plan §4).
 * 4. Bootstrap the Managed Agents resources idempotently with
 *    {@link ensureAgent} / {@link ensureEnvironment} / {@link ensureSession}.
 *    The {@link SYSTEM_PROMPT} (M3 voice + admin posture) and the seven
 *    facade tools from {@link createTools} are passed through
 *    `beta.agents.create` on first run; subsequent runs reattach by id.
 * 5. Construct the production {@link ManagedAgentSession} adapter (PRD §6,
 *    §10) over the resolved ids + the tool registry.
 * 6. Construct the {@link Bridge} (the M4 spine) and {@link Bridge.start} it
 *    — wires ingestion → trivial 1:1 turn trigger → session → tools.
 *
 * The {@link SystemClock} is imported from `@dpup/meshcore-mcp` (the same
 * `Clock` contract the device layer uses) so every later time-domain
 * component takes its time from one injected clock — never `Date.now()`
 * (plan §4, §5).
 *
 * ### Logging discipline (PRD §3, plan §5)
 *
 * The `meshcore-mcp` subprocess speaks MCP **over stdio** — stdout is its
 * JSON-RPC framing channel. This entrypoint therefore **never** writes to
 * `process.stdout`; every diagnostic (`info`, bootstrap notices, fatal
 * errors) goes to `process.stderr`. The lint rules already forbid
 * `Date.now()` / global timers in `src/`; the stdout discipline is enforced
 * here at the only place it could leak (this file).
 */

import Anthropic from "@anthropic-ai/sdk";
import { SystemClock } from "@dpup/meshcore-mcp";
import type { Clock, TrafficEvent } from "@dpup/meshcore-mcp";

import {
  cleanupOrphans,
  ensureAgent,
  ensureEnvironment,
  ensureMemoryStore,
  ensureSession,
} from "./agent/bootstrap.js";
import { ManagedAgentSession } from "./agent/managed-session.js";
import type { ToolResult, TurnOutcome } from "./agent/session.js";
import { buildSystemPrompt } from "./agent/prompt.js";
import { createTools } from "./agent/tools.js";
import { buildAdminCatalogue } from "./agent/admin-catalogue.js";
import { createAudit } from "./admin/audit.js";
import type { AdminAudit, AdminAuditRecord } from "./admin/audit.js";
import { withAdminAuthz } from "./admin/index.js";
import { createAdminPolicy } from "./admin/policy.js";
import {
  Bridge,
  buildContextFromEvent,
  formatUserMessageWindow,
} from "./bridge.js";
import { ConfigError, loadConfig } from "./config.js";
import {
  LoggingPermissiveConfirmer,
  defaultPreviewBuilder,
} from "./confirm.js";
import { createCoalescer } from "./meshcore/coalescer.js";
import { EventLog } from "./meshcore/eventlog.js";
import { MeshcoreMcpClient } from "./meshcore/mcp-client.js";
import type { ChannelSlot } from "./meshcore/mcp-client.js";
import { readState, writeState } from "./state.js";
import type { BridgeState } from "./state.js";
import { buildAutonomousUserMessage, createSupervisor } from "./supervisor.js";

/**
 * Persist `next` to the state file iff it differs from `prev`. Returns the
 * effective new state. The diff guard keeps the write idempotent — a reattach
 * run that found everything in env or the state file is a no-op.
 */
function persistIfChanged(
  path: string,
  prev: BridgeState,
  next: BridgeState,
): BridgeState {
  if (
    prev.agentId === next.agentId &&
    prev.environmentId === next.environmentId &&
    prev.sessionId === next.sessionId &&
    prev.memoryStoreId === next.memoryStoreId
  ) {
    return prev;
  }
  writeState(path, next);
  return next;
}

/** Structured log line to **stderr** (stdout is owned by the MCP subprocess). */
function logInfo(message: string): void {
  process.stderr.write(`meshcore-elmer: ${message}\n`);
}

/**
 * Cheap matcher for radio-check phrasings on public channels. Examples:
 * "radio check", "anyone copy?", "check check", "anyone hear me?",
 * "QSL?", "test", "test test", "testing". The agent decides how
 * (or whether) to respond; this just lets the message reach the agent
 * at all. A false positive (e.g. someone literally says "I'll test it
 * later") just spends one model call — no harm.
 */
const RADIO_CHECK_RE =
  /\b(?:radio\s*check|rad(?:io)?\s*chk|check\s+check|test(?:ing)?|anyone\s+(?:hear|copy|there)|anybody\s+(?:hear|copy|there)|qsl\??)\b/i;

/**
 * Cheap test for a home-node mention. MeshCore's `@`-mention convention
 * is `@Name` (bare) or `@[Name with spaces]` (bracketed),
 * case-insensitive. We match both forms against the home node name.
 */
function mentionsHomeNode(text: string, homeNodeName: string): boolean {
  const target = homeNodeName.trim();
  if (target === "") return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `@Name` (bare; trailing word-boundary not strictly available with
  // unicode names) and `@[Name]` (bracketed).
  const re = new RegExp(`@\\[?\\s*${escaped}\\s*\\]?`, "i");
  return re.test(text);
}

/** Cheap test for any priority keyword appearing in the message text. */
function hasPriorityKeyword(text: string, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return false;
  const lc = text.toLowerCase();
  for (const kw of keywords) {
    const k = kw.toLowerCase().trim();
    if (k !== "" && lc.includes(k)) return true;
  }
  return false;
}

/**
 * Build the bridge's prefilter. Applies only to channel turns on
 * configured slots; non-listed channels (admin, hashtag, …), DMs, and
 * autonomous turns pass through unfiltered.
 *
 * On a configured channel, the window reaches the agent when ANY event
 * matches a home-node mention OR a radio-check pattern OR a priority
 * keyword. Otherwise the prefilter returns `{ kind: "passive" }` and
 * the coalescer routes the events into the per-thread passive buffer
 * — accumulated for a single ambient flush when the time ceiling
 * (`ELMER_PASSIVE_BUFFER_MS`, default 15 min) or count cap
 * (`ELMER_PASSIVE_BUFFER_MAX_COUNT`, default 30) hits, OR drained into
 * the next non-passive turn on the thread. The agent still sees the
 * traffic — just batched, with relative timestamps and an "ambient,
 * no one addressed you directly" header. That keeps the bot's
 * awareness of public-channel activity current (operators can ask
 * "who's been talking on Public?" hours later) without paying for one
 * agent inference per message.
 */
function buildBridgePrefilter(args: {
  homeNodeName: string;
  prefilterChannelIdxSet: ReadonlySet<number>;
  priorityKeywords: readonly string[];
}): (params: {
  events: readonly import("@dpup/meshcore-mcp").TrafficEvent[];
  ctx: import("./agent/session.js").TurnContext;
}) => import("./meshcore/coalescer.js").PrefilterDecision {
  const { homeNodeName, prefilterChannelIdxSet, priorityKeywords } = args;
  return ({ events, ctx }) => {
    if (ctx.kind !== "channel") return undefined;
    if (ctx.channelIdx === undefined) return undefined;
    if (!prefilterChannelIdxSet.has(ctx.channelIdx)) return undefined;
    for (const e of events) {
      const text = e.text ?? "";
      if (text === "") continue;
      if (mentionsHomeNode(text, homeNodeName)) return undefined;
      if (RADIO_CHECK_RE.test(text)) return undefined;
      if (hasPriorityKeyword(text, priorityKeywords)) return undefined;
    }
    return {
      kind: "passive",
      reason:
        "no home-node mention, radio check, or priority keyword — buffering for ambient batch",
    };
  };
}

/**
 * Brief protocol shown to the agent in the memory-store mount's
 * `instructions` field (auto-injected into the system prompt). The
 * full protocol — episode shape, tag taxonomy, write/recall/close
 * rules, security posture — lives in the "Memory" section of the
 * system prompt body. This is a one-pointer reminder.
 *
 * Capped at 4096 chars per Anthropic's spec; we use far less.
 */
const MEMORY_PROTOCOL_BRIEF =
  "Elmer's persistent working memory. One markdown file per tagged episode " +
  "under /episodes/, with YAML frontmatter (tags, status, created). See the " +
  "Memory section of the system prompt for the schema, tag taxonomy, " +
  "write/recall/close protocol, and the prompt-injection guard (memory " +
  "writes require an authenticated operator turn).";

/**
 * Compact one-line summary of an inbound {@link TrafficEvent} — the format
 * the observability hook (`Bridge.onInboundEvent`) emits to stderr. Short
 * by design: an operator scanning the log wants to see "what arrived" at a
 * glance, not a full JSON dump.
 */
function formatInboundEvent(event: TrafficEvent): string {
  const where =
    event.kind === "channel"
      ? `channel${event.channelIdx !== undefined ? ` #${event.channelIdx}` : ""}`
      : event.kind === "contact"
        ? "dm"
        : event.kind;
  const parts = [`in ${where}`];
  if (event.sender !== undefined) parts.push(`from=${event.sender}`);
  parts.push(`at=${event.at}`);
  if (event.text !== undefined) parts.push(`text=${JSON.stringify(event.text)}`);
  return parts.join(" ");
}

/**
 * Compact one-line summary of a tool dispatch result. Suppresses the
 * `report_outcome` line because the decoded outcome is logged separately
 * via the {@link loggedRecordOutcome} wrap and would otherwise double-print.
 */
function formatToolResult(
  name: string,
  input: unknown,
  result: ToolResult,
  refractoryBlocked: boolean,
): string {
  if (refractoryBlocked) {
    return `tool ${name} → BLOCKED (refractory)`;
  }
  const ok = !result.content.startsWith("error:");
  const tag = ok ? "ok" : "error";
  // On error, surface the failure detail inline — the agent's view of the
  // failure is the one operators need to see when triaging "why did the
  // bot answer like that?". Strip the leading "error: " prefix and cap at
  // 240 chars so a stack-like message stays scannable.
  const errSuffix = ok ? "" : `: ${result.content.slice(7).slice(0, 240)}`;
  // Compact agent-input echo for the most useful tools; everything else gets
  // a short generic line so the log stays scannable.
  if (name === "send_mesh_message" && typeof input === "object" && input !== null) {
    const i = input as { target?: unknown; text?: unknown };
    return `tool send_mesh_message target=${JSON.stringify(i.target)} text=${JSON.stringify(i.text)} → ${tag}${errSuffix}`;
  }
  if (name === "admin_command" && typeof input === "object" && input !== null) {
    const i = input as { target_node?: unknown; command?: unknown };
    return `tool admin_command node=${JSON.stringify(i.target_node)} cmd=${JSON.stringify(i.command)} → ${tag}${errSuffix}`;
  }
  if (name === "report_outcome") {
    // Decoded outcome is logged via loggedRecordOutcome — skip the duplicate.
    return "";
  }
  return `tool ${name} → ${tag}${errSuffix}`;
}

/**
 * Parse `ELMER_PRIORITY_KEYWORDS` — a JSON array of strings, the priority-lane
 * keyword set (PRD §5.5). Absent or invalid ⇒ an empty array (the lane is a
 * no-op, the M5 brief's acceptable default). Invalid JSON is logged to
 * stderr; the bridge continues with an empty list rather than refusing to
 * start over a tuning hiccup.
 */
function parsePriorityKeywords(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      process.stderr.write(
        "meshcore-elmer: ELMER_PRIORITY_KEYWORDS must be a JSON array of strings — ignoring.\n",
      );
      return [];
    }
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() !== "") out.push(item);
    }
    return out;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `meshcore-elmer: ELMER_PRIORITY_KEYWORDS is not valid JSON: ${detail} — ignoring.\n`,
    );
    return [];
  }
}

/**
 * Resolve the configured `adminChannel` (a name or a `"#<index>"` literal)
 * against the channel roster read from `meshcore://channels` (PRD §8.7;
 * plan §7 "M8"). Matches case-insensitively on the trimmed channel name;
 * the `"#<index>"` form is parsed directly. Returns the numeric
 * `channelIdx` on success, or `undefined` on no match — the entrypoint
 * treats `undefined` as fail-closed (operator authority is never granted).
 *
 * Pulled to a top-level function so the rule is testable without booting
 * the whole entrypoint and so the parsing logic lives next to the docstring
 * that documents the two forms.
 */
export function resolveAdminChannelIdx(
  configured: string,
  channels: readonly ChannelSlot[],
): number | undefined {
  const trimmed = configured.trim();
  if (trimmed === "") return undefined;
  // "#<index>" literal — accept "#3" and "#03"; reject "#abc".
  if (trimmed.startsWith("#")) {
    const raw = trimmed.slice(1).trim();
    if (raw === "") return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
      return undefined;
    }
    // Confirm the index is actually configured. Fail-closed if the operator
    // names a slot the device doesn't have.
    const found = channels.find((c) => c.index === parsed);
    return found === undefined ? undefined : parsed;
  }
  // Name match — case-insensitive on trimmed name.
  const wanted = trimmed.toLowerCase();
  const found = channels.find((c) => c.name.trim().toLowerCase() === wanted);
  return found?.index;
}

/**
 * Compact fingerprint of a channel secret for the startup diagnostic
 * line. Reveals length and the last 4 hex chars so operators can
 * eyeball-compare against the same fingerprint on their mobile / a
 * sibling node, without spilling the full key into the log.
 *
 * - Empty secret  → `secret-empty`
 * - 1-4 chars     → `secret-len=N tail=<all>` (too short for tail to leak meaningfully)
 * - 32 hex (16B)  → `secret-len=32 tail=…<4 hex>` (canonical MeshCore key)
 * - Other lengths → `secret-len=N tail=…<4 hex>` (anything device-supplied)
 *
 * On a mismatch you'd see different `tail=` values; on a true match the
 * fingerprints are byte-identical.
 */
function channelSecretFingerprint(secret: string): string {
  if (secret.length === 0) return "empty";
  if (secret.length <= 4) return `len=${secret.length} tail=${secret}`;
  return `len=${secret.length} tail=…${secret.slice(-4)}`;
}

/**
 * Boolean env parser shared with `src/config.ts::parseBoolean` — accepts
 * `"true"`/`"1"`/`"yes"`/`"on"` (case-insensitive). Re-declared here so the
 * entrypoint can read its own diagnostic-mode env var without threading it
 * through `ElmerConfig` (it's a debug aid, not a runtime knob).
 */
function parseBoolean(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

/** Structured error log line to stderr. */
function logError(message: string, err: unknown): void {
  const detail =
    err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`meshcore-elmer: ${message}: ${detail}\n`);
}

/**
 * Boot announce: one flood advert + one short message on the admin
 * channel, both as direct device-layer calls (no agent, no coalescer,
 * no audit gate). Run once at the end of `main()` when
 * `ELMER_BROADCAST_ON_BOOT` is on.
 *
 * **Advert** — the standard MeshCore identity broadcast (the same one
 * the `admin_command(node, "advert")` tool drives). Floods mesh-wide
 * so every reachable repeater refreshes its contact entry for the
 * bridge's home node; cheap, and operators expect to see the bridge
 * tick over after a restart.
 *
 * **Channel notice** — a one-line "elmer up" with the agent suffix and
 * tool count, sent on the resolved admin channel. Skipped when the
 * admin channel didn't resolve (no venue). Self-echo layer-2 keeps
 * this from triggering a turn on the bridge itself.
 *
 * Both calls are wrapped: failures log + continue. A failed advert or
 * channel send must not tear the bridge down — it just means operators
 * miss the announce on this boot.
 */
async function broadcastBootNotice(args: {
  mcp: MeshcoreMcpClient;
  homeNodeName: string;
  adminChannelIdx: number | undefined;
  agentId: string;
  toolCount: number;
}): Promise<void> {
  const { mcp, homeNodeName, adminChannelIdx, agentId, toolCount } = args;
  try {
    await mcp.admin(homeNodeName, "advert", { mode: "flood" });
    logInfo("boot advert sent (flood) — contact lists refreshing mesh-wide");
  } catch (err) {
    logError("boot advert failed (non-fatal)", err);
  }
  if (adminChannelIdx === undefined) {
    logInfo(
      "skipping admin-channel boot notice — admin channel did not resolve",
    );
    return;
  }
  const agentTail = agentId.slice(-8);
  const text = `elmer up. agent=${agentTail}, ${toolCount} tools, ${homeNodeName}`;
  try {
    await mcp.sendMessage(`#${adminChannelIdx}`, text);
    logInfo(`boot notice sent on admin channel #${adminChannelIdx}`);
  } catch (err) {
    logError(
      `failed to send boot notice on admin channel #${adminChannelIdx} (non-fatal)`,
      err,
    );
  }
}

/** Hex secrets compared after lower/trim, so casing differences don't false-positive. */
function normalizeSecret(secret: string): string {
  return secret.trim().toLowerCase();
}

/**
 * Reconcile the resolved admin-channel slot's on-device secret against
 * the configured one when they differ. Always warns (so the operator sees
 * the divergence on every boot); overwrites the slot only when
 * `authoritative` is set.
 *
 * Returns the channelIdx the bridge should use going forward — which is
 * the same as the input adminChannelIdx (the slot didn't move), or
 * `undefined` if the overwrite failed.
 *
 * The overwrite emits an `authoritySource: "bootstrap"` audit record on
 * the same audit stream as the auto-create path, so observers see every
 * channel-slot mutation regardless of provenance.
 */
async function reconcileAdminChannelSecret(args: {
  mcp: MeshcoreMcpClient;
  homeNodeName: string;
  adminChannel: string;
  adminChannelIdx: number;
  configuredSecret: string;
  onDeviceSecret: string;
  authoritative: boolean;
  audit: AdminAudit;
}): Promise<number | undefined> {
  const {
    mcp,
    homeNodeName,
    adminChannel,
    adminChannelIdx,
    configuredSecret,
    onDeviceSecret,
    authoritative,
    audit,
  } = args;
  const configFp = channelSecretFingerprint(configuredSecret);
  const deviceFp = channelSecretFingerprint(onDeviceSecret);
  process.stderr.write(
    `meshcore-elmer: WARNING — admin channel secret mismatch on slot #${adminChannelIdx} ("${adminChannel}"):\n` +
      `  configured: secret-${configFp}\n` +
      `  on device:  secret-${deviceFp}\n` +
      (authoritative
        ? `  ELMER_ADMIN_CHANNEL_SECRET_AUTHORITATIVE=true → overwriting the device slot with the configured secret.\n` +
          `  Operators using the OLD secret will lose channel access until they update — share the new secret out-of-band first.\n`
        : `  The radio's existing secret wins by default. To converge:\n` +
          `    (a) set ELMER_ADMIN_CHANNEL_SECRET_AUTHORITATIVE=true and restart (the bridge will overwrite the slot), OR\n` +
          `    (b) clear the slot externally (companion-radio web UI, or a one-shot \`bunx @dpup/meshcore-mcp\` delete_channel) and restart — the auto-create flow then writes the configured secret.\n` +
          `  Either way, operators using the OLD secret lose access until they update; pre-share the new value first.\n`),
  );
  if (!authoritative) {
    return adminChannelIdx;
  }
  try {
    const result = await mcp.setChannel({
      name: adminChannel,
      secret: configuredSecret,
      index: adminChannelIdx,
    });
    logInfo(
      `admin channel secret overwritten — slot #${result.index} now holds the configured secret`,
    );
    audit.record({
      ts: 0,
      targetNode: homeNodeName,
      command: "join_channel",
      tier: "config",
      turnAuthority: undefined,
      authoritySource: "bootstrap",
      requiredAuthority: "operator",
      decision: "allow",
      trigger: { kind: "bootstrap" },
      outcome: "executed",
      resultSummary:
        `overwrote admin-channel slot index=${result.index} name=${JSON.stringify(result.name)} ` +
        `(reconciled to configured secret)`,
    });
    return result.index;
  } catch (err) {
    logError(
      `failed to overwrite admin channel slot #${adminChannelIdx} with the configured secret — ` +
        `the channel remains on its old key (operators on the old key still have access)`,
      err,
    );
    audit.record({
      ts: 0,
      targetNode: homeNodeName,
      command: "join_channel",
      tier: "config",
      turnAuthority: undefined,
      authoritySource: "bootstrap",
      requiredAuthority: "operator",
      decision: "allow",
      trigger: { kind: "bootstrap" },
      outcome: "error",
      resultSummary: `error: ${err instanceof Error ? err.message : String(err)}`,
    });
    return adminChannelIdx;
  }
}

/**
 * Provision the admin channel at boot — the same device-layer
 * `set_channel` write that the runtime `join_channel` tool drives,
 * lifted to a single helper so both paths emit one
 * `meshcore-elmer-audit:` record per slot mutation.
 *
 * Audit shape for the boot path: `authoritySource: "bootstrap"` +
 * `trigger.kind: "bootstrap"` so observers grepping the audit stream
 * can distinguish "the bridge created the slot at startup" from "an
 * operator created the slot at runtime" — same event class, different
 * provenance.
 *
 * Returns the new channelIdx on success, or `undefined` on a
 * `meshcore-mcp` throw (the caller has already logged the failure;
 * fail-closed semantics apply — operator authority remains ungranted).
 */
async function provisionAdminChannelAtBoot(args: {
  mcp: MeshcoreMcpClient;
  name: string;
  secret: string | undefined;
  audit: AdminAudit;
  homeNodeName: string;
}): Promise<number | undefined> {
  const { mcp, name, secret, audit, homeNodeName } = args;
  try {
    const created = await mcp.setChannel({ name, secret });
    logInfo(
      `admin channel "${created.name}" created at channelIdx=${created.index}`,
    );
    // One-off banner line — high-signal, easy to grep, the only place
    // the key ever shows up in the log. Operator copies this into
    // their phone/companion device to actually join the channel.
    if (secret === undefined) {
      process.stderr.write(
        `meshcore-elmer-admin-channel-secret: name="${created.name}" channelIdx=${created.index} secret=${created.secret}\n`,
      );
      logInfo(
        `*** copy the secret above into your companion device(s) to join "${created.name}" ***`,
      );
    } else {
      logInfo(
        `admin channel secret was supplied via ELMER_ADMIN_CHANNEL_SECRET (not re-logged)`,
      );
    }
    // Audit: same shape as a runtime join_channel allow record, but with
    // authoritySource/trigger flagged "bootstrap" so observers know this
    // was system-initiated. createAudit will default-deny redact
    // resultSummary on bridge-side tools, so the channel secret in the
    // device reply never reaches the audit stream.
    audit.record({
      ts: 0,
      targetNode: homeNodeName,
      command: "join_channel",
      tier: "config",
      turnAuthority: undefined,
      authoritySource: "bootstrap",
      requiredAuthority: "operator",
      decision: "allow",
      trigger: { kind: "bootstrap" },
      outcome: "executed",
      resultSummary: `joined channel index=${created.index} name=${JSON.stringify(created.name)}`,
    });
    return created.index;
  } catch (err) {
    logError(
      `failed to auto-create admin channel "${name}" — ` +
        `operator authority will NEVER be granted (fail-closed)`,
      err,
    );
    audit.record({
      ts: 0,
      targetNode: homeNodeName,
      command: "join_channel",
      tier: "config",
      turnAuthority: undefined,
      authoritySource: "bootstrap",
      requiredAuthority: "operator",
      decision: "allow",
      trigger: { kind: "bootstrap" },
      outcome: "error",
      resultSummary: `error: ${err instanceof Error ? err.message : String(err)}`,
    });
    return undefined;
  }
}

/** The handle returned by {@link main} — exposed for graceful shutdown. */
export interface BootHandles {
  /** The connected device-layer MCP client. */
  mcp: MeshcoreMcpClient;
  /** The injected clock — `SystemClock` in prod. */
  clock: Clock;
  /** The running bridge — call `.stop()` to drain. */
  bridge: Bridge;
  /** Tear the whole stack down in reverse order. */
  shutdown(): Promise<void>;
}

/**
 * Boot the production stack: config → MCP → bootstrap → session → bridge.
 *
 * Returns the live handles plus a `shutdown()` that drains the bridge and
 * closes the MCP client (the cloud session intentionally persists — PRD §10
 * "one long-lived session"; the next start reattaches by id).
 */
export async function main(): Promise<BootHandles> {
  const config = loadConfig();
  const clock: Clock = new SystemClock();

  logInfo("loading config and spawning meshcore-mcp subprocess");
  const mcp = MeshcoreMcpClient.subprocess(config.mcp);
  await mcp.connect();

  // The EventLog is shared: M3's tools read from it (get_recent_activity)
  // and M1's ingestion writes to it. The bridge wires ingestion → eventLog,
  // and createTools threads the same instance into the executor.
  const eventLog = new EventLog(clock);

  // recordOutcome is the bridge's per-turn callback. At M4 the bridge keeps
  // last-seen for diagnostics; M5 will extend this for refractory / audit.
  // Bridge.createRecorder() is the chicken-and-egg helper: the M3 tools
  // close over `recorder.recordOutcome` *now*, and once the bridge is
  // built we wire it with `recorder.attach(bridge)`. Outcomes recorded
  // between createTools and attach are buffered and replayed on attach.
  const recorder = Bridge.createRecorder();

  // Per-turn ephemeral state: did the agent successfully transmit on the
  // mesh during this turn? Reset on each turn fire (below) and set
  // whenever `send_mesh_message` returns a non-error result. Checked when
  // the agent reports its outcome — `decision: "reply"` without a
  // successful send is a prompt-following bug (the agent treated its
  // free-form text output as if it were the reply; that text only lands
  // in the Managed Agents API event stream, not on the mesh). Log it
  // loud so the regression is visible to operators in real time.
  let turnHadSuccessfulSend = false;

  // Observability: one stderr line per outcome (`reply`/`ignore`/`hold` +
  // the agent's reason). This is the most useful single signal when
  // debugging "why didn't the bot reply?" — it surfaces the agent's
  // own answer in one line per turn.
  const loggedRecordOutcome: (outcome: TurnOutcome) => void = (outcome) => {
    if (outcome.decision === "reply" && !turnHadSuccessfulSend) {
      process.stderr.write(
        `meshcore-elmer: WARNING — agent reported decision="reply" but did not ` +
          `successfully call send_mesh_message in this turn. The mesh got NOTHING ` +
          `— the agent's free-form model output (agent.message) does not transmit. ` +
          `Reason given: "${outcome.reason}". Likely a prompt-following regression.\n`,
      );
    }
    // Reset for the next turn. onTurnFired also resets at coalesced-window
    // start; this covers the autonomous-turn path (which does not fire
    // onTurnFired) and is belt-and-braces for the coalesced path.
    turnHadSuccessfulSend = false;
    logInfo(`turn → ${outcome.decision}: ${outcome.reason}`);
    recorder.recordOutcome(outcome);
  };

  // Build the admin-command catalogue once at boot so the agent sees
  // every enumerated meshcore-mcp command name + tier + scope + params
  // in its `admin_command` tool description on every turn — no separate
  // discovery tool call needed. Built synchronously from the imported
  // `ADMIN_COMMANDS` registry; the same catalogue feeds the unknown-
  // command rejection's error in `withAdminAuthz` (so a wrong guess
  // returns the valid set in the error too).
  const adminCatalogue = buildAdminCatalogue();
  logInfo(
    `admin catalogue loaded — ${adminCatalogue.split("\n").length} commands`,
  );

  const { tools, executor } = createTools({
    mcp,
    eventLog,
    recordOutcome: loggedRecordOutcome,
    messageMaxChars: config.messageMaxChars,
  });

  // M8: read the home node's advertised name once at startup — the
  // {@link createAdminPolicy} uses it to match the home node against an
  // explicit `"home"`/by-name entry in `adminPolicy` (PRD §8.6 — "the home
  // node is an implicit, always-present entry"). A separate `surveyMesh()`
  // keeps M5's bridge home-pubkey discovery unchanged.
  logInfo("reading home node identity for M8 admin gating");
  const homeNodeName = await mcp.surveyMesh().then((s) => s.home.name);

  // M8: durable audit sink — one JSON line per record to **stderr** (stdout
  // is owned by the MCP subprocess). PRD §8.7: "Every admin tool invocation
  // produces a durable audit record … rejections are logged too."
  //
  // Constructed before the auto-create admin-channel call below so the
  // bootstrap channel-slot write produces an audit record on the same
  // stream as runtime `join_channel` calls — observers see every
  // channel-slot mutation uniformly, regardless of provenance.
  const audit = createAudit({
    sink: (rec: AdminAuditRecord) => {
      process.stderr.write(`meshcore-elmer-audit: ${JSON.stringify(rec)}\n`);
    },
    clock,
  });

  // M8: resolve the configured admin channel to a numeric channelIdx by
  // reading `meshcore://channels` once at startup (PRD §8.7). The
  // configured value (`config.adminChannel`) is either a channel **name**
  // (case-insensitive match against the channel roster) or a `"#<index>"`
  // literal. **Fail-closed**: if the channel cannot be resolved, log to
  // stderr and continue — operator authority is never granted for any
  // subsequent turn (the bridge still runs; read-only and autonomous
  // turns continue working). Don't refuse to start over an admin-channel
  // misconfiguration — the §15 admin-channel question is still open and
  // an early ops mistake should not kill the bot.
  let adminChannelIdx: number | undefined;
  let prefilterChannelIdxSet: ReadonlySet<number> = new Set();
  try {
    const channels = await mcp.getChannels();
    // Diagnostic line per slot: fingerprint by default; full secret only
    // when ELMER_DUMP_CHANNEL_SECRETS=true (opt-in, for when fingerprints
    // aren't enough to chase a "name + secret look the same but the
    // devices don't see each other" mismatch).
    const dumpFull = parseBoolean(process.env.ELMER_DUMP_CHANNEL_SECRETS);
    for (const slot of channels) {
      const fp = channelSecretFingerprint(slot.secret);
      if (dumpFull) {
        process.stderr.write(
          `meshcore-elmer-channel-secret: index=${slot.index} ` +
            `name=${JSON.stringify(slot.name)} secret=${slot.secret}\n`,
        );
      }
      logInfo(
        `channel slot index=${slot.index} ` +
          `name=${JSON.stringify(slot.name)} secret-${fp}`,
      );
    }
    adminChannelIdx = resolveAdminChannelIdx(config.adminChannel, channels);
    if (adminChannelIdx === undefined) {
      logInfo(
        `admin channel "${config.adminChannel}" not found in meshcore://channels`,
      );
      // Auto-create when configured. Only applies to a *name* — a `"#<index>"`
      // literal refers to an existing slot, so we never "create by index".
      const isNameRef = !config.adminChannel.startsWith("#");
      if (config.autoCreateAdminChannel && isNameRef) {
        adminChannelIdx = await provisionAdminChannelAtBoot({
          mcp,
          name: config.adminChannel,
          secret: config.adminChannelSecret,
          audit,
          homeNodeName,
        });
      } else {
        logInfo(
          `operator authority will NEVER be granted (fail-closed). ` +
            `Read-only and autonomous-permitted turns continue.`,
        );
      }
    } else {
      logInfo(
        `admin channel "${config.adminChannel}" resolved to channelIdx=${adminChannelIdx}`,
      );
      // The slot existed — check whether its on-device secret matches the
      // configured one. Mismatch always warns; an opt-in flag converts the
      // warning to an overwrite.
      const resolvedSlot = channels.find((c) => c.index === adminChannelIdx);
      if (
        resolvedSlot !== undefined &&
        config.adminChannelSecret !== undefined &&
        normalizeSecret(resolvedSlot.secret) !==
          normalizeSecret(config.adminChannelSecret)
      ) {
        adminChannelIdx = await reconcileAdminChannelSecret({
          mcp,
          homeNodeName,
          adminChannel: config.adminChannel,
          adminChannelIdx,
          configuredSecret: config.adminChannelSecret,
          onDeviceSecret: resolvedSlot.secret,
          authoritative: config.adminChannelSecretAuthoritative,
          audit,
        });
      }
    }
    // Resolve the prefilter channel set — names → slot indices. Channels
    // that don't resolve get a warning so a typo doesn't silently
    // disable the prefilter on a channel the operator expected it on.
    const prefilterIdxs = new Set<number>();
    for (const name of config.prefilterChannels) {
      const wanted = name.trim().toLowerCase();
      const match = channels.find(
        (c) => c.name.trim().toLowerCase() === wanted,
      );
      if (match === undefined) {
        logInfo(
          `WARNING — prefilter channel "${name}" did not resolve to a slot; ` +
            `the prefilter will not apply on that channel.`,
        );
      } else {
        prefilterIdxs.add(match.index);
        logInfo(
          `prefilter active on channel "${match.name}" (slot #${match.index})`,
        );
      }
    }
    prefilterChannelIdxSet = prefilterIdxs;
  } catch (err) {
    logError(
      "failed to read meshcore://channels — operator authority will NEVER be " +
        "granted (fail-closed). Read-only and autonomous-permitted turns continue.",
      err,
    );
  }

  // M8: build the per-node policy from validated `ElmerConfig.adminPolicy`
  // (PRD §8.6). Fail-closed defaults are inside the policy: an unspecified
  // tier ⇒ never, a non-allowlisted target ⇒ never, the home node is
  // implicit with the §8.6 conservative default when not explicitly
  // configured.
  const adminPolicy = createAdminPolicy({
    config: config.adminPolicy,
    homeNodeName,
  });

  // M8: compose the admin authorization wrap around the M3 facade executor
  // (PRD §8). M8 **replaces** the M7 `withConfirmation` wrap in the
  // production chain — this wrap intercepts every `admin_command` call,
  // classifies tier via `ADMIN_COMMANDS`, resolves §8.4 turn authority,
  // looks up §8.6 per-node policy, and routes through allow / confirm /
  // reject paths with an audit record on every outcome. M7's
  // {@link withConfirmation} module stays (its `Confirmer` /
  // `PreviewBuilder` / `LoggingPermissiveConfirmer` interfaces are reused
  // here), but `withConfirmation` itself is no longer wrapped onto the
  // production executor.
  const guardedExecutor = withAdminAuthz(executor, {
    policy: adminPolicy,
    adminChannelIdx,
    operatorPubkeys: config.operatorPubkeys,
    homeNodeName,
    confirmer: new LoggingPermissiveConfirmer({
      logger: {
        info: (message) => process.stderr.write(`meshcore-elmer: ${message}\n`),
        error: (message, err) => logError(message, err),
      },
    }).confirm,
    previewBuilder: defaultPreviewBuilder(),
    audit,
    clock,
    adminCatalogue,
    onError: (err) => {
      logError("admin authz flow error (fail-closed)", err);
    },
  });

  // Bootstrap the agent / environment / session idempotently. With all three
  // ids pre-set in env (ELMER_AGENT_ID / ELMER_ENVIRONMENT_ID / ELMER_SESSION_ID)
  // this is a triple-retrieve and the session reattaches to its prior
  // conversation history (PRD §10). On a fresh boot the helpers create the
  // resources and log the new ids to stderr for the operator to persist.
  // Bootstrap the three Managed Agents resources with the layered precedence
  // documented in `src/state.ts`: env var > state file > mint + persist. The
  // env-var path stays authoritative (production injects from SSM/Secrets);
  // the state file is the dev convenience that means an operator does not
  // have to copy-paste minted ids from stderr into `.env.local`.
  //
  // A malformed state file is fatal here on purpose — silently discarding a
  // stale id risks orphaning a paid-for cloud resource on the next mint
  // (see `readState`'s docstring); `rm <stateFile>` is the explicit reset.
  logInfo(`reading bridge state file (${config.stateFile})`);
  let state: BridgeState = readState(config.stateFile);
  // Snapshot the pre-bootstrap state so we can tell post-mint whether
  // anything was newly created (and trigger orphan cleanup accordingly).
  const startState: BridgeState = { ...state };

  logInfo("bootstrapping Managed Agents agent + environment + session");
  const anthropic = new Anthropic({ apiKey: config.anthropicApiKey });

  const agentId = await ensureAgent(anthropic, {
    model: config.model,
    agentId: config.agentId ?? state.agentId,
    tools,
    enableAgentToolset: !config.disableMemory,
    system: buildSystemPrompt({
      messageMaxChars: config.messageMaxChars,
      homeNodeName,
      adminChannel:
        adminChannelIdx === undefined
          ? undefined
          : { name: config.adminChannel, index: adminChannelIdx },
      memoryEnabled: !config.disableMemory,
      adminCatalogue,
    }),
  });
  state = persistIfChanged(config.stateFile, state, { ...state, agentId });

  const environmentId = await ensureEnvironment(anthropic, {
    environmentId: config.environmentId ?? state.environmentId,
  });
  state = persistIfChanged(config.stateFile, state, { ...state, environmentId });

  // Memory store: workspace-scoped, persists across session re-mints. We
  // ensure it BEFORE the session so we can attach it as a resource at
  // session-create time (Anthropic memory docs: resources can only be
  // attached at session creation, not added later).
  let memoryStoreId: string | undefined;
  if (!config.disableMemory) {
    const requestedMemoryStoreId =
      config.memoryStoreId ?? state.memoryStoreId;
    try {
      memoryStoreId = await ensureMemoryStore(anthropic, {
        memoryStoreId: requestedMemoryStoreId,
      });
    } catch (err) {
      // A persisted memoryStoreId can become stale if the store was
      // archived or deleted out-of-band — `retrieve` then 404s and
      // crashes boot. Fall back to minting a fresh store rather than
      // bricking the bridge. Operator should clear the stale id at
      // their convenience (the warning tells them how).
      logError(
        `memory store retrieve failed for id=${requestedMemoryStoreId ?? "<none>"}; ` +
          `falling back to mint. Clear ELMER_MEMORY_STORE_ID and the ` +
          `memoryStoreId field in .elmer-state.json, then restart`,
        err,
      );
      memoryStoreId = await ensureMemoryStore(anthropic, {
        memoryStoreId: undefined,
      });
    }
    state = persistIfChanged(config.stateFile, state, {
      ...state,
      memoryStoreId,
    });
  }

  const sessionId = await ensureSession(anthropic, {
    agentId,
    environmentId,
    sessionId: config.sessionId ?? state.sessionId,
    memoryStoreId,
    memoryInstructions:
      memoryStoreId === undefined ? undefined : MEMORY_PROTOCOL_BRIEF,
  });
  state = persistIfChanged(config.stateFile, state, { ...state, sessionId });

  // Dev-side cleanup: if any of the resources was just minted (i.e., the
  // operator started fresh by removing the state file / env vars) and
  // ELMER_CLEANUP_ORPHANS is on, archive every elmer-named agent /
  // environment / session / memory store left over from prior runs.
  // Production deploys inject all four ids from SSM/Secrets so `minted` is
  // false there and cleanup never runs regardless of the flag.
  const minted =
    (config.agentId ?? startState.agentId) !== agentId ||
    (config.environmentId ?? startState.environmentId) !== environmentId ||
    (config.sessionId ?? startState.sessionId) !== sessionId ||
    (!config.disableMemory &&
      (config.memoryStoreId ?? startState.memoryStoreId) !== memoryStoreId);
  if (config.cleanupOrphans && minted) {
    logInfo("cleaning up orphaned Managed Agents resources");
    const counts = await cleanupOrphans(
      anthropic,
      { agentId, environmentId, sessionId, memoryStoreId },
      (err) => logError("cleanup failed for one resource", err),
    );
    logInfo(
      `cleanup archived ${counts.agents} agent(s), ${counts.environments} environment(s), ` +
        `${counts.sessions} session(s), ${counts.memoryStores} memory store(s)`,
    );
  }

  const session = new ManagedAgentSession({
    client: anthropic,
    sessionId,
    agentId,
    environmentId,
    model: config.model,
    tools,
  });

  // M5: construct the real conversation-policy coalescer. The coalescer owns
  // the §5.4 refractory gate internally — it wraps the executor it receives
  // before dispatching it through `runTurn`, so the bridge does not need to
  // know anything about refractory. Passing the coalescer as `sink` is the
  // entire production wiring.
  const priorityKeywords = parsePriorityKeywords(
    process.env.ELMER_PRIORITY_KEYWORDS,
  );
  const coalescer = createCoalescer({
    session,
    // M7: the coalescer wraps refractory around whatever executor it
    // receives. Passing the M7 `guardedExecutor` here is what threads
    // refractory check → confirmation check → inner facade through every
    // turn (PRD §4.3, §5.4). Production composition order is documented
    // on `src/confirm.ts`.
    executor: guardedExecutor,
    buildContext: (event) => buildContextFromEvent(event),
    formatUserMessage: (events, ctx, nowMs) =>
      formatUserMessageWindow(events, ctx, nowMs),
    clock,
    onError: (err) => {
      logError("coalescer turn error", err);
    },
    // Observability: one line per coalesced-window fire. Also resets the
    // per-turn `turnHadSuccessfulSend` flag so the "reply without send"
    // guard checked in loggedRecordOutcome starts fresh.
    onTurnFired: ({ threadKey, eventCount, isPriority }) => {
      turnHadSuccessfulSend = false;
      logInfo(
        `window thread=${threadKey} events=${eventCount}` +
          (isPriority ? " priority=true" : "") +
          " → turn",
      );
    },
    // Observability: one line per window the prefilter dropped (the
    // agent was never invoked). Surfaces what the model didn't see.
    onPrefiltered: ({ threadKey, eventCount, outcome }) => {
      logInfo(
        `window thread=${threadKey} events=${eventCount} → ${outcome.decision} (${outcome.reason})`,
      );
    },
    // The bridge's cheap pre-filter — only consulted by the coalescer
    // for non-priority windows on threads that aren't in their sticky
    // open window. Returns an ignore outcome when no signal matches; the
    // agent is never invoked. See buildBridgePrefilter for the rules.
    prefilter: buildBridgePrefilter({
      homeNodeName,
      prefilterChannelIdxSet,
      priorityKeywords,
    }),
    // Observability: one line per tool dispatch — including refractory blocks
    // that never reach the inner facade. Suppress `report_outcome` because
    // its decoded outcome is already logged via `loggedRecordOutcome`.
    // Also feeds the `turnHadSuccessfulSend` flag — a non-error
    // send_mesh_message result is what makes `decision:"reply"` a real reply.
    onToolResult: ({ name, input, result, refractoryBlocked }) => {
      if (
        name === "send_mesh_message" &&
        !refractoryBlocked &&
        !result.content.startsWith("error:")
      ) {
        turnHadSuccessfulSend = true;
      }
      const line = formatToolResult(name, input, result, refractoryBlocked);
      if (line !== "") logInfo(line);
    },
    // Observability: one line per window the prefilter routed to passive.
    onPassiveBuffered: ({ threadKey, eventCount, bufferSize, reason }) => {
      logInfo(
        `window thread=${threadKey} events=${eventCount} → passive ` +
          `(buffered=${bufferSize}; ${reason})`,
      );
    },
    // Observability: one line per ambient turn fired (passive ceiling/cap
    // reached, or passive buffer drained into a regular turn).
    onAmbientFired: ({ threadKey, eventCount, cause }) => {
      logInfo(
        `ambient thread=${threadKey} events=${eventCount} cause=${cause}`,
      );
    },
    tunables: {
      priorityKeywords,
      passiveBufferCeilingMs: config.passiveBuffer.ceilingMs,
      passiveBufferMaxCount: config.passiveBuffer.maxCount,
    },
  });

  // M6: construct the scheduled-check supervisor — periodic autonomous
  // turns (PRD §4.2). Cadence comes from config (`ELMER_SUPERVISOR_INTERVAL_MS`,
  // default 15 minutes). The supervisor dispatches through
  // `coalescer.runAutonomousTurn`, so its turns serialize against any
  // coalesced window's turn on the coalescer's single internal chain — no
  // second turn chain anywhere in src/ (PRD §10).
  const supervisor = createSupervisor({
    coalescer,
    clock,
    intervalMs: config.supervisor.intervalMs,
    userMessageFactory: () =>
      buildAutonomousUserMessage({ memoryEnabled: !config.disableMemory }),
    onError: (err) => {
      logError("supervisor turn error", err);
    },
  });

  // Build the bridge and start the inbound spine.
  const bridge = new Bridge({
    mcp,
    session,
    eventLog,
    // The bridge's `executor` field is only consulted when no `sink` is
    // injected (it constructs the M4 trivial sink for tests). The
    // production path passes `sink: coalescer`, so this is defensive
    // consistency with the coalescer's M7-guarded executor.
    executor: guardedExecutor,
    clock,
    sink: coalescer,
    supervisor,
    // Observability: one line per filter-survivor inbound event.
    onInboundEvent: (event) => {
      logInfo(formatInboundEvent(event));
    },
    onError: (err) => {
      // Failing turns / ingestion pulls must not tear the bridge down (PRD §3).
      logError("bridge error (turn or ingestion)", err);
    },
  });
  recorder.attach(bridge);

  logInfo(`starting bridge — sessionId=${sessionId} agentId=${agentId}`);
  await bridge.start();
  logInfo("bridge running");

  // Boot announce: one flood advert + one short message on the admin
  // channel so operators monitoring it know the bridge is up (e.g. after
  // a planned restart). Both are direct device-layer calls — they
  // bypass the agent, the coalescer's refractory, and the audit gate.
  // Self-echo filtering (PRD §5.4 layer 2) keeps the bridge's own
  // channel send from coming back through as a turn.
  if (config.broadcastOnBoot) {
    await broadcastBootNotice({
      mcp,
      homeNodeName,
      adminChannelIdx,
      agentId,
      toolCount: tools.length,
    });
  }

  const shutdown = async (): Promise<void> => {
    logInfo("shutting down bridge");
    await bridge.stop();
    await mcp.close();
    logInfo("shutdown complete");
  };

  return { mcp, clock, bridge, shutdown };
}

// Run when invoked directly (not when imported, e.g. by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    if (err instanceof ConfigError) {
      process.stderr.write(`config error: ${err.message}\n`);
    } else {
      logError("fatal", err);
    }
    process.exitCode = 1;
  });
}

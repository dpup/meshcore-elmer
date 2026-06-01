/**
 * Configuration — env vars → a validated, typed {@link ElmerConfig} (PRD §9.1).
 *
 * meshcore-elmer is the **policy / conversation bridge** (PRD §1, §3): it owns no
 * devices and hosts no model. This module reads the bridge's own environment,
 * validates it with Zod, and fails fast with a **legible, actionable**
 * {@link ConfigError} — naming the bad var and what was expected — so a
 * mis-wired launcher gets a usable message, not a stack trace. It mirrors the
 * sibling `@dpup/meshcore-mcp`'s `loadConfig` / `ConfigError` contract.
 *
 * What it produces feeds two seams:
 * - **the agent above** — `anthropicApiKey`, the `agentId`/`environmentId`/
 *   `sessionId` bootstrap ids, and the `model` default (M2+); and
 * - **the device layer below** — `mcp.{command,args,env}`, the launch spec for
 *   the `meshcore-mcp` subprocess the {@link ElmerConfig} hands the MCP client.
 *
 * Note the credential boundary (PRD §8.4, plan §5): node passwords and channel
 * secrets are **`meshcore-mcp`'s**, carried opaquely through `mcp.env`. The
 * bridge passes them through; it never reads them. The `adminChannel` is named
 * here and resolved to a numeric `channelIdx` at startup (a later milestone);
 * `adminPolicy` is the static per-node tier→authority table (§8.6). Both are
 * parsed and shape-checked now but only consumed from M8.
 *
 * The only ambient input is `process.env`; {@link loadConfig} takes the
 * environment as an argument (default `process.env`) so its validation is
 * unit-testable with a synthetic env, never the real one.
 */

import { z } from "zod";

import type { RiskTier } from "@dpup/meshcore-mcp";

import { DEFAULT_STATE_FILE } from "./state.js";
import { SUPERVISOR_INTERVAL_DEFAULT_MS } from "./supervisor.js";

/** The default agent model (PRD §6). */
const DEFAULT_MODEL = "claude-sonnet-4-6";

/**
 * Default upper bound on `send_mesh_message` text. Matches the MeshCore
 * mobile client's cap — derived from the single-frame DM payload on the
 * conservative SF11/SF12 envelope after encryption framing. Operators can
 * tune via `ELMER_MESSAGE_MAX_CHARS`.
 */
const DEFAULT_MESSAGE_MAX_CHARS = 142;

/**
 * Default time ceiling on a per-thread passive buffer (15 min). Picked
 * to bound spend at ~4 ambient turns/hour per prefiltered channel —
 * comfortable for the most active public channel — while still keeping
 * the bot's memory of recent activity fresh enough to answer "who's
 * been talking on Public this hour?" without hours-old gaps. Tunable
 * via `ELMER_PASSIVE_BUFFER_MS`.
 */
const DEFAULT_PASSIVE_BUFFER_MS = 15 * 60_000;

/**
 * Default count cap on the per-thread passive buffer (30 events). At
 * ~150 chars/event, 30 events ≈ a 5 KB userMessage — comfortable
 * inside the prompt budget. Tunable via `ELMER_PASSIVE_BUFFER_MAX_COUNT`.
 */
const DEFAULT_PASSIVE_BUFFER_MAX_COUNT = 30;

/**
 * A required-authority level for an admin command tier (PRD §9.1, §8.6). The
 * turn's authority must meet or exceed the tier's requirement; `never` always
 * rejects. The `+` form additionally routes through the confirmation flow (§4.3).
 */
export type Authority = "autonomous" | "operator" | "operator+confirm" | "never";

/**
 * The validated bridge configuration (PRD §9.1).
 *
 * Some fields are unused until later milestones (the agent ids land at M2, the
 * `adminChannel`/`adminPolicy` gate at M8) — but the **shape is pinned now** so
 * those milestones build against a stable surface rather than reshaping config.
 */
export interface ElmerConfig {
  /** The Anthropic API key the bridge uses to drive the Managed Agents session. */
  anthropicApiKey: string;
  /** The agent id from bootstrap; persisted externally, absent on first run. */
  agentId?: string;
  /** The environment id from bootstrap; persisted externally, absent on first run. */
  environmentId?: string;
  /** The long-lived session id; persisted so a restart reattaches (PRD §10). */
  sessionId?: string;
  /**
   * Optional pre-bootstrapped memory store id (`memstore_…`). Same
   * precedence as the other three Managed Agents ids: env var wins,
   * state file second, mint third. Absent ⇒ first-run mint OR memory
   * disabled via {@link disableMemory}.
   */
  memoryStoreId?: string;
  /**
   * When `true`, the bridge skips memory-store creation and does NOT
   * enable the agent toolset on agent creation — the agent runs with
   * custom tools only, no bash/file/grep, no `/mnt/memory/` mount.
   * Default `false` (memory is on). Useful for tests, for incremental
   * adoption, and for operators who want to compare behavior with and
   * without persistent memory.
   *
   * Tied to the agent build: flipping this on or off invalidates an
   * existing agent's tool registry (the drift warning fires).
   */
  disableMemory: boolean;
  /** The agent model (PRD §6). Defaults to {@link DEFAULT_MODEL}. */
  model: string;

  /**
   * The `meshcore-mcp` subprocess launch spec — how the bridge starts the device
   * layer (PRD §3, §9.1). `command`/`args` spawn the binary; `env` carries the
   * device transport (`MESHCORE_HOST`/`MESHCORE_PORT`) and the credential/channel
   * secrets `meshcore-mcp` owns. The bridge passes `env` through opaquely; it
   * never reads node passwords or channel keys (PRD §8.4).
   */
  mcp: { command: string; args: string[]; env: Record<string, string> };

  /**
   * The sole channel admin commands are honored from (PRD §8). Named here (by
   * channel name, or `"#<index>"`); resolved to a numeric `channelIdx` at
   * startup via `meshcore://channels` (M8). Default `"elmer-admin"`.
   *
   * Fail-closed if unresolved AND {@link autoCreateAdminChannel} is `false`.
   * When auto-create is on, the entrypoint asks `meshcore-mcp.set_channel` to
   * provision the slot — see {@link adminChannelSecret} for the secret-supply
   * vs. mint-and-log paths.
   */
  adminChannel: string;

  /**
   * When `true` (default in `.env.local`, off in prod), the bridge asks the
   * home radio to create the configured {@link adminChannel} on startup if
   * the slot is missing — using {@link adminChannelSecret} if supplied,
   * otherwise minting a random 16-byte key the radio returns. The radio's
   * NVS persists the slot across bridge restarts.
   *
   * The agent itself never auto-creates channels — only the operator-
   * configured admin channel, only at startup, only if missing.
   */
  autoCreateAdminChannel: boolean;

  /**
   * Optional 32-hex-char (16-byte) admin-channel secret. When supplied AND
   * the bridge has to auto-create the slot, this is the key the radio
   * persists — so the operator can pre-decide the secret, share it with
   * operators out-of-band, then bring the bridge up and have everything
   * align without copying back from the bridge log.
   *
   * When the slot already exists, by default this value is *advisory*: the
   * radio's existing secret wins (since the channel may be shared with
   * other devices that hold the old key). The bridge logs a WARNING when
   * the configured secret and the on-device secret disagree, naming both
   * fingerprints. Operators who want the env var to be authoritative —
   * "force the radio's slot to match my config on every boot" — set
   * {@link adminChannelSecretAuthoritative} to `true`.
   *
   * If absent AND auto-create fires, `meshcore-mcp` mints a random key and
   * the bridge logs it loudly on a one-off banner line for the operator
   * to copy into their companion device.
   */
  adminChannelSecret?: string;

  /**
   * When `true`, the configured {@link adminChannelSecret} is treated as
   * the source of truth: at boot, if the resolved admin-channel slot's
   * secret on the radio doesn't match the env-var value, the bridge calls
   * `set_channel` to overwrite the slot. **Operators using the old secret
   * lose access on the channel until they update too** — share the new
   * secret out-of-band before flipping this.
   *
   * Default `false` — the radio's existing slot wins on a mismatch (a
   * WARNING fires either way, naming both fingerprints, so the operator
   * always sees the divergence). Opt-in via
   * `ELMER_ADMIN_CHANNEL_SECRET_AUTHORITATIVE=true`.
   */
  adminChannelSecretAuthoritative: boolean;

  /**
   * The static admin-node allowlist and per-node tier→authority policy (PRD
   * §8.6). An unspecified tier is treated as `never` (fail closed); never
   * inferred from mesh traffic.
   */
  adminPolicy: Record<string, Partial<Record<RiskTier, Authority>>>;

  /**
   * When `true` (default), the bridge transmits one short "online" notice
   * on the admin channel immediately after `bridge.start()` so operators
   * monitoring the channel know the bridge came up — useful in dev and
   * after a planned restart. Skipped when the admin channel didn't resolve
   * (no venue to announce on) and when the send fails (logged, not fatal).
   *
   * Off-switch for production deploys with other observability that don't
   * want a channel ping on every restart: set `ELMER_BROADCAST_ON_BOOT`
   * to `"false"`.
   */
  broadcastOnBoot: boolean;

  /**
   * Names of channels the bridge runs a cheap pre-filter on (default
   * `["Public"]`). On those channels, a window reaches the agent
   * **immediately** only when at least one event mentions the home
   * node by name, calls a radio check ("radio check", "anyone copy?",
   * "check check", etc.), or hits a priority keyword. Other windows
   * are routed into the per-thread **passive buffer** for an ambient
   * batch — see {@link passiveBuffer} for the time/count ceilings.
   * After a real turn runs on a thread OR the agent transmits on it,
   * the prefilter is bypassed for a sticky open window (5 min) so
   * follow-up context flows straight through unfiltered.
   *
   * Non-listed channels (including hashtag channels and the admin
   * channel) ALWAYS reach the agent immediately. DMs and autonomous
   * turns ditto. Pass `[]` to disable the prefilter entirely (every
   * window on every channel fires a real turn).
   *
   * Configured via `ELMER_PREFILTER_CHANNELS` (JSON array of strings).
   * Names are resolved to slot indices at startup by reading
   * `meshcore://channels`. A configured name that doesn't resolve logs
   * a warning and the prefilter is a no-op on that name.
   */
  prefilterChannels: readonly string[];

  /**
   * Tunables for the **passive buffer** — the per-thread holding tank
   * the prefilter routes non-trigger windows into on configured public
   * channels. The buffer fires one ambient turn (with
   * `ctx.ambient === true` so the agent defaults to silence per its
   * system prompt) when either ceiling hits:
   *
   * - `ceilingMs` (default 15 min) — measured from the first event of
   *   the current passive episode. Caps how long the agent's view of a
   *   public channel can be stale, and bounds spend (max ~4 ambient
   *   turns/hour per channel).
   * - `maxCount` (default 30 events) — caps the size of the ambient
   *   batch's userMessage so a chatty channel doesn't produce one huge
   *   prompt by sitting on the ceiling.
   *
   * Whichever fires first wins. Tuned via `ELMER_PASSIVE_BUFFER_MS`
   * and `ELMER_PASSIVE_BUFFER_MAX_COUNT`. Lowering `ceilingMs` makes
   * the bot's awareness fresher at the cost of more agent turns;
   * raising it saves cost at the cost of stale awareness.
   */
  passiveBuffer: { ceilingMs: number; maxCount: number };

  /**
   * Hard upper bound (chars) on `send_mesh_message` text. Default `142` —
   * the same cap the MeshCore mobile client enforces, derived from the
   * single-frame DM payload on the conservative SF11/SF12 envelope after
   * encryption framing. Over-limit sends are **rejected at the bridge**
   * with a legible error (rather than landing as a silent device timeout
   * the agent has to guess at).
   *
   * The number is surfaced in the `send_mesh_message` tool description so
   * the agent knows the constraint at prompt time. Tunable via
   * `ELMER_MESSAGE_MAX_CHARS` (positive integer) — only raise it if you
   * have evidence the local LoRa stack handles longer DMs cleanly.
   */
  messageMaxChars: number;

  /**
   * Log output format. `"text"` (default) is the human-scannable form
   * — one ISO-timestamped line per record, `meshcore-elmer:` /
   * `meshcore-elmer-audit:` source prefix, free-form message body.
   * Suitable for `tail -f` during development. `"json"` is the
   * one-record-per-line structured form for production deployments
   * that feed stderr into a log aggregator; each record is a JSON
   * object with stable `ts` / `source` / `level` / `event` fields.
   *
   * Configured via `ELMER_LOG_FORMAT` (`text` or `json`); malformed
   * values fail config load with an actionable error. The same flag
   * controls both runtime chatter and the audit log envelope —
   * audit records remain identifiable via the
   * `source: "meshcore-elmer-audit"` field in JSON mode and the
   * legacy `meshcore-elmer-audit:` prefix in text mode.
   */
  logFormat: "text" | "json";

  /**
   * Operator pubkey allowlist — the DM path to operator authority (PRD §8.4
   * extended, `docs/plans/2026-05-31-trusted-operators.md`). Each entry is
   * a hex public key (or prefix) of an authorized operator's companion
   * node. A verified DM from any matching sender resolves to operator
   * authority, parallel to a verified admin-channel post.
   *
   * Empty by default — closes the DM path so the admin channel stays the
   * sole locus (PRD §8.2 original model). Configured via
   * `ELMER_OPERATOR_PUBKEYS` as a JSON array of strings.
   */
  operatorPubkeys: readonly string[];

  /**
   * The M6 supervisor cadence (PRD §4.2). `intervalMs` is the period in
   * injected-clock milliseconds between scheduled autonomous turns; default
   * is {@link SUPERVISOR_INTERVAL_DEFAULT_MS} (15 minutes — PRD §4.2's
   * "every 15 minutes"). Tuned via `ELMER_SUPERVISOR_INTERVAL_MS` (a
   * positive integer); the env var is validated at load time and a malformed
   * value fails the bridge fast with a legible message rather than starting
   * with a quietly wrong cadence.
   */
  supervisor: { intervalMs: number };

  /**
   * Path to the bridge's local state file (the dev-side analog of production
   * env injection — see `src/state.ts`). Default `.elmer-state.json` in the
   * working directory; override via `ELMER_STATE_FILE`. The env-var path
   * stays authoritative — when `ELMER_AGENT_ID` etc. are set they win — so
   * this field is purely the fallback path the bridge reads when env vars
   * are absent and the path it writes minted ids back to.
   */
  stateFile: string;

  /**
   * When `true`, after a fresh bootstrap that minted at least one new
   * Managed Agents resource, archive any orphaned elmer-named agents /
   * environments / sessions (PRD §10 — "one long-lived session"; previous
   * runs' resources accumulate otherwise). Off by default for production
   * safety; defaulted on in the `.env.local` template for dev.
   *
   * Production deploys inject `ELMER_*_ID` from SSM/Secrets so the
   * bootstrap path always retrieves (never mints) and the cleanup never
   * triggers regardless of this flag.
   */
  cleanupOrphans: boolean;
}

/**
 * Thrown by {@link loadConfig} when the environment is invalid or incomplete.
 * Its `message` is the actionable diagnostic — the entrypoint prints it to
 * **stderr** and exits non-zero; it never lets a raw Zod error escape. Mirrors
 * the sibling `@dpup/meshcore-mcp`'s `ConfigError`.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** The set of `RiskTier` keys an `adminPolicy` entry may map (PRD §8.5). */
const RISK_TIERS = [
  "read",
  "benign",
  "config",
  "sensitive",
  "destructive",
] as const;

/** The required-authority values an `adminPolicy` entry may name (PRD §8.6). */
const AUTHORITIES = [
  "autonomous",
  "operator",
  "operator+confirm",
  "never",
] as const;

/**
 * Zod schema for the per-node admin policy table (§8.6): node id/name → a map of
 * `RiskTier` → {@link Authority}. `z.record` over an enum key already treats
 * every key as optional, so an entry may specify only the tiers it cares about
 * (the rest fall through to the fail-closed `never` default at the §8.4 gate).
 */
const adminPolicySchema = z.record(
  z.string(),
  z.record(z.enum(RISK_TIERS), z.enum(AUTHORITIES)),
);

/** Read a var, treating an empty/whitespace-only string as absent. */
function readVar(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Parse `ELMER_MCP_ARGS` — a JSON array of strings, the argv handed to the
 * `meshcore-mcp` binary. Absent ⇒ `[]`.
 */
function parseMcpArgs(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `ELMER_MCP_ARGS must be valid JSON (an array of string args): ${detail}.`,
    );
  }
  const result = z.array(z.string()).safeParse(parsed);
  if (!result.success) {
    throw new ConfigError("ELMER_MCP_ARGS must be a JSON array of strings.");
  }
  return result.data;
}

/**
 * Parse `ELMER_MCP_ENV` — a JSON object of string→string, the environment handed
 * to the `meshcore-mcp` subprocess (the device transport + the secrets the device
 * layer owns; PRD §8.4). Absent ⇒ `{}`.
 */
function parseMcpEnv(raw: string | undefined): Record<string, string> {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `ELMER_MCP_ENV must be valid JSON (an object of string→string): ${detail}.`,
    );
  }
  const result = z.record(z.string(), z.string()).safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(
      "ELMER_MCP_ENV must be a JSON object mapping string env-var name → string value.",
    );
  }
  return result.data;
}

/**
 * Parse `ELMER_ADMIN_POLICY` — a JSON object mapping node id/name → a partial
 * map of `RiskTier` → {@link Authority} (PRD §8.6). Absent ⇒ `{}` (no
 * allowlisted node; every state-changing admin call fails closed). Unknown tiers
 * or authorities are rejected with a legible message.
 */
function parseAdminPolicy(
  raw: string | undefined,
): Record<string, Partial<Record<RiskTier, Authority>>> {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `ELMER_ADMIN_POLICY must be valid JSON (an object of node → tier → authority): ${detail}.`,
    );
  }
  const result = adminPolicySchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigError(
      "ELMER_ADMIN_POLICY must map node id/name → an object of RiskTier " +
        `(${RISK_TIERS.join(" | ")}) → Authority (${AUTHORITIES.join(" | ")}).`,
    );
  }
  return result.data;
}

/**
 * Parse `ELMER_SUPERVISOR_INTERVAL_MS` — a positive integer of milliseconds,
 * the M6 supervisor cadence (PRD §4.2). Absent ⇒
 * {@link SUPERVISOR_INTERVAL_DEFAULT_MS}. A non-integer, non-positive, or
 * non-finite value throws with a legible message — failing fast at boot
 * rather than running with a quietly wrong cadence.
 */
function parseSupervisorIntervalMs(raw: string | undefined): number {
  if (raw === undefined) return SUPERVISOR_INTERVAL_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(
      "ELMER_SUPERVISOR_INTERVAL_MS must be a positive integer of milliseconds " +
        `(the supervisor's scheduled-check cadence — PRD §4.2). Got "${raw}".`,
    );
  }
  return parsed;
}

/**
 * Read and validate the bridge configuration from `env` (default `process.env`).
 *
 * **Required:**
 * - `ANTHROPIC_API_KEY` — the key the bridge uses to drive the session.
 * - `ELMER_MCP_COMMAND` — the `meshcore-mcp` binary to spawn (e.g.
 *   `"meshcore-mcp"` or `"node"`).
 * - `ELMER_ADMIN_CHANNEL` — the name (or `"#<index>"`) of the admin channel (§8).
 *
 * **Optional:**
 * - `ELMER_MCP_ARGS` (JSON string array), `ELMER_MCP_ENV` (JSON string→string) —
 *   the subprocess argv/env, carrying the device transport + the secrets
 *   `meshcore-mcp` owns (PRD §8.4); default `[]` / `{}`.
 * - `ELMER_MODEL` — the agent model; default `"claude-sonnet-4-6"`.
 * - `ELMER_AGENT_ID`, `ELMER_ENVIRONMENT_ID`, `ELMER_SESSION_ID`,
 *   `ELMER_MEMORY_STORE_ID` — bootstrap ids; absent on first run (M2,
 *   plus memory store from the M2-extension memory milestone).
 * - `ELMER_DISABLE_MEMORY` — when `"true"`, skip memory-store creation
 *   and do NOT register the agent toolset on agent creation. Default
 *   `false`. Flipping invalidates an existing agent's tool registry
 *   (the drift warning fires at boot).
 * - `ELMER_ADMIN_POLICY` (JSON) — the per-node tier→authority table (§8.6);
 *   default `{}`.
 * - `ELMER_SUPERVISOR_INTERVAL_MS` — the M6 scheduled-check cadence in ms
 *   (PRD §4.2); default {@link SUPERVISOR_INTERVAL_DEFAULT_MS} (15 minutes).
 * - `ELMER_STATE_FILE` — path to the bridge's local state file (see
 *   `src/state.ts`); default `.elmer-state.json` in the working directory.
 *   The env-var bootstrap ids above still win; this is the fallback path the
 *   bridge reads when they're absent and writes minted ids back to.
 * - `ELMER_CLEANUP_ORPHANS` — when `"true"` (or `"1"`/`"yes"`/`"on"`),
 *   archive every orphaned elmer-named agent / environment / session
 *   after a fresh-bootstrap run mints at least one new resource. Off by
 *   default for production safety. See `cleanupOrphans` in
 *   `src/agent/bootstrap.ts`.
 * - `ELMER_AUTO_CREATE_ADMIN_CHANNEL` — when `"true"` (default in
 *   `.env.local`, off in prod), the bridge creates the admin channel on
 *   the home radio at startup if the slot is missing.
 * - `ELMER_ADMIN_CHANNEL_SECRET` — 32-hex-character (16-byte) secret used
 *   when auto-creating the admin channel. Lets you pre-share the key
 *   out-of-band. When the channel already exists, by default the radio's
 *   on-device secret wins (a WARNING fires on mismatch); set
 *   `ELMER_ADMIN_CHANNEL_SECRET_AUTHORITATIVE=true` to make the env var
 *   authoritative and have the bridge overwrite the slot on every boot.
 * - `ELMER_ADMIN_CHANNEL_SECRET_AUTHORITATIVE` — when `"true"`, the
 *   configured admin-channel secret overrides the radio's existing slot
 *   on mismatch (the bridge calls `set_channel` at boot to reconcile).
 *   Off by default — operators using the OLD key lose access until they
 *   update, so the flag exists to require explicit opt-in.
 * - `ELMER_OPERATOR_PUBKEYS` — JSON array of operator MeshCore companion-
 *   node public keys (hex, ≥ 12 chars each). A verified DM from any
 *   matching sender resolves to operator authority, parallel to a verified
 *   admin-channel post (PRD §8.4 extended; see
 *   `docs/plans/2026-05-31-trusted-operators.md`). Empty by default — DM
 *   path closed.
 * - `ELMER_BROADCAST_ON_BOOT` — when `"true"` (default), the bridge
 *   transmits a flood advert and a one-line "online" notice on the admin
 *   channel right after `bridge.start()`. Set to `"false"` to suppress
 *   the announcements (production deploys with other observability may
 *   prefer no channel ping per restart).
 * - `ELMER_MESSAGE_MAX_CHARS` — positive integer; cap on
 *   `send_mesh_message` text. Default `142` (the MeshCore mobile client's
 *   cap). Over-limit sends are rejected at the bridge with an actionable
 *   error instead of landing as a silent device timeout.
 * - `ELMER_PREFILTER_CHANNELS` — JSON array of channel names the cheap
 *   pre-filter applies to. Default `["Public"]`. Windows on those
 *   channels only reach the agent when an event mentions the home node,
 *   calls a radio check, or hits a priority keyword. Pass `[]` to
 *   disable the prefilter.
 *
 * @throws {ConfigError} On any invalid/missing config, with an actionable
 *   message naming the offending var.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ElmerConfig {
  const anthropicApiKey = readVar(env, "ANTHROPIC_API_KEY");
  if (anthropicApiKey === undefined) {
    throw new ConfigError(
      "ANTHROPIC_API_KEY is required — the bridge uses it to drive the Managed Agents session.",
    );
  }

  const command = readVar(env, "ELMER_MCP_COMMAND");
  if (command === undefined) {
    throw new ConfigError(
      "ELMER_MCP_COMMAND is required — the meshcore-mcp binary the bridge spawns " +
        "as the device layer (e.g. \"meshcore-mcp\"). Its argv/env come from " +
        "ELMER_MCP_ARGS / ELMER_MCP_ENV.",
    );
  }

  const operatorPubkeys = parseOperatorPubkeys(
    readVar(env, "ELMER_OPERATOR_PUBKEYS"),
  );

  const adminChannel = readVar(env, "ELMER_ADMIN_CHANNEL") ?? "elmer-admin";
  const adminChannelSecret = readVar(env, "ELMER_ADMIN_CHANNEL_SECRET");
  if (adminChannelSecret !== undefined && !/^[0-9a-f]{32}$/i.test(adminChannelSecret)) {
    throw new ConfigError(
      "ELMER_ADMIN_CHANNEL_SECRET must be exactly 32 hex characters (a 16-byte key); " +
        "MeshCore channel secrets are 16 bytes.",
    );
  }
  const autoCreateAdminChannel = parseBoolean(
    readVar(env, "ELMER_AUTO_CREATE_ADMIN_CHANNEL"),
  );
  const adminChannelSecretAuthoritative = parseBoolean(
    readVar(env, "ELMER_ADMIN_CHANNEL_SECRET_AUTHORITATIVE"),
  );

  const args = parseMcpArgs(readVar(env, "ELMER_MCP_ARGS"));
  const mcpEnv = parseMcpEnv(readVar(env, "ELMER_MCP_ENV"));
  const adminPolicy = parseAdminPolicy(readVar(env, "ELMER_ADMIN_POLICY"));
  const model = readVar(env, "ELMER_MODEL") ?? DEFAULT_MODEL;
  const supervisorIntervalMs = parseSupervisorIntervalMs(
    readVar(env, "ELMER_SUPERVISOR_INTERVAL_MS"),
  );

  return {
    anthropicApiKey,
    agentId: readVar(env, "ELMER_AGENT_ID"),
    environmentId: readVar(env, "ELMER_ENVIRONMENT_ID"),
    sessionId: readVar(env, "ELMER_SESSION_ID"),
    memoryStoreId: readVar(env, "ELMER_MEMORY_STORE_ID"),
    disableMemory: parseBoolean(readVar(env, "ELMER_DISABLE_MEMORY")),
    model,
    mcp: { command, args, env: mcpEnv },
    adminChannel,
    autoCreateAdminChannel,
    adminChannelSecret,
    adminChannelSecretAuthoritative,
    adminPolicy,
    operatorPubkeys,
    supervisor: { intervalMs: supervisorIntervalMs },
    stateFile: readVar(env, "ELMER_STATE_FILE") ?? DEFAULT_STATE_FILE,
    cleanupOrphans: parseBoolean(readVar(env, "ELMER_CLEANUP_ORPHANS")),
    broadcastOnBoot: parseBooleanDefaultTrue(
      readVar(env, "ELMER_BROADCAST_ON_BOOT"),
    ),
    messageMaxChars: parseMessageMaxChars(
      readVar(env, "ELMER_MESSAGE_MAX_CHARS"),
    ),
    logFormat: parseLogFormat(readVar(env, "ELMER_LOG_FORMAT")),
    prefilterChannels: parsePrefilterChannels(
      readVar(env, "ELMER_PREFILTER_CHANNELS"),
    ),
    passiveBuffer: {
      ceilingMs: parsePositiveIntMs(
        readVar(env, "ELMER_PASSIVE_BUFFER_MS"),
        DEFAULT_PASSIVE_BUFFER_MS,
        "ELMER_PASSIVE_BUFFER_MS",
      ),
      maxCount: parsePositiveIntCount(
        readVar(env, "ELMER_PASSIVE_BUFFER_MAX_COUNT"),
        DEFAULT_PASSIVE_BUFFER_MAX_COUNT,
        "ELMER_PASSIVE_BUFFER_MAX_COUNT",
      ),
    },
  };
}

/**
 * Generic positive-integer-ms env parser. Used for tunables like
 * `ELMER_PASSIVE_BUFFER_MS`. Rejects non-integer / non-positive values
 * with an actionable error citing the env var name and default.
 */
function parsePositiveIntMs(
  raw: string | undefined,
  fallback: number,
  varName: string,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(
      `${varName} must be a positive integer (milliseconds). ` +
        `Default is ${fallback} ms. Got "${raw}".`,
    );
  }
  return parsed;
}

/**
 * Generic positive-integer-count env parser. Used for `ELMER_PASSIVE_BUFFER_MAX_COUNT`.
 */
function parsePositiveIntCount(
  raw: string | undefined,
  fallback: number,
  varName: string,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(
      `${varName} must be a positive integer (event count). ` +
        `Default is ${fallback}. Got "${raw}".`,
    );
  }
  return parsed;
}

/**
 * Parse `ELMER_PREFILTER_CHANNELS` — JSON array of channel names. Absent
 * ⇒ `["Public"]` (the universal MeshCore public channel where ambient
 * chatter typically lives). Pass `[]` to disable. Malformed JSON
 * surfaces a {@link ConfigError} naming the bad var.
 */
function parsePrefilterChannels(raw: string | undefined): readonly string[] {
  if (raw === undefined) return ["Public"];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `ELMER_PREFILTER_CHANNELS must be valid JSON (an array of channel name strings): ${detail}.`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new ConfigError(
      "ELMER_PREFILTER_CHANNELS must be a JSON array of channel name strings.",
    );
  }
  const out: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new ConfigError(
        "ELMER_PREFILTER_CHANNELS entries must be non-empty channel name strings.",
      );
    }
    out.push(entry.trim());
  }
  return out;
}

/**
 * Parse `ELMER_LOG_FORMAT` — `"text"` (default) or `"json"`. Anything
 * else fails with an actionable message rather than quietly falling
 * back, so an operator who typoed `"jsonl"` notices immediately.
 */
function parseLogFormat(raw: string | undefined): "text" | "json" {
  if (raw === undefined) return "text";
  const v = raw.trim().toLowerCase();
  if (v === "text" || v === "json") return v;
  throw new ConfigError(
    `ELMER_LOG_FORMAT must be "text" or "json" — got "${raw}". ` +
      `"text" is human-scannable (default); "json" emits one ` +
      `structured record per line for ingestion into a log aggregator.`,
  );
}

/**
 * Parse `ELMER_MESSAGE_MAX_CHARS` — positive integer (chars), the
 * `send_mesh_message` text cap. Absent ⇒ {@link DEFAULT_MESSAGE_MAX_CHARS}.
 * Rejects non-integer / non-positive values with an actionable message.
 */
function parseMessageMaxChars(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_MESSAGE_MAX_CHARS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(
      "ELMER_MESSAGE_MAX_CHARS must be a positive integer (chars) — the " +
        "upper bound for `send_mesh_message` text. The MeshCore mobile " +
        `client caps at 142; default is ${DEFAULT_MESSAGE_MAX_CHARS}. ` +
        `Got "${raw}".`,
    );
  }
  return parsed;
}

/**
 * Boolean env parser whose default (when absent or unrecognized) is
 * `true`. Used for opt-out flags like `ELMER_BROADCAST_ON_BOOT` where
 * the helpful default is on and the operator opts out explicitly.
 */
function parseBooleanDefaultTrue(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  return !(v === "false" || v === "0" || v === "no" || v === "off");
}

/**
 * The canonical full MeshCore companion-node public key length, in hex
 * characters (32 bytes = 64 hex chars). Entries shorter than this are
 * accepted (down to the 12-hex collision-resistance floor) but the
 * config loader emits a stderr WARNING — a short prefix can collide and
 * is forgeable with ~2^(N·4 − 32) effort. Full pubkeys are the
 * recommended config for production.
 */
const FULL_OPERATOR_PUBKEY_HEX = 64;

/**
 * Parse `ELMER_OPERATOR_PUBKEYS` — a JSON array of hex pubkey strings (or
 * prefixes). Each entry must be `/^[0-9a-f]+$/i` with at least 12 hex
 * characters (one byte is too permissive — 6 bytes / 12 hex is the floor
 * for accidental-collision resistance). Absent or empty ⇒ `[]` (DM path
 * closed; admin-channel-only model).
 *
 * Entries are **normalized once here** (lowercased, trimmed, deduped) so
 * the per-turn prefix matcher (`src/admin/authz.ts::matchesOperatorPubkey`)
 * compares already-canonical strings — no per-call allocation, and
 * `["AABB…", "aabb…"]` is one operator, not two.
 *
 * **Short-entry warning.** Entries shorter than {@link FULL_OPERATOR_PUBKEY_HEX}
 * (the canonical full pubkey length) are accepted but logged to stderr at
 * config-load time. A 12-hex prefix is forgeable with ~2^16 effort and can
 * collide with other operators' keys — the audit's `matchedPubkey` becomes
 * ambiguous in either case. The 12-hex floor is intentionally retained for
 * debug / migration scenarios; production deploys should use full 64-hex
 * pubkeys.
 */
function parseOperatorPubkeys(raw: string | undefined): readonly string[] {
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `ELMER_OPERATOR_PUBKEYS must be valid JSON (an array of hex strings): ${detail}.`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new ConfigError(
      "ELMER_OPERATOR_PUBKEYS must be a JSON array of hex public keys.",
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string") {
      throw new ConfigError(
        "ELMER_OPERATOR_PUBKEYS entries must be hex strings " +
          "(operators' MeshCore companion-node public keys).",
      );
    }
    const normalized = entry.trim().toLowerCase();
    if (!/^[0-9a-f]{12,}$/.test(normalized)) {
      throw new ConfigError(
        `ELMER_OPERATOR_PUBKEYS entry "${entry}" is not a valid hex public key ` +
          "— must be 12 or more hex characters (a 6-byte prefix is the floor).",
      );
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (normalized.length < FULL_OPERATOR_PUBKEY_HEX) {
      const n = normalized.length;
      const forgeBits = Math.max(0, n * 4 - 32);
      process.stderr.write(
        `[WARN] ELMER_OPERATOR_PUBKEYS contains an entry of ${n} hex chars ` +
          `("${normalized}"); ${FULL_OPERATOR_PUBKEY_HEX} hex (the full pubkey) ` +
          "is recommended for unambiguous operator identification. A short " +
          `prefix can collide and is forgeable with ~2^${forgeBits} effort. ` +
          "Update the entry to the full key when possible.\n",
      );
    }
  }
  return out;
}

/**
 * Parse a boolean-ish env var. Accepts `"true"`/`"1"`/`"yes"`/`"on"`
 * (case-insensitive) as `true`; everything else (including absent) is
 * `false` — production-safe default.
 */
function parseBoolean(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

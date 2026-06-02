/**
 * Idempotent bootstrap of the three Managed Agents resources the bridge needs:
 * the **agent** (PRD §6 — model + system prompt + custom tool definitions), the
 * **environment** (cloud container — required but largely unused since custom
 * tools do all real work), and the long-lived **session** (PRD §10 — one
 * session, reattached on restart).
 *
 * Each helper is **id-or-create**: if the corresponding id is already in
 * {@link ElmerConfig} (persisted externally per PRD §10 — "no file write in
 * M2"), it retrieves and returns it; otherwise it creates the resource and
 * logs the newly minted id to **stderr** so an operator can persist it back
 * into the launcher's env for the next start.
 *
 * Why pure functions over the SDK client + config (and not part of the
 * {@link AgentSession} runtime): bootstrap runs once at startup, before any
 * turn — keeping it separate keeps {@link ManagedAgentSession}'s runtime
 * surface narrow (just `events.send` + `events.toolRunner`) and lets tests
 * construct the session adapter without exercising the create/retrieve paths.
 */

import type Anthropic from "@anthropic-ai/sdk";

import type { ElmerConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { CustomToolDef } from "./session.js";

/** The agent's human-readable name (PRD §6 — used by humans / dashboards). */
const AGENT_NAME = "meshcore-elmer";
/** The environment's human-readable name. */
const ENVIRONMENT_NAME = "meshcore-elmer-env";
/** The memory store's human-readable name (workspace-scoped). */
const MEMORY_STORE_NAME = "meshcore-elmer-memory";
/** Description shown to the agent (auto-injected into the system prompt). */
const MEMORY_STORE_DESCRIPTION =
  "Elmer's working memory: tagged episodes (watches, incidents, preferences, lessons, provisioning). " +
  "One markdown file per episode under /episodes/, with YAML frontmatter for tags + status. " +
  "Grep by tag, list by date. See the Memory section of the system prompt for the schema and protocol.";

/**
 * Inputs to {@link ensureAgent}. Carries the bits of {@link ElmerConfig} that
 * pin the agent shape (model, optional pre-bootstrapped id) plus the registered
 * custom tools (the agent-facing facade) and the system prompt. At M3 callers
 * pass the seven facade {@link CustomToolDef}s from `createTools(...)` plus the
 * `SYSTEM_PROMPT` constant from `./prompt.ts`.
 */
export interface EnsureAgentInputs {
  /** The pinned model (PRD §6 — default `claude-sonnet-4-6`). */
  model: string;
  /** Optional pre-bootstrapped agent id (PRD §9.1) — retrieve-only when set. */
  agentId?: string;
  /** The custom tools to register on the agent (PRD §7). */
  tools: CustomToolDef[];
  /** Optional system prompt (PRD §6) — drafted at M3 (`prompt.ts`), refined at M5. */
  system?: string;
  /**
   * When `true`, register `agent_toolset_20260401` alongside the custom
   * tools, with `bash` explicitly disabled. The enabled subset is `read`
   * / `write` / `edit` / `glob` / `grep` — required for the agent to
   * read and write memory at `/mnt/memory/…`. `bash` is excluded because
   * memory needs file tools only; including arbitrary shell execution
   * would be a prompt-injection blast-radius expansion (a successful
   * injection could shell-out via `bash` instead of being confined to
   * memory writes). Default `false` (custom tools only). Flipping this
   * for an existing `agentId` produces a tool-registry drift the warning
   * at boot will surface.
   */
  enableAgentToolset?: boolean;
  /**
   * Optional structured logger — production passes the
   * `createLogger`-built instance so bootstrap output respects
   * `ELMER_LOG_FORMAT`. Absent (tests) ⇒ raw stderr fallback, so the
   * test corpus keeps working without threading a logger through every
   * fixture.
   */
  logger?: Logger;
}

/**
 * Idempotently obtain the agent id. If {@link EnsureAgentInputs.agentId} is
 * supplied, retrieves the agent (so a 4xx surfaces a stale id at startup
 * rather than at the first turn). Otherwise creates a fresh agent and logs
 * the new id to stderr — operators persist it back into `ELMER_AGENT_ID`.
 *
 * Registers `agent_toolset_20260401` (read / write / edit / glob / grep —
 * `bash` explicitly disabled) when {@link EnsureAgentInputs.enableAgentToolset}
 * is set — the agent needs the file tools to read/write its memory store
 * mount, but doesn't need shell execution. The toolset is otherwise omitted
 * (custom tools only, PRD §6, plan §3); the mode is controlled by the
 * bridge entrypoint based on `ELMER_DISABLE_MEMORY`.
 *
 * ### Drift caveat for an already-bootstrapped agent (M3 → M5/M9)
 *
 * For an already-bootstrapped `agentId`, this currently performs a `retrieve`
 * only — the server-side agent (system prompt + tool registry) is **trusted**
 * to match the local M3 definitions. That is fine for M3 (the prompt + tools
 * are new at this milestone, so any operator running M3 reaches this path with
 * a fresh agent), but it means a later edit to `SYSTEM_PROMPT` or the tool set
 * will not propagate to an old agent until an explicit update.
 *
 * PRD §10 ("Mid-session updates") and plan §10 (the SDK's
 * `beta.agents.versions.create` / `client.beta.agents.update` mid-session
 * update path) allow this to be done while the session is `idle`. M5
 * (prompt refinement) and M9 (deploy) are where this should be wired —
 * either fingerprinting the local prompt + tool registry and bumping the
 * agent version when the fingerprint drifts, or a one-shot operator
 * `--update-agent` flag. Until then, drift is a documented risk, not a
 * silent surprise.
 */
export async function ensureAgent(
  client: Anthropic,
  inputs: EnsureAgentInputs,
): Promise<string> {
  if (inputs.agentId !== undefined) {
    // TODO(M9): bump the agent version via `beta.agents.versions.create`
    // when a drift is detected, rather than just warning. The warnings
    // below cover prompt + tool registry + toolset presence; the operator
    // chooses whether to mint fresh (`bun run dev:fresh`) or pin the old
    // agent intentionally.
    const existing = await client.beta.agents.retrieve(inputs.agentId);
    warnOnPromptDrift(existing, inputs.system, inputs.logger);
    warnOnToolDrift(
      existing,
      inputs.tools,
      inputs.enableAgentToolset === true,
      inputs.logger,
    );
    return existing.id;
  }
  const customTools = inputs.tools.map((t) => ({
    type: "custom" as const,
    name: t.name,
    description: t.description,
    input_schema: t.input_schema as {
      type: "object";
      [k: string]: unknown;
    },
  }));
  // When the toolset is on, disable `bash` explicitly via per-tool config
  // overrides. The agent only needs file tools (read/write/edit/glob/grep)
  // to operate its memory mount; `bash` would be unnecessary blast-radius
  // expansion if a prompt-injection ever hijacked a turn. The SDK applies
  // `configs[]` as overrides atop the default-enabled toolset, so naming
  // only `bash` here keeps every other tool at its default-on state.
  const tools = inputs.enableAgentToolset === true
    ? [
        {
          type: "agent_toolset_20260401" as const,
          configs: [{ name: "bash" as const, enabled: false }],
        },
        ...customTools,
      ]
    : customTools;
  const created = await client.beta.agents.create({
    name: AGENT_NAME,
    model: inputs.model,
    system: inputs.system ?? null,
    tools,
  });
  logBootstrap(
    inputs.logger,
    `created agent ${created.id} — persist as ELMER_AGENT_ID`,
  );
  return created.id;
}

/**
 * Bootstrap functions are called once at startup. Production passes a
 * structured `Logger` from `createLogger(...)` so the message respects
 * `ELMER_LOG_FORMAT`. Tests omit it — the fallback is the prior raw
 * `meshcore-elmer: …` stderr line so the test corpus keeps working
 * without a fixture change.
 */
function logBootstrap(logger: Logger | undefined, msg: string): void {
  if (logger !== undefined) {
    logger.info(msg);
    return;
  }
  process.stderr.write(`meshcore-elmer: ${msg}\n`);
}

/**
 * Compare the retrieved agent's server-side system prompt against the
 * bridge's current `inputs.system` and log one stderr warning when they
 * differ. Like {@link warnOnToolDrift}, this is **informational, not
 * fail-closed** — the operator may have pinned the old agent intentionally.
 *
 * The retrieved-agent shape varies across SDK versions; we read `system`
 * defensively and treat a missing/non-string field as "no comparison
 * possible." When the operator boots without a local `system` prompt
 * (`inputs.system === undefined`), we have nothing to compare against and
 * stay silent.
 */
function warnOnPromptDrift(
  existingAgent: unknown,
  localSystem: string | undefined,
  logger: Logger | undefined,
): void {
  if (localSystem === undefined) return;
  const remoteSystem = (existingAgent as { system?: unknown }).system;
  if (typeof remoteSystem !== "string") return;
  if (remoteSystem === localSystem) return;
  const agentId = (existingAgent as { id?: unknown }).id;
  const idLabel = typeof agentId === "string" ? agentId : "(unknown)";
  const message =
    `agent ${idLabel} system prompt drifts from this bridge build ` +
    `(local=${localSystem.length} chars, remote=${remoteSystem.length} chars). ` +
    "To mint a fresh agent (old session's network memory will be lost): " +
    "`bun run dev:fresh` (or manually: unset ELMER_AGENT_ID && " +
    "rm .elmer-state.json && bun run dev)";
  if (logger !== undefined) {
    logger.warn(message);
    return;
  }
  process.stderr.write(`meshcore-elmer: WARNING — ${message}\n`);
}

/**
 * Compare the retrieved agent's server-side tool registry against the
 * bridge's current `CustomToolDef[]` and log one stderr warning when the
 * name sets differ (drift caveat above, made loud).
 *
 * The retrieved-agent shape varies across SDK versions — we walk it
 * defensively and pull only `name` strings off the `tools` array. A
 * missing/unshaped `tools` field is treated as "no comparison possible"
 * and silently skipped rather than warning falsely.
 *
 * Also detects whether the `agent_toolset_20260401` wrapper is present on
 * the retrieved agent and compares its presence against the local
 * `enableAgentToolset` flag. The custom tool names are unaffected by
 * flipping `ELMER_DISABLE_MEMORY`, so the name-set comparison alone would
 * silently miss a memory-toolset presence flip across runs — the operator
 * would see an agent that can't read `/mnt/memory/` with no warning.
 *
 * Note: this is **informational, not fail-closed**. The operator may have
 * intentionally pinned an older agent to preserve session memory; we say
 * what we see and let them decide. To mint fresh: clear BOTH the env var
 * and the state file (each is a source of agentId on its own; the state
 * file is re-written after every successful retrieve, so removing it
 * once before unsetting the env var isn't enough).
 */
function warnOnToolDrift(
  existingAgent: unknown,
  localTools: CustomToolDef[],
  enableAgentToolset: boolean,
  logger: Logger | undefined,
): void {
  const remoteToolsRaw = (existingAgent as { tools?: unknown }).tools;
  if (!Array.isArray(remoteToolsRaw)) return;
  const remoteNames = new Set<string>();
  let remoteHasToolset = false;
  for (const t of remoteToolsRaw) {
    if (t === null || typeof t !== "object") continue;
    if ((t as { type?: unknown }).type === "agent_toolset_20260401") {
      remoteHasToolset = true;
    }
    if (typeof (t as { name?: unknown }).name === "string") {
      remoteNames.add((t as { name: string }).name);
    }
  }
  const localNames = new Set(localTools.map((t) => t.name));
  const missingOnAgent: string[] = [];
  const extraOnAgent: string[] = [];
  // Only run the name-set comparison when the remote returned at least one
  // named tool — older retrieved shapes that omit names entirely shouldn't
  // produce a false-positive "everything is missing" warning. The toolset
  // presence check is independent (it keys off `type`, not `name`) and
  // always runs.
  if (remoteNames.size > 0) {
    for (const n of localNames) if (!remoteNames.has(n)) missingOnAgent.push(n);
    for (const n of remoteNames) if (!localNames.has(n)) extraOnAgent.push(n);
  }
  const toolsetMismatch = remoteHasToolset !== enableAgentToolset;
  if (
    missingOnAgent.length === 0 &&
    extraOnAgent.length === 0 &&
    !toolsetMismatch
  ) {
    return;
  }
  const agentId = (existingAgent as { id?: unknown }).id;
  const idLabel = typeof agentId === "string" ? agentId : "(unknown)";
  // Multi-line so the remediation order is unambiguous: env var AND state
  // file must both be cleared before the next start — the state file is
  // re-written on every retrieve, so `rm` once before unsetting the env
  // var leaves a stale agentId behind on the next run.
  const parts: string[] = [
    `agent ${idLabel} tool registry drifts from this bridge build.`,
  ];
  if (toolsetMismatch) {
    parts.push(
      remoteHasToolset
        ? "toolset mismatch: agent has agent_toolset_20260401 but local config has memory disabled (ELMER_DISABLE_MEMORY=true)"
        : "toolset mismatch: local config has memory enabled but agent has no agent_toolset_20260401 — agent cannot read/write /mnt/memory/",
    );
  }
  if (missingOnAgent.length > 0 || extraOnAgent.length > 0) {
    parts.push(
      `missing on agent: ${missingOnAgent.length === 0 ? "(none)" : missingOnAgent.join(", ")}`,
    );
    parts.push(
      `extra on agent: ${extraOnAgent.length === 0 ? "(none)" : extraOnAgent.join(", ")}`,
    );
  }
  parts.push(
    "To mint a fresh agent (old session's network memory will be lost): `bun run dev:fresh` " +
      "(or manually: unset ELMER_AGENT_ID && rm .elmer-state.json && bun run dev)",
  );
  const message = parts.join(" — ");
  if (logger !== undefined) {
    logger.warn(message);
    return;
  }
  process.stderr.write(`meshcore-elmer: WARNING — ${message}\n`);
}

/**
 * Idempotently obtain the memory store id. Same retrieve-or-create
 * semantics as {@link ensureAgent}: if `memoryStoreId` is set, retrieve
 * (so a stale id surfaces at boot rather than at first read); otherwise
 * create a fresh store and log the new id to stderr — operators persist
 * it back into `ELMER_MEMORY_STORE_ID` (or let the state file capture it).
 *
 * The store is workspace-scoped: it survives session re-mints, so the
 * agent's accumulated knowledge persists across `bun run dev:fresh`
 * (PRD §10 — "the agent's memory of the network"). Memory is attached
 * to a session at creation only (cannot be added/removed mid-session).
 */
export async function ensureMemoryStore(
  client: Anthropic,
  config: Pick<ElmerConfig, "memoryStoreId"> & { logger?: Logger },
): Promise<string> {
  if (config.memoryStoreId !== undefined) {
    const existing = await client.beta.memoryStores.retrieve(
      config.memoryStoreId,
    );
    return existing.id;
  }
  const created = await client.beta.memoryStores.create({
    name: MEMORY_STORE_NAME,
    description: MEMORY_STORE_DESCRIPTION,
  });
  logBootstrap(
    config.logger,
    `created memory store ${created.id} — persist as ELMER_MEMORY_STORE_ID`,
  );
  return created.id;
}

/**
 * Idempotently obtain the environment id. Same retrieve-or-create semantics
 * as {@link ensureAgent}. The environment is a cloud container required by
 * Managed Agents — for elmer it is largely unused, but every session needs
 * one (PRD §6).
 */
export async function ensureEnvironment(
  client: Anthropic,
  config: Pick<ElmerConfig, "environmentId"> & { logger?: Logger },
): Promise<string> {
  if (config.environmentId !== undefined) {
    const existing = await client.beta.environments.retrieve(
      config.environmentId,
    );
    return existing.id;
  }
  const created = await client.beta.environments.create({
    name: ENVIRONMENT_NAME,
  });
  logBootstrap(
    config.logger,
    `created environment ${created.id} — persist as ELMER_ENVIRONMENT_ID`,
  );
  return created.id;
}

/**
 * Inputs to {@link ensureSession}: the (now-bootstrapped) agent + environment
 * ids and the optional pre-existing session id. The session id is what
 * "persists conversation history and accumulates the agent's working memory"
 * (PRD §10) — reattaching across restarts is the whole point.
 */
export interface EnsureSessionInputs {
  /** Resolved agent id from {@link ensureAgent}. */
  agentId: string;
  /** Resolved environment id from {@link ensureEnvironment}. */
  environmentId: string;
  /** Optional pre-bootstrapped session id — retrieve-only when set (PRD §10). */
  sessionId?: string;
  /**
   * Optional memory store id to attach as a `read_write` resource at
   * session-creation time. Ignored on reattach (resources can only be
   * attached at create-time, per Anthropic memory docs); the existing
   * session keeps whatever mounts it has. Pair with `memoryInstructions`
   * to surface tighter guidance in the auto-injected memory section of
   * the system prompt.
   */
  memoryStoreId?: string;
  /**
   * Per-session guidance shown to the agent alongside the memory store's
   * `name`/`description` (≤4096 chars, Anthropic-imposed). Used to anchor
   * the protocol (filename scheme, tag taxonomy) without bloating the
   * cached prompt prefix.
   */
  memoryInstructions?: string;
  /**
   * Optional structured logger — same opt-in shape as
   * {@link EnsureAgentInputs.logger}. Production wires the
   * `createLogger`-built instance from `src/index.ts`; tests omit it.
   */
  logger?: Logger;
}

/**
 * Idempotently obtain the session id. If `sessionId` is set, reattaches by
 * retrieving the session (preserving conversation history per PRD §10).
 * Otherwise creates a new session against the resolved agent + environment
 * and logs the new id to stderr — operators persist it back into
 * `ELMER_SESSION_ID`.
 */
export async function ensureSession(
  client: Anthropic,
  inputs: EnsureSessionInputs,
): Promise<string> {
  if (inputs.sessionId !== undefined) {
    const existing = await client.beta.sessions.retrieve(inputs.sessionId);
    return existing.id;
  }
  const resources: NonNullable<
    Parameters<typeof client.beta.sessions.create>[0]["resources"]
  > = [];
  if (inputs.memoryStoreId !== undefined) {
    resources.push({
      type: "memory_store" as const,
      memory_store_id: inputs.memoryStoreId,
      access: "read_write" as const,
      ...(inputs.memoryInstructions !== undefined
        ? { instructions: inputs.memoryInstructions }
        : {}),
    });
  }
  const created = await client.beta.sessions.create({
    agent: inputs.agentId,
    environment_id: inputs.environmentId,
    ...(resources.length > 0 ? { resources } : {}),
  });
  logBootstrap(
    inputs.logger,
    `created session ${created.id} — persist as ELMER_SESSION_ID`,
  );
  return created.id;
}

/** Counts returned by {@link cleanupOrphans} — useful for the operator log line. */
export interface OrphanCleanupCounts {
  agents: number;
  environments: number;
  sessions: number;
  memoryStores: number;
}

/**
 * Archive every orphaned Managed Agents resource the bridge previously
 * minted but no longer references. Defined as a no-op when no orphans are
 * found, so the caller can invoke it unconditionally on every fresh mint.
 *
 * ### When to call this
 *
 * Only after a fresh bootstrap (i.e., {@link ensureAgent} /
 * {@link ensureEnvironment} / {@link ensureSession} minted at least one new
 * resource, rather than retrieving every id from env vars or the state
 * file). The production deploy injects env vars from SSM/Secrets so
 * nothing is ever minted there — cleanup never runs and a stable
 * long-running bridge can't accidentally archive its own resources.
 *
 * ### Filter
 *
 * - **Agents** with `name === "meshcore-elmer"` and `archived_at === null`,
 *   excluding `keep.agentId`. These are the previous bridge instances.
 * - **Sessions** whose `agent.id` is in that elmer-agent set and that
 *   aren't archived and aren't `keep.sessionId`. We filter sessions by their
 *   embedded agent reference (sessions have no name field) so unrelated
 *   sessions on other agents are untouched.
 * - **Environments** with `name === "meshcore-elmer-env"` and
 *   `archived_at === null`, excluding `keep.environmentId`.
 *
 * Sessions are archived **before** agents so an agent's children don't
 * outlive their parent in a half-cleaned state.
 *
 * Errors archiving individual resources are routed through `onError` and
 * swallowed — partial cleanup is better than a crashed bootstrap.
 */
export async function cleanupOrphans(
  client: Anthropic,
  keep: {
    agentId: string;
    environmentId: string;
    sessionId: string;
    memoryStoreId?: string;
  },
  onError?: (err: unknown) => void,
): Promise<OrphanCleanupCounts> {
  const counts: OrphanCleanupCounts = {
    agents: 0,
    environments: 0,
    sessions: 0,
    memoryStores: 0,
  };

  // Step 1: collect every live elmer agent id (by name).
  const elmerAgentIds = new Set<string>();
  try {
    for await (const a of client.beta.agents.list({})) {
      if (a.name === AGENT_NAME && a.archived_at === null) {
        elmerAgentIds.add(a.id);
      }
    }
  } catch (err) {
    if (onError !== undefined) onError(err);
    // Without the agent list we can't safely cleanup sessions; bail out.
    return counts;
  }

  // Step 2: archive sessions tied to any elmer agent except the keeper —
  // before archiving the agents themselves, so we don't leave dangling
  // sessions on archived parents.
  try {
    for await (const s of client.beta.sessions.list({})) {
      if (s.archived_at !== null) continue;
      if (s.id === keep.sessionId) continue;
      if (!elmerAgentIds.has(s.agent.id)) continue;
      try {
        await client.beta.sessions.archive(s.id);
        counts.sessions += 1;
      } catch (err) {
        if (onError !== undefined) onError(err);
      }
    }
  } catch (err) {
    if (onError !== undefined) onError(err);
  }

  // Step 3: archive every elmer agent that isn't the keeper.
  for (const id of elmerAgentIds) {
    if (id === keep.agentId) continue;
    try {
      await client.beta.agents.archive(id);
      counts.agents += 1;
    } catch (err) {
      if (onError !== undefined) onError(err);
    }
  }

  // Step 4: archive every elmer environment that isn't the keeper.
  try {
    for await (const e of client.beta.environments.list({})) {
      if (e.name !== ENVIRONMENT_NAME) continue;
      if (e.archived_at !== null) continue;
      if (e.id === keep.environmentId) continue;
      try {
        await client.beta.environments.archive(e.id);
        counts.environments += 1;
      } catch (err) {
        if (onError !== undefined) onError(err);
      }
    }
  } catch (err) {
    if (onError !== undefined) onError(err);
  }

  // Step 5: archive every elmer memory store that isn't the keeper.
  // Memory stores are workspace-scoped and persistent (PRD §10 — "the
  // agent's memory of the network"), so when an operator does
  // `bun run dev:fresh` they want orphaned stores cleared too. When the
  // current run has no memory store (memory disabled), we keep all
  // existing elmer stores — they may belong to other runs.
  if (keep.memoryStoreId !== undefined) {
    try {
      for await (const s of client.beta.memoryStores.list({})) {
        if (s.name !== MEMORY_STORE_NAME) continue;
        if (s.archived_at !== null) continue;
        if (s.id === keep.memoryStoreId) continue;
        try {
          await client.beta.memoryStores.archive(s.id);
          counts.memoryStores += 1;
        } catch (err) {
          if (onError !== undefined) onError(err);
        }
      }
    } catch (err) {
      if (onError !== undefined) onError(err);
    }
  }

  return counts;
}

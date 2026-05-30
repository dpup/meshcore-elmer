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
import type { CustomToolDef } from "./session.js";

/** The agent's human-readable name (PRD §6 — used by humans / dashboards). */
const AGENT_NAME = "meshcore-elmer";
/** The environment's human-readable name. */
const ENVIRONMENT_NAME = "meshcore-elmer-env";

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
  /** The custom tools to register on the agent (PRD §7). M3 fills the seven. */
  tools: CustomToolDef[];
  /** Optional system prompt (PRD §6) — drafted at M3 (`prompt.ts`), refined at M5. */
  system?: string;
}

/**
 * Idempotently obtain the agent id. If {@link EnsureAgentInputs.agentId} is
 * supplied, retrieves the agent (so a 4xx surfaces a stale id at startup
 * rather than at the first turn). Otherwise creates a fresh agent and logs
 * the new id to stderr — operators persist it back into `ELMER_AGENT_ID`.
 *
 * **Never** registers `betaAgentToolset20260401` — custom tools only (PRD §6,
 * plan §3).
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
    // TODO(M5/M9): fingerprint `inputs.system` + `inputs.tools` and bump the
    // agent version via `beta.agents.versions.create` when the fingerprint
    // diverges from the retrieved agent. See the drift caveat above.
    const existing = await client.beta.agents.retrieve(inputs.agentId);
    warnOnToolDrift(existing, inputs.tools);
    return existing.id;
  }
  const created = await client.beta.agents.create({
    name: AGENT_NAME,
    model: inputs.model,
    system: inputs.system ?? null,
    tools: inputs.tools.map((t) => ({
      type: "custom" as const,
      name: t.name,
      description: t.description,
      input_schema: t.input_schema as {
        type: "object";
        [k: string]: unknown;
      },
    })),
  });
  process.stderr.write(
    `meshcore-elmer: created agent ${created.id} — persist as ELMER_AGENT_ID\n`,
  );
  return created.id;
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
): void {
  const remoteToolsRaw = (existingAgent as { tools?: unknown }).tools;
  if (!Array.isArray(remoteToolsRaw)) return;
  const remoteNames = new Set<string>();
  for (const t of remoteToolsRaw) {
    if (
      t !== null &&
      typeof t === "object" &&
      typeof (t as { name?: unknown }).name === "string"
    ) {
      remoteNames.add((t as { name: string }).name);
    }
  }
  if (remoteNames.size === 0) return;
  const localNames = new Set(localTools.map((t) => t.name));
  const missingOnAgent: string[] = [];
  const extraOnAgent: string[] = [];
  for (const n of localNames) if (!remoteNames.has(n)) missingOnAgent.push(n);
  for (const n of remoteNames) if (!localNames.has(n)) extraOnAgent.push(n);
  if (missingOnAgent.length === 0 && extraOnAgent.length === 0) return;
  const agentId = (existingAgent as { id?: unknown }).id;
  const idLabel = typeof agentId === "string" ? agentId : "(unknown)";
  // Multi-line so the remediation order is unambiguous: env var AND state
  // file must both be cleared before the next start — the state file is
  // re-written on every retrieve, so `rm` once before unsetting the env
  // var leaves a stale agentId behind on the next run.
  process.stderr.write(
    `meshcore-elmer: WARNING — agent ${idLabel} tool registry drifts from this bridge build.\n` +
      `  missing on agent: ${missingOnAgent.length === 0 ? "(none)" : missingOnAgent.join(", ")}\n` +
      `  extra on agent:   ${extraOnAgent.length === 0 ? "(none)" : extraOnAgent.join(", ")}\n` +
      `  To mint a fresh agent (old session's network memory will be lost), run BOTH:\n` +
      `    unset ELMER_AGENT_ID\n` +
      `    rm .elmer-state.json\n` +
      `  then restart. Clearing only one leaves the stale agentId on the next start.\n`,
  );
}

/**
 * Idempotently obtain the environment id. Same retrieve-or-create semantics
 * as {@link ensureAgent}. The environment is a cloud container required by
 * Managed Agents — for elmer it is largely unused, but every session needs
 * one (PRD §6).
 */
export async function ensureEnvironment(
  client: Anthropic,
  config: Pick<ElmerConfig, "environmentId">,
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
  process.stderr.write(
    `meshcore-elmer: created environment ${created.id} — persist as ELMER_ENVIRONMENT_ID\n`,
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
  const created = await client.beta.sessions.create({
    agent: inputs.agentId,
    environment_id: inputs.environmentId,
  });
  process.stderr.write(
    `meshcore-elmer: created session ${created.id} — persist as ELMER_SESSION_ID\n`,
  );
  return created.id;
}

/** Counts returned by {@link cleanupOrphans} — useful for the operator log line. */
export interface OrphanCleanupCounts {
  agents: number;
  environments: number;
  sessions: number;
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
  keep: { agentId: string; environmentId: string; sessionId: string },
  onError?: (err: unknown) => void,
): Promise<OrphanCleanupCounts> {
  const counts: OrphanCleanupCounts = { agents: 0, environments: 0, sessions: 0 };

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

  return counts;
}

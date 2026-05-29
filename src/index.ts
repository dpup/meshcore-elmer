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
import type { Clock } from "@dpup/meshcore-mcp";

import {
  ensureAgent,
  ensureEnvironment,
  ensureSession,
} from "./agent/bootstrap.js";
import { ManagedAgentSession } from "./agent/managed-session.js";
import { SYSTEM_PROMPT } from "./agent/prompt.js";
import { createTools } from "./agent/tools.js";
import {
  Bridge,
  buildContextFromEvent,
  formatUserMessageWindow,
} from "./bridge.js";
import { ConfigError, loadConfig } from "./config.js";
import {
  LoggingPermissiveConfirmer,
  defaultClassifier,
  defaultPreviewBuilder,
  withConfirmation,
} from "./confirm.js";
import { createCoalescer } from "./meshcore/coalescer.js";
import { EventLog } from "./meshcore/eventlog.js";
import { MeshcoreMcpClient } from "./meshcore/mcp-client.js";
import { createSupervisor } from "./supervisor.js";

/** Structured log line to **stderr** (stdout is owned by the MCP subprocess). */
function logInfo(message: string): void {
  process.stderr.write(`meshcore-elmer: ${message}\n`);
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

/** Structured error log line to stderr. */
function logError(message: string, err: unknown): void {
  const detail =
    err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`meshcore-elmer: ${message}: ${detail}\n`);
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

  const { tools, executor } = createTools({
    mcp,
    eventLog,
    recordOutcome: recorder.recordOutcome,
  });

  // M7: read the home node's advertised name once at startup — the
  // {@link defaultClassifier} uses it to identify home-node-targeted
  // `admin_command` calls (PRD §8.6 — "the home node is an implicit,
  // always-present entry"). A separate `surveyMesh()` keeps M5's bridge
  // home-pubkey discovery unchanged (defense-in-depth: both reads happen
  // off the same in-memory survey on a healthy boot; a partial failure
  // surfaces through the same `onError`). If the survey fails the bridge
  // refuses to start — the M7 gate is not optional.
  logInfo("reading home node identity for M7 gating");
  const homeNodeName = await mcp.surveyMesh().then((s) => s.home.name);

  // M7: compose the confirmation flow primitive around the M3 facade
  // executor (PRD §4.3; plan §7 "M7"). The wrap holds gated calls until
  // the {@link LoggingPermissiveConfirmer} (M7 default — see its docstring)
  // approves them and surfaces a dry-run preview synthesized from
  // ADMIN_COMMANDS without contacting the device (PRD §8.4). The wrap
  // composes *before* the coalescer so dispatch order at a tool call
  // becomes: refractory check → confirmation check → inner executor.
  // M8 will layer the channel-scoped authority gate on top by extending
  // the inner executor or wrapping the classifier; the M7 mechanism is
  // policy-shaped, not policy-baked.
  const guardedExecutor = withConfirmation(executor, {
    confirmer: new LoggingPermissiveConfirmer({
      logger: {
        info: (message) => process.stderr.write(`meshcore-elmer: ${message}\n`),
        error: (message, err) => logError(message, err),
      },
    }).confirm,
    classifier: defaultClassifier({ homeNodeName }),
    previewBuilder: defaultPreviewBuilder(),
    onError: (err) => {
      logError("confirmation flow error (fail-closed)", err);
    },
  });

  // Bootstrap the agent / environment / session idempotently. With all three
  // ids pre-set in env (ELMER_AGENT_ID / ELMER_ENVIRONMENT_ID / ELMER_SESSION_ID)
  // this is a triple-retrieve and the session reattaches to its prior
  // conversation history (PRD §10). On a fresh boot the helpers create the
  // resources and log the new ids to stderr for the operator to persist.
  logInfo("bootstrapping Managed Agents agent + environment + session");
  const anthropic = new Anthropic({ apiKey: config.anthropicApiKey });
  const agentId = await ensureAgent(anthropic, {
    model: config.model,
    agentId: config.agentId,
    tools,
    system: SYSTEM_PROMPT,
  });
  const environmentId = await ensureEnvironment(anthropic, {
    environmentId: config.environmentId,
  });
  const sessionId = await ensureSession(anthropic, {
    agentId,
    environmentId,
    sessionId: config.sessionId,
  });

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
    formatUserMessage: (events) => formatUserMessageWindow(events),
    clock,
    onError: (err) => {
      logError("coalescer turn error", err);
    },
    tunables: { priorityKeywords },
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
    onError: (err) => {
      // Failing turns / ingestion pulls must not tear the bridge down (PRD §3).
      logError("bridge error (turn or ingestion)", err);
    },
  });
  recorder.attach(bridge);

  logInfo(`starting bridge — sessionId=${sessionId} agentId=${agentId}`);
  await bridge.start();
  logInfo("bridge running");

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

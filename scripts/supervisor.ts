/**
 * meshcore-elmer supervisor — long-running wrapper around `bun src/index.ts`
 * that gives a remote / outside-the-container operator (or me, Claude in
 * the workspace mount) a way to observe and control the agent without
 * sharing a shell with the human operator.
 *
 * ### Surface
 *
 * - **Logs.** Child stderr is tee'd to BOTH the operator's own terminal AND
 *   `.logs/elmer.log` (append). On every restart the current log is
 *   rotated to `.logs/elmer.<startup-ts>.log` and a fresh `elmer.log`
 *   begins, so "current run" and "previous runs" are always
 *   distinguishable. Operator clears `.logs/*.log` whenever they want.
 *
 * - **Restart control.** A touchfile at `.elmer-control/restart` is
 *   polled at 1 Hz. Its content names the restart mode:
 *
 *     - `reattach` (default; empty content also counts as reattach) —
 *       SIGTERM the child, await exit, respawn with the existing
 *       `ELMER_*_ID` ids preserved. Conversation history + memory store
 *       survive.
 *     - `fresh` — SIGTERM, `rm .elmer-state.json`, unset the four
 *       `ELMER_*_ID` env vars, respawn. Mints new agent / environment /
 *       session ids; the memory store is also re-minted unless
 *       `ELMER_MEMORY_STORE_ID` is set on the operator's env.
 *
 *   After each handled touch the file is **deleted** so a stale touch
 *   doesn't loop the supervisor — the operator (or remote toolchain)
 *   writes a fresh touch to request the next restart.
 *
 * - **Heartbeat.** Every 5 s the supervisor writes a small JSON blob to
 *   `.elmer-control/state` so a remote observer can confirm "supervisor
 *   alive, child alive, last restart was at X" without parsing logs.
 *
 * ### What this is NOT
 *
 * - **Not an auto-restart on crash.** If the child exits non-zero, the
 *   supervisor logs the crash + flags it in `.elmer-control/state` and
 *   stays running, but does NOT respawn. A crash usually means a real
 *   bug; papering over it with auto-restart-with-backoff defers the
 *   investigation. To recover, the operator touches the restart file.
 *
 * - **Not a generic supervisor / PM2 replacement.** It owns one child
 *   process, one touchfile, one log stream. Keep it simple.
 *
 * ### Implementation notes
 *
 * - **Polling, not fs.watch.** `fs.watch` is well-known to drop events
 *   on shared mounts (NFS, Docker bind mounts on macOS, …). The 1 Hz
 *   `stat()` poll on the touchfile is cheap and works everywhere.
 * - **Bun.spawn.** The child is spawned via `Bun.spawn` so we get a
 *   `ReadableStream<Uint8Array>` for stderr without manually wiring up
 *   `child_process.spawn` plumbing.
 * - **Graceful Ctrl-C.** The supervisor's SIGINT/SIGTERM handler kills
 *   the child, awaits its exit, then exits 0. Nested signals stop being
 *   forwarded after the first.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Paths + tunables
// ---------------------------------------------------------------------------

/** Repo root — supervisor is invoked from there via `bun scripts/supervisor.ts`. */
const ROOT = process.cwd();

const LOGS_DIR = join(ROOT, ".logs");
const CONTROL_DIR = join(ROOT, ".elmer-control");
const CURRENT_LOG = join(LOGS_DIR, "elmer.log");
const RESTART_TOUCHFILE = join(CONTROL_DIR, "restart");
const STATE_FILE = join(CONTROL_DIR, "state");
const STATE_FILE_TMP = join(CONTROL_DIR, "state.tmp");
const ELMER_STATE_FILE = join(ROOT, ".elmer-state.json");

/** Touchfile poll cadence — 1 Hz is plenty for a human-driven control plane. */
const TOUCHFILE_POLL_MS = 1_000;

/** Heartbeat cadence — keeps `.elmer-control/state` fresh for remote observers. */
const HEARTBEAT_MS = 5_000;

/** How long we wait for the child to drain after SIGTERM before SIGKILL. */
const SHUTDOWN_GRACE_MS = 10_000;

/**
 * The IDs that get unset on a `fresh` restart. Mirrors the
 * `dev:fresh` script in package.json: agent + environment + session.
 * Notably **does NOT** include `ELMER_MEMORY_STORE_ID` — the memory
 * store survives a fresh re-mint by design (PRD §10: "the agent's
 * memory of the network persists across re-mints"). An operator
 * who actually wants to wipe memory clears the env var (or the
 * state file's memoryStoreId field) explicitly + restarts.
 */
const FRESH_ENV_UNSETS = [
  "ELMER_AGENT_ID",
  "ELMER_ENVIRONMENT_ID",
  "ELMER_SESSION_ID",
] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RestartMode = "reattach" | "fresh";

interface SupervisorState {
  /** Supervisor pid. */
  pid: number;
  /** ISO-8601 of when the supervisor itself booted. */
  supervisor_started_at: string;
  /** Current child pid, or null when no child is running. */
  child_pid: number | null;
  /** ISO-8601 of when the current child started, or null. */
  child_started_at: string | null;
  /** Last completed restart (the one that produced the CURRENT child). */
  last_restart_at: string | null;
  last_restart_mode: RestartMode | null;
  /** Total restarts since supervisor boot. */
  restart_count: number;
  /** When the child last exited cleanly OR crashed. */
  last_child_exit: {
    at: string;
    code: number | null;
    signal: string | null;
  } | null;
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function ensureDirs(): void {
  if (!existsSync(LOGS_DIR)) mkdirSync(LOGS_DIR, { recursive: true });
  if (!existsSync(CONTROL_DIR)) mkdirSync(CONTROL_DIR, { recursive: true });
}

/** ISO without colons or millis — filesystem-safe and short. */
function tsSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, "").replace(/Z$/, "Z");
}

/**
 * If `.logs/elmer.log` exists, rename it to `.logs/elmer.<ts>.log` so
 * the next run gets a fresh `elmer.log`. No-op when there's nothing to
 * rotate. The rotation timestamp is the **rotation time** (when the
 * previous run ended / new run starts), not the previous run's start
 * time — that's what an operator scrolling `ls .logs/` actually wants
 * to see ("when was this file finalized").
 */
function rotateCurrentLog(): void {
  if (!existsSync(CURRENT_LOG)) return;
  const archived = join(LOGS_DIR, `elmer.${tsSlug()}.log`);
  try {
    renameSync(CURRENT_LOG, archived);
  } catch (err) {
    // Best-effort — if rotation fails (rare; mostly EXDEV across mounts),
    // we just continue and append to the existing file.
    process.stderr.write(
      `supervisor: log rotation skipped (${(err as Error).message})\n`,
    );
  }
}

/** Atomic-ish state write — writes to .tmp then renames. */
function writeState(state: SupervisorState): void {
  try {
    writeFileSync(STATE_FILE_TMP, JSON.stringify(state, null, 2) + "\n");
    renameSync(STATE_FILE_TMP, STATE_FILE);
  } catch (err) {
    process.stderr.write(
      `supervisor: state write failed (${(err as Error).message})\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// Touchfile polling
// ---------------------------------------------------------------------------

/**
 * Read + consume the restart touchfile. Returns the requested mode, or
 * undefined when no touch is pending. Deleting the file after read is
 * what makes the contract "one-shot" — duplicate writes don't loop.
 *
 * Treats unknown content as `reattach` with a warning. We deliberately
 * don't reject; the operator who typo'd "frsh" presumably wanted some
 * restart, not silent no-op.
 */
async function readAndConsumeTouchfile(): Promise<RestartMode | undefined> {
  if (!existsSync(RESTART_TOUCHFILE)) return undefined;
  let content = "";
  try {
    content = await Bun.file(RESTART_TOUCHFILE).text();
  } catch {
    // The file existed at the existsSync but vanished by read — treat as
    // no-op, the operator can re-touch.
    return undefined;
  }
  try {
    unlinkSync(RESTART_TOUCHFILE);
  } catch {
    // Best-effort delete; if it fails the next poll will retry. Won't
    // loop because we still process this touch.
  }
  const verb = content.trim().toLowerCase();
  if (verb === "" || verb === "reattach") return "reattach";
  if (verb === "fresh") return "fresh";
  process.stderr.write(
    `supervisor: unknown restart verb "${verb}" — treating as reattach\n`,
  );
  return "reattach";
}

// ---------------------------------------------------------------------------
// Child lifecycle
// ---------------------------------------------------------------------------

interface ChildHandle {
  proc: ReturnType<typeof Bun.spawn>;
  /** ISO-8601 of when this child was spawned. */
  startedAt: string;
  /** Resolves on exit with the exit info. */
  exited: Promise<{ code: number | null; signal: string | null }>;
}

/**
 * Spawn the agent. `fresh: true` wipes the on-disk state file + unsets
 * the four `ELMER_*_ID` env vars so the bridge bootstrap mints new
 * resources. Stderr is tee'd: each chunk goes to BOTH the supervisor's
 * own stderr (so the operator sees the live stream in their terminal)
 * AND the log file (so an outside observer can tail it).
 */
function spawnChild(opts: { fresh: boolean }): ChildHandle {
  if (opts.fresh) {
    try {
      unlinkSync(ELMER_STATE_FILE);
    } catch {
      // Already absent — that's fine.
    }
  }
  const env: Record<string, string | undefined> = { ...process.env };
  if (opts.fresh) {
    for (const k of FRESH_ENV_UNSETS) env[k] = undefined;
  }
  const startedAt = new Date().toISOString();
  const proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: ROOT,
    env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "pipe",
  });
  const banner = `\n=== supervisor: spawn ${startedAt} mode=${opts.fresh ? "fresh" : "reattach"} pid=${proc.pid} ===\n`;
  appendLog(banner);
  process.stderr.write(banner);
  // Drain stderr → both sinks. No await; runs until the stream closes.
  // Use append mode (not a long-lived FileSink) so concurrent writers
  // — the drain loop here, the crash-banner writer, and the
  // restart-banner — never truncate each other.
  void (async (): Promise<void> => {
    if (proc.stderr === null || typeof proc.stderr === "number") return;
    const reader = proc.stderr.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          process.stderr.write(value);
          appendLog(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  })();
  const exited = (async (): Promise<{
    code: number | null;
    signal: string | null;
  }> => {
    const code = await proc.exited;
    // Bun.spawn doesn't surface the signal name separately — `exitCode`
    // is null when killed by signal, and the signal is available on
    // `.signalCode`. The latter is typed as string | null.
    const signal = (proc as unknown as { signalCode?: string | null })
      .signalCode ?? null;
    return { code: typeof code === "number" ? code : null, signal };
  })();
  return { proc, startedAt, exited };
}

/**
 * Append a chunk to the current log file. Uses `appendFileSync` so
 * concurrent callers (the stderr drain loop, banner writers, the crash-
 * watch task) never race on truncation — append is the atomic mode.
 * Errors are swallowed: a failed log write must not crash the
 * supervisor itself.
 */
function appendLog(chunk: Uint8Array | string): void {
  try {
    appendFileSync(CURRENT_LOG, chunk);
  } catch {
    // Best-effort. A broken log sink is bad; a dead supervisor is worse.
  }
}

/**
 * SIGTERM the child, wait up to `SHUTDOWN_GRACE_MS` for clean exit, then
 * SIGKILL if it's still alive. The bridge entrypoint installs SIGTERM
 * handlers that drain the bridge cleanly, so the grace window is the
 * meaningful one — SIGKILL is the runaway-process backstop.
 */
async function stopChild(child: ChildHandle): Promise<{
  code: number | null;
  signal: string | null;
}> {
  try {
    child.proc.kill("SIGTERM");
  } catch {
    // Already dead.
  }
  const timeout = new Promise<{ code: null; signal: "SIGKILL" }>((resolve) => {
    setTimeout(() => {
      try {
        child.proc.kill("SIGKILL");
      } catch {
        // Already dead.
      }
      resolve({ code: null, signal: "SIGKILL" });
    }, SHUTDOWN_GRACE_MS);
  });
  return Promise.race([child.exited, timeout]);
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  ensureDirs();
  // Rotate any existing log before we start writing the new run.
  rotateCurrentLog();

  // `ELMER_FRESH_ON_FIRST_BOOT=true` (used by the `watch:fresh` script)
  // signals "the very first spawn is fresh." Subsequent restarts default
  // back to reattach unless the operator writes "fresh" into the touchfile.
  const firstSpawnFresh =
    (process.env.ELMER_FRESH_ON_FIRST_BOOT ?? "").trim().toLowerCase() ===
    "true";

  const supervisorStartedAt = new Date().toISOString();
  let restartCount = 0;
  let lastRestartAt: string | null = null;
  let lastRestartMode: RestartMode | null = null;
  let lastChildExit: SupervisorState["last_child_exit"] = null;

  let child: ChildHandle = spawnChild({ fresh: firstSpawnFresh });
  if (firstSpawnFresh) {
    lastRestartMode = "fresh";
    lastRestartAt = child.startedAt;
  }
  // Flagged when we're killing the current child on purpose (a touchfile
  // restart, or a supervisor SIGINT/SIGTERM). The crash-watcher attached
  // to each child reads it before firing the "exited unexpectedly"
  // banner so a planned SIGTERM doesn't get flagged as a crash. Cleared
  // when a NEW child is spawned — so a planned exit is correctly
  // suppressed for the dying child, but the new child's crash detector
  // starts fresh.
  let plannedExitForCurrentChild = false;

  const buildState = (): SupervisorState => ({
    pid: process.pid,
    supervisor_started_at: supervisorStartedAt,
    child_pid: child.proc.pid ?? null,
    child_started_at: child.startedAt,
    last_restart_at: lastRestartAt,
    last_restart_mode: lastRestartMode,
    restart_count: restartCount,
    last_child_exit: lastChildExit,
  });

  writeState(buildState());

  // ---- Signal handling: forward SIGINT/SIGTERM, then exit. -------------
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    plannedExitForCurrentChild = true;
    const sigBanner = `\nsupervisor: ${signal} received; stopping child\n`;
    process.stderr.write(sigBanner);
    appendLog(sigBanner);
    await stopChild(child);
    writeState({
      ...buildState(),
      child_pid: null,
      child_started_at: null,
    });
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // ---- Heartbeat -------------------------------------------------------
  const heartbeat = setInterval(() => {
    writeState(buildState());
  }, HEARTBEAT_MS);
  heartbeat.unref();

  // ---- Background: watch the child for unexpected exit -----------------
  let childAlive = true;
  void (async (): Promise<void> => {
    const exitInfo = await child.exited;
    if (shuttingDown) return;
    childAlive = false;
    lastChildExit = {
      at: new Date().toISOString(),
      code: exitInfo.code,
      signal: exitInfo.signal,
    };
    // Planned-exit suppression: if we SIGTERM'd this child on purpose
    // (touchfile restart or supervisor signal), skip the "unexpectedly"
    // banner. The exit was the whole point. The flag is set right
    // before `stopChild()` and cleared when a NEW child is spawned, so
    // the read here sees `true` for the dying child and `false` for
    // any future child that crashes on its own.
    if (plannedExitForCurrentChild) {
      writeState({ ...buildState(), child_pid: null });
      return;
    }
    const banner =
      `\n=== supervisor: child exited unexpectedly ` +
      `code=${exitInfo.code} signal=${exitInfo.signal ?? "none"} ` +
      `(supervisor STAYS UP; touch .elmer-control/restart to respawn) ===\n`;
    process.stderr.write(banner);
    appendLog(banner);
    writeState({ ...buildState(), child_pid: null });
  })();

  // ---- Main poll loop --------------------------------------------------
  for (;;) {
    // Sleep one poll cycle.
    await new Promise((r) => setTimeout(r, TOUCHFILE_POLL_MS));
    if (shuttingDown) break;
    const mode = await readAndConsumeTouchfile();
    if (mode === undefined) continue;
    // A touch arrived — honor it whether the child is alive or not.
    const restartBanner = `\nsupervisor: restart requested (mode=${mode}); stopping child\n`;
    process.stderr.write(restartBanner);
    appendLog(restartBanner);
    if (childAlive) {
      // Mark the impending exit as planned so the crash-watcher attached
      // to this child skips its "exited unexpectedly" banner.
      plannedExitForCurrentChild = true;
      const exitInfo = await stopChild(child);
      lastChildExit = {
        at: new Date().toISOString(),
        code: exitInfo.code,
        signal: exitInfo.signal,
      };
    }
    rotateCurrentLog();
    child = spawnChild({ fresh: mode === "fresh" });
    // Clear the flag for the new child — if IT crashes on its own, the
    // crash-watcher should fire normally.
    plannedExitForCurrentChild = false;
    childAlive = true;
    restartCount += 1;
    lastRestartAt = child.startedAt;
    lastRestartMode = mode;
    writeState(buildState());
    // Re-attach the "watch for crash" listener for the new child.
    void (async (): Promise<void> => {
      const exitInfo = await child.exited;
      if (shuttingDown) return;
      childAlive = false;
      lastChildExit = {
        at: new Date().toISOString(),
        code: exitInfo.code,
        signal: exitInfo.signal,
      };
      const banner =
        `\n=== supervisor: child exited unexpectedly ` +
        `code=${exitInfo.code} signal=${exitInfo.signal ?? "none"} ` +
        `(supervisor STAYS UP; touch .elmer-control/restart to respawn) ===\n`;
      process.stderr.write(banner);
      appendLog(banner);
      writeState({ ...buildState(), child_pid: null });
    })();
  }
}

// ---------------------------------------------------------------------------
// Internal-use re-exports for tests (no public consumer outside this file).
// ---------------------------------------------------------------------------

export { readAndConsumeTouchfile, rotateCurrentLog, tsSlug };

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(
      `supervisor: fatal — ${(err as Error).message ?? String(err)}\n`,
    );
    process.exit(1);
  });
}

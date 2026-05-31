/**
 * Bridge state persistence — the dev-side analog of production env injection.
 *
 * The bridge's three load-bearing ids (agent / environment / session) come from
 * one of three sources, in **precedence order**:
 *
 *   1. an env var (`ELMER_AGENT_ID` etc.) — **authoritative**; matches the
 *      production deploy where SSM/Secrets Manager injects the values into
 *      the Fargate task. The state file is ignored when an env var is set.
 *   2. the state file (default `.elmer-state.json`, override via
 *      `ELMER_STATE_FILE`) — the dev convenience that this module owns. The
 *      bridge writes here whenever it mints a new id, so the next start
 *      reattaches without the operator copy-pasting from stderr.
 *   3. mint a fresh resource via the Anthropic SDK and persist it back to
 *      the state file.
 *
 * Production deploys never touch this file — env vars take precedence and the
 * file is absent in the container image. To force a fresh bootstrap locally,
 * `rm .elmer-state.json` is the only step.
 *
 * The file is plain JSON (operator-readable) and is written with mode `0o600`
 * because the session id is the credential that lets a reattach pick up the
 * agent's memory of the network (PRD §10). Writes are atomic (see
 * `writeState`), so a crash mid-write cannot leave a partial file. A
 * malformed file is **fatal** at startup — silently discarding a stale id
 * risks orphaning a paid-for cloud resource and minting a duplicate on top of
 * it; the operator should fix the JSON explicitly.
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

/**
 * The persisted bridge state. Every field is optional — first-run mints
 * happen in order (agent → environment → session) and each id is written as
 * soon as it's known, so a crash between two mints leaves a valid partial
 * file that the next start picks up.
 */
export interface BridgeState {
  /** The bootstrapped agent id (PRD §10 — created once, reused). */
  agentId?: string;
  /** The bootstrapped environment id (PRD §10 — created once, reused). */
  environmentId?: string;
  /** The long-lived session id (PRD §10 — reattach preserves the agent's memory). */
  sessionId?: string;
  /**
   * The Managed Agents memory store id (`memstore_…`). Attached as a
   * `read_write` resource at session creation; persists across bridge
   * restarts to keep "the agent's memory of the network" (PRD §10) on the
   * same store every run. Absent ⇒ first-run mint, or memory is disabled
   * (`ELMER_DISABLE_MEMORY=true`).
   */
  memoryStoreId?: string;
}

/** Default state-file path, relative to the bridge's working directory. */
export const DEFAULT_STATE_FILE = ".elmer-state.json";

/**
 * Read the persisted bridge state from `path`.
 *
 * - Missing file ⇒ `{}` (the common first-run case).
 * - Malformed JSON or an unexpected shape ⇒ throw. Silently discarding a
 *   stale id risks orphaning a paid-for cloud resource on the next mint;
 *   the operator should `rm` the file or fix it deliberately.
 */
export function readState(path: string): BridgeState {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isBridgeState(parsed)) {
    throw new Error(
      `state file ${path} has an unexpected shape — expected ` +
        `{ agentId?, environmentId?, sessionId?, memoryStoreId? } with ` +
        `string values; delete the file to reset.`,
    );
  }
  return parsed;
}

/**
 * Write `state` to `path` as pretty JSON with a trailing newline, owner-only
 * permissions (`0o600`). Idempotent across calls with the same content.
 *
 * The write is **atomic**: we write to `${path}.tmp` and then `renameSync`
 * onto `path`. On POSIX local filesystems `rename` is atomic and replaces an
 * existing destination, so a crash, OOM-kill, or concurrent boot can never
 * leave a partial JSON file that would make the next `readState` throw.
 *
 * Platform note: on Windows `renameSync` may fail when `path` already exists.
 * The bridge's deployment target is Linux containers (and dev macOS), so we
 * don't add a fallback.
 */
export function writeState(path: string, state: BridgeState): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch (err) {
    // Best-effort cleanup on a rename failure (e.g. cross-filesystem — but
    // the state file should always be on the same volume as its `.tmp`).
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Has every load-bearing id present? Used by callers as an idempotency guard. */
export function isComplete(state: BridgeState): boolean {
  return (
    state.agentId !== undefined &&
    state.environmentId !== undefined &&
    state.sessionId !== undefined
  );
}

/** Structural shape check (`BridgeState` is a small string-only struct). */
function isBridgeState(v: unknown): v is BridgeState {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  for (const key of [
    "agentId",
    "environmentId",
    "sessionId",
    "memoryStoreId",
  ] as const) {
    const val = obj[key];
    if (val !== undefined && typeof val !== "string") return false;
  }
  return true;
}

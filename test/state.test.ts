/**
 * Unit tests for the bridge state file (`src/state.ts`).
 *
 * The file is the dev-side analog of production env injection: it persists
 * the three load-bearing ids (agent / environment / session) so a restart
 * reattaches without the operator copy-pasting from stderr. The tests pin
 * the four properties the bootstrap composition relies on:
 *
 *   1. Missing file ⇒ empty state (the first-run path).
 *   2. Roundtrip ⇒ what we wrote is what we read back, byte for byte.
 *   3. Partial state survives a crash between two mints (per-id incremental).
 *   4. Malformed JSON / unexpected shape ⇒ throw (no silent stale-id reuse).
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_STATE_FILE, isComplete, readState, writeState } from "../src/state.js";
import type { BridgeState } from "../src/state.js";

describe("bridge state file", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "elmer-state-"));
    path = join(dir, "state.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns {} when the file is absent (first-run path)", () => {
    expect(readState(path)).toEqual({});
  });

  it("roundtrips a complete state", () => {
    const state: BridgeState = {
      agentId: "agent_abc",
      environmentId: "env_def",
      sessionId: "sesn_ghi",
    };
    writeState(path, state);
    expect(readState(path)).toEqual(state);
  });

  it("roundtrips a partial state (crash between mints)", () => {
    writeState(path, { agentId: "agent_abc" });
    expect(readState(path)).toEqual({ agentId: "agent_abc" });
    // Second mint completes — extend in place.
    writeState(path, { agentId: "agent_abc", environmentId: "env_def" });
    expect(readState(path)).toEqual({
      agentId: "agent_abc",
      environmentId: "env_def",
    });
  });

  it("writes pretty JSON with a trailing newline (operator-readable)", () => {
    writeState(path, { agentId: "agent_abc" });
    const raw = readFileSync(path, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw).toContain("\n  \"agentId\"");
  });

  it("writes the file owner-readable only (0o600)", () => {
    writeState(path, { agentId: "agent_abc" });
    // The umask may turn off bits but cannot turn on extra ones; we assert
    // there's no group / world readability rather than an exact mode match.
    const mode = statSync(path).mode & 0o077;
    expect(mode).toBe(0);
  });

  it("throws on malformed JSON (no silent stale-id reuse)", () => {
    writeFileSync(path, "not json", "utf8");
    expect(() => readState(path)).toThrow();
  });

  it("throws on an unexpected JSON shape (array / non-string field)", () => {
    writeFileSync(path, JSON.stringify([1, 2, 3]), "utf8");
    expect(() => readState(path)).toThrow(/unexpected shape/);

    writeFileSync(path, JSON.stringify({ agentId: 42 }), "utf8");
    expect(() => readState(path)).toThrow(/unexpected shape/);
  });

  it("`isComplete` ⇔ all three ids present", () => {
    expect(isComplete({})).toBe(false);
    expect(isComplete({ agentId: "a" })).toBe(false);
    expect(isComplete({ agentId: "a", environmentId: "e" })).toBe(false);
    expect(
      isComplete({ agentId: "a", environmentId: "e", sessionId: "s" }),
    ).toBe(true);
  });

  it("default path is `.elmer-state.json` (gitignored)", () => {
    expect(DEFAULT_STATE_FILE).toBe(".elmer-state.json");
  });
});

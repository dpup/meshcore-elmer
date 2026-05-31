/**
 * Tier classification for the §8 admin gate — the typed helper over the
 * imported `ADMIN_COMMANDS` registry (PRD §8.4 step 2, §8.5; plan §6 decision
 * #2 "Admin tiers = `meshcore-mcp`'s five `RiskTier`s").
 *
 * `ADMIN_COMMANDS` (re-exported by `@dpup/meshcore-mcp`) is the **single
 * source of truth** for which 16 commands exist and what `RiskTier` each one
 * carries. M8 deliberately does **not** invent a parallel taxonomy: the
 * classifier here just looks the command up. If the registry adds, removes,
 * or re-tiers a command, the bridge's policy decisions move with it.
 *
 * Pure — no I/O, no clock, no side effects. The lookup is a frozen-record
 * Map-equivalent in v0.1.x of `@dpup/meshcore-mcp`, so a per-call cost is a
 * single property read.
 */

import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";
import type { RiskTier } from "@dpup/meshcore-mcp";

/**
 * Return the {@link RiskTier} of `command` per the imported `ADMIN_COMMANDS`
 * registry, or `undefined` if the command name is not in the registry (an
 * **unknown command** — the §8.4 gate rejects it before any device call).
 *
 * Whitespace around `command` is **not** trimmed here — the M3 facade
 * already trims its inputs, so by the time the gate calls this the name is
 * canonical. Re-trimming would silently paper over an unexpected wire shape.
 */
export function tierOf(command: string): RiskTier | undefined {
  if (!Object.hasOwn(ADMIN_COMMANDS, command)) return undefined;
  const def = ADMIN_COMMANDS[command];
  return def?.tier;
}

/**
 * `true` iff `command` is a registered admin command. A negative answer at
 * this seam is the §8.4-gate's "unknown command" — rejected with a tier of
 * `"unknown"` in the audit record (PRD §8.7).
 *
 * Uses `Object.hasOwn` rather than `ADMIN_COMMANDS[command] !== undefined`
 * so inherited `Object.prototype` keys (`toString`, `constructor`,
 * `__proto__`, `hasOwnProperty`, `valueOf`, …) are correctly rejected as
 * unknown commands instead of resolving to prototype methods.
 */
export function isKnownCommand(command: string): boolean {
  return Object.hasOwn(ADMIN_COMMANDS, command);
}

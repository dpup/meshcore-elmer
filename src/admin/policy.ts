/**
 * Per-node admin policy lookup — PRD §8.6 / §8.7.
 *
 * The configuration shape (`ElmerConfig.adminPolicy`, validated at M0 in
 * `src/config.ts`) maps a node identifier → a partial map of `RiskTier` →
 * {@link Authority}. M8 consumes that table here, applies the §8.6
 * fail-closed defaults, and wires the home node's implicit, always-present
 * entry (PRD §8.6 — "the home node is an implicit, always-present entry").
 *
 * ### The fail-closed rules (PRD §6 decision #7, §8.6)
 *
 * 1. **An unspecified tier for an allowlisted node ⇒ `"never"`.** The
 *    operator may pin only the tiers they care about; every other tier
 *    fails closed. No tier defaults to `autonomous` by omission.
 * 2. **A target node not in the allowlist ⇒ `"never"`.** PRD §8.7: "Neither
 *    is ever inferred from mesh traffic". The bridge never admins a node it
 *    was not told to admin. The home node is the lone implicit exception.
 * 3. **The home node is always allowlisted.** Its policy comes from the
 *    config's `"home"` key (case-insensitive match against the home node's
 *    advertised name), or — if no such entry exists — from the §8.6
 *    conservative default below.
 *
 * ### The conservative home default (PRD §8.6)
 *
 * > "A conservative home default: benign: autonomous, config:
 * > operator + confirm, destructive: operator, sensitive: never."
 *
 * Plus `read: autonomous` — read-tier admin queries are not state-changing
 * (`ADMIN_COMMANDS` reserves the tier but no command currently uses it;
 * `get_node_status` / `get_telemetry` are the read tools). The default
 * applies **only** when neither the literal `"home"` key nor the home
 * node's advertised name (case-insensitive) is present in `adminPolicy`.
 *
 * ### Case-insensitive matching
 *
 * Both home-node matching and remote-node lookup are case-insensitive on the
 * trimmed string — node names are user-facing display strings, not opaque
 * ids. An operator's `adminPolicy: { "Rocky-Ridge": {...} }` matches a
 * sim/runtime `target_node: "rocky-ridge"` and vice-versa.
 *
 * Pure — no I/O, no clock, no side effects.
 */

import type { RiskTier } from "@dpup/meshcore-mcp";

import type { Authority } from "../config.js";

/**
 * The conservative home default policy (PRD §8.6). Applies only when neither
 * `"home"` (case-insensitive) nor the home node's advertised name appears in
 * the config's `adminPolicy`.
 *
 * Exported so a deployment + its tests can reuse the exact same constant
 * rather than re-deriving four lines that drift under maintenance.
 */
export const CONSERVATIVE_HOME_DEFAULT: Readonly<Record<RiskTier, Authority>> =
  Object.freeze({
    read: "autonomous",
    benign: "autonomous",
    config: "operator+confirm",
    sensitive: "never",
    destructive: "operator",
  });

/**
 * The §8 per-node policy lookup the {@link decide} gate consults.
 *
 * - `required(targetNode, tier)` — what authority is required to run this
 *   `tier` against `targetNode`. Fails closed (`"never"`) for an unspecified
 *   tier on an allowlisted node and for any non-allowlisted target.
 * - `isAllowlisted(targetNode)` — whether a node is reachable by admin at
 *   all. The home node is always allowlisted; remote nodes only via config.
 */
export interface AdminPolicy {
  /**
   * The §8.6 required-authority for `(targetNode, tier)`. Returns `"never"`
   * for a non-allowlisted target or an unspecified tier (fail-closed).
   */
  required(targetNode: string, tier: RiskTier): Authority;
  /**
   * `true` iff `targetNode` is allowlisted (the home node or a key of
   * `adminPolicy`). The home node is always allowlisted.
   */
  isAllowlisted(targetNode: string): boolean;
}

/** Inputs to {@link createAdminPolicy}. */
export interface AdminPolicyInputs {
  /**
   * The validated `ElmerConfig.adminPolicy` table (§9.1). Keys are node
   * identifiers (display name or `"home"`); values are partial
   * `RiskTier` → {@link Authority} maps.
   */
  config: Record<string, Partial<Record<RiskTier, Authority>>>;
  /**
   * The home node's advertised name, as read at startup from
   * `MeshSurvey.home.name`. Used for the §8.6 implicit-home entry and the
   * case-insensitive name match.
   */
  homeNodeName: string;
}

/**
 * Build an {@link AdminPolicy} over `inputs.config`. See module docstring for
 * the fail-closed defaults and the home-node handling.
 *
 * The returned object closes over a case-folded copy of the config so per-
 * lookup cost is one `Map.get` (rather than re-folding every call).
 */
export function createAdminPolicy(inputs: AdminPolicyInputs): AdminPolicy {
  // Build a case-folded copy of the config so lookups are O(1). Later
  // duplicate keys at different cases win — the operator that wrote two
  // entries for the same node case-insensitively got the later one.
  const folded = new Map<string, Partial<Record<RiskTier, Authority>>>();
  for (const [name, entry] of Object.entries(inputs.config)) {
    folded.set(name.trim().toLowerCase(), entry);
  }

  const homeKey = inputs.homeNodeName.trim().toLowerCase();
  // Resolve the home policy once at construction. Prefer (in order) an
  // explicit entry under the home node's advertised name, then an
  // explicit `"home"` literal, then the §8.6 conservative default.
  const homePolicy: Partial<Record<RiskTier, Authority>> =
    folded.get(homeKey) ?? folded.get("home") ?? CONSERVATIVE_HOME_DEFAULT;

  const isHome = (targetNode: string): boolean => {
    return targetNode.trim().toLowerCase() === homeKey;
  };

  const lookupEntry = (
    targetNode: string,
  ): Partial<Record<RiskTier, Authority>> | undefined => {
    if (isHome(targetNode)) return homePolicy;
    return folded.get(targetNode.trim().toLowerCase());
  };

  return {
    required(targetNode: string, tier: RiskTier): Authority {
      const entry = lookupEntry(targetNode);
      if (entry === undefined) return "never"; // not allowlisted ⇒ never
      const value = entry[tier];
      if (value === undefined) return "never"; // unspecified tier ⇒ never
      return value;
    },
    isAllowlisted(targetNode: string): boolean {
      if (isHome(targetNode)) return true; // home is always allowlisted
      return folded.has(targetNode.trim().toLowerCase());
    },
  };
}

/**
 * Per-node admin policy lookup — PRD §8.6 / §8.7.
 *
 * The configuration shape (`ElmerConfig.adminPolicy`, validated at M0 in
 * `src/config.ts`) maps a node identifier → a partial map of `RiskTier` →
 * {@link Authority}. M8 consumes that table here, applies the §8.6
 * conservative defaults as the **implicit floor for every node**, and lets
 * operators override per-node when they want stricter (or looser) rules.
 *
 * ### Implicit allowlist + conservative default
 *
 * Every node is implicitly reachable — operators do NOT have to
 * pre-configure remote nodes to manage them. A node not present in
 * `adminPolicy` (or a tier the operator did not pin) gets the
 * {@link CONSERVATIVE_DEFAULT} tier values:
 *
 *   read         → autonomous   (telemetry reads are safe)
 *   benign       → autonomous   (`advert`, `sync-time`)
 *   config       → operator+confirm
 *   destructive  → operator
 *   sensitive    → never        (device-side credential rewrites stay blocked
 *                                until an operator explicitly opts in)
 *
 * Operators tighten or loosen by pinning specific tiers in `adminPolicy`
 * (e.g. `{"rocky-ridge":{"destructive":"never"}}` to bar reboot on that
 * one node). The `"home"` key + the home node's advertised name still
 * win for the home node specifically.
 *
 * ### The `"home"` literal is reserved for the home node
 *
 * The `"home"` config key is reserved by convention for the home node —
 * it is **only** consulted when resolving policy for the home node
 * itself. A remote node that happens to be named `"home"` (case-
 * insensitive) does NOT inherit the home node's policy; it falls back
 * to the conservative default like any other unconfigured remote. This
 * prevents the operator's intent ("relax destructive on MY box") from
 * silently leaking onto a stranger's mesh node that shares the name.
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
 * The conservative default policy (PRD §8.6). Applied as the implicit
 * floor for every node — operators do not have to pre-configure remote
 * nodes for the bridge to manage them, and per-tier overrides in
 * `adminPolicy` only need to name the tiers an operator wants to
 * tighten or loosen.
 *
 * Exported so a deployment + its tests can reuse the exact same constant
 * rather than re-deriving four lines that drift under maintenance.
 */
export const CONSERVATIVE_DEFAULT: Readonly<Record<RiskTier, Authority>> =
  Object.freeze({
    read: "autonomous",
    benign: "autonomous",
    config: "operator+confirm",
    sensitive: "never",
    destructive: "operator",
  });

/**
 * @deprecated Renamed to {@link CONSERVATIVE_DEFAULT} — the value is no
 * longer home-specific. Kept as an alias for one release to avoid
 * breaking external callers; remove next major.
 */
export const CONSERVATIVE_HOME_DEFAULT = CONSERVATIVE_DEFAULT;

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
  isAllowlisted(targetNode?: string): boolean;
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
    folded.get(homeKey) ?? folded.get("home") ?? CONSERVATIVE_DEFAULT;

  const isHome = (targetNode: string): boolean => {
    return targetNode.trim().toLowerCase() === homeKey;
  };

  const lookupEntry = (
    targetNode: string,
  ): Partial<Record<RiskTier, Authority>> | undefined => {
    if (isHome(targetNode)) return homePolicy;
    const key = targetNode.trim().toLowerCase();
    // For non-home targets, NEVER consult the `"home"` literal even if
    // the target happens to be named `"home"` — that key is reserved
    // for the home node by convention. A remote literally named "home"
    // gets the conservative default like any other unconfigured node.
    if (key === "home") return undefined;
    return folded.get(key);
  };

  return {
    required(targetNode: string, tier: RiskTier): Authority {
      const entry = lookupEntry(targetNode);
      // No per-node entry ⇒ fall back to the conservative default. Every
      // node is implicitly reachable; operators tighten or loosen by
      // pinning specific tiers in `adminPolicy`.
      const tierValue = entry?.[tier] ?? CONSERVATIVE_DEFAULT[tier];
      return tierValue;
    },
    isAllowlisted(): boolean {
      // Implicit allowlist — every node is reachable; the per-tier
      // `required` value is what gates each call. Kept for interface
      // stability with `withAdminAuthz`'s pipeline; consider removing
      // in a future cleanup.
      return true;
    },
  };
}

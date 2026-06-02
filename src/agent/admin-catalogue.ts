/**
 * Build the two human-readable admin catalogues surfaced to the agent —
 * one for each of the scope-split multiplexers (PRD §7 surface split):
 *
 *   • {@link buildHomeAdminCatalogue} — the home_admin action catalogue,
 *     derived from {@link HOME_ADMIN_ACTIONS}. 16 entries (7 admin verbs +
 *     9 facade verbs), one `  • action [tier] — params` line each.
 *   • {@link buildRemoteAdminCatalogue} — the remote_admin command
 *     catalogue, derived from `meshcore-mcp`'s `ADMIN_COMMANDS` registry.
 *     ~48 entries, one `  • name [tier, scope] — params` line each.
 *     Includes the seven home+remote commands that home_admin also
 *     surfaces — the same wire-level commands can target a remote, that
 *     is the point of remote_admin.
 *
 * Mirrors `@dpup/meshcore-mcp`'s own `tools/admin.ts::commandCatalogue()`
 * format verbatim for the remote catalogue — one line per command:
 *
 *     `  • <name> [<tier>, <scope>] — <params>`
 *
 * Why duplicate the remote-side helper instead of re-exporting upstream's?
 * Upstream's `commandCatalogue` lives behind the deep import path
 * `@dpup/meshcore-mcp/dist/tools/admin.js`, which the package's `exports`
 * map does not expose — only the public `.` entry is re-exported, and
 * `ADMIN_COMMANDS` is in that public surface but `commandCatalogue` is
 * not. We re-derive from the same source the upstream helper uses, so
 * the output stays in lock-step.
 *
 * The catalogues feed two seams each:
 *
 * 1. Baked into the system prompt body at boot, under the
 *    §"Administrative actions" subsections — so the agent sees the full
 *    home + remote action lists on every turn without an extra discovery
 *    tool call. Cache-stable across turns; the prompt prefix only changes
 *    when one of the underlying registries changes, which is the right
 *    invalidation signal (the agent's tool drift warning catches it).
 * 2. Appended to `withAdminAuthz`'s "unknown admin command" rejection for
 *    `remote_admin` so a guess at a wrong name returns the valid set in
 *    the error. Defense in depth: if the prompt-time catalogue ever drifts
 *    or the agent forgets, the failure surface still teaches. `home_admin`
 *    rejects unknown actions inline using `Object.keys(HOME_ADMIN_ACTIONS)`
 *    — no separate catalogue thread needed because the action set is
 *    small and lives in this process's own source.
 */

import { z } from "zod";

import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import { HOME_ADMIN_ACTIONS } from "./tools.js";

/**
 * Best-effort `key: hint` summary of a Zod object schema, using only
 * Zod's public surface (the `ZodObject.shape` getter and each field's
 * public `.description` getter). Non-object schemas yield `""`. Mirrors
 * upstream's `paramSummary` exactly so the catalogue strings match.
 *
 * Best-effort and human-facing only — this never validates anything.
 * A missing `.describe()` on a field falls back to a generic `"value"`
 * label rather than reflecting on Zod's internal type names (whose
 * representations can rename silently across Zod versions).
 */
function paramSummary(schema: z.ZodType<unknown>): string {
  if (!(schema instanceof z.ZodObject)) return "";
  const shape = schema.shape as Record<string, z.ZodType<unknown>>;
  const keys = Object.keys(shape);
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}: ${describeField(shape[k])}`).join(", ");
}

/**
 * The human hint for one Zod field — its public `.description` (set via
 * `.describe(...)` on the schema), with a generic fallback for fields
 * the upstream registry hasn't annotated.
 */
function describeField(field: z.ZodType<unknown> | undefined): string {
  const description = (field as { description?: string } | undefined)?.description;
  return description !== undefined && description !== "" ? description : "value";
}

/**
 * Hardcoded per-action param summaries for `home_admin`. Most home admin
 * actions either share their param shape with the upstream
 * {@link ADMIN_COMMANDS} entry of the same name (the 7 `kind: "admin"`
 * verbs — we lift those summaries dynamically below) or belong to the 9
 * `kind: "facade"` verbs whose shapes are owned by the per-action parsers
 * in `src/agent/tools.ts` rather than a public Zod schema. Encoding the
 * facade-action shapes here keeps the catalogue stable without spelunking
 * the parser closures.
 *
 * The agent reads this string at prompt time; it is purely human-facing.
 * `null` means "no params" (rendered as the literal string `"no params"`).
 */
const HOME_ADMIN_PARAM_SUMMARIES: Readonly<Record<string, string | null>> = {
  // 7 admin-kind verbs — fallback to ADMIN_COMMANDS lookup at build time
  // if not overridden here, but we name the canonical shape explicitly so
  // the catalogue is self-documenting and survives a hypothetical upstream
  // rename.
  reboot: null,
  advert: "mode: flood|zerohop",
  "sync-time": null,
  "set-radio": "freqMhz, bwKhz, sf, cr",
  "set-tx-power": "dbm",
  "set-name": "name",
  "set-location": "lat, lon",
  // 9 facade-kind verbs — bridge-owned shapes (parsers in tools.ts).
  "join-channel": "name, secret, index?",
  "join-hashtag-channel": "name, index?",
  "import-contact": "advertHex",
  "export-contact": "target?",
  "remove-contact": "target",
  "share-contact": "target",
  "reset-path": "target",
  "set-auto-add-contacts": "autoAdd",
  "set-contact-path": "target, pathHex",
};

/**
 * Build the `home_admin` action catalogue. One line per entry in
 * {@link HOME_ADMIN_ACTIONS}, in declaration order:
 *
 *     `  • <action> [<tier>] — <params-summary>`
 *
 * Note the `scope` column is omitted — `home_admin` only ever targets
 * the home node, so a scope column would be a constant `home+remote`
 * for every line and burn prompt tokens. The agent reads scope from the
 * tool name itself.
 *
 * Pure, no I/O, safe to call any time.
 */
export function buildHomeAdminCatalogue(): string {
  return Object.entries(HOME_ADMIN_ACTIONS)
    .map(([action, def]) => {
      const summary = renderHomeAdminParams(action);
      return `  • ${action} [${def.tier}] — ${summary}`;
    })
    .join("\n");
}

/**
 * Resolve the param summary for one home_admin action. Prefers the
 * hardcoded {@link HOME_ADMIN_PARAM_SUMMARIES} entry; for `kind: "admin"`
 * actions that don't have a hardcoded entry, falls back to looking up
 * the same name in {@link ADMIN_COMMANDS} and running
 * {@link paramSummary} over the upstream Zod schema. Returns the literal
 * `"no params"` when both sources agree the action takes none.
 */
function renderHomeAdminParams(action: string): string {
  const hardcoded = HOME_ADMIN_PARAM_SUMMARIES[action];
  if (hardcoded === null) return "no params";
  if (typeof hardcoded === "string" && hardcoded !== "") return hardcoded;
  // Fall back to the upstream Zod schema for any admin-kind verb we didn't
  // explicitly hardcode. Defensive — every current action has an entry
  // above, but a new action added to HOME_ADMIN_ACTIONS without updating
  // this file still produces a meaningful catalogue line.
  const upstream = ADMIN_COMMANDS[action];
  if (upstream === undefined) return "no params";
  const summary = paramSummary(upstream.params);
  return summary === "" ? "no params" : summary;
}

/**
 * Build the `remote_admin` command catalogue string from the imported
 * `ADMIN_COMMANDS` registry. One `  • name [tier, scope] — params` line
 * per command, in registry iteration order. Empty when the registry is
 * empty (defensive — a real meshcore-mcp install always carries ≥ 1
 * command, but the type allows `Record<string, ...>` to be empty).
 *
 * Includes the 7 home+remote commands (`reboot`, `set-radio`, ...) too:
 * those commands can also target a remote node, and that is exactly the
 * point of `remote_admin`. The filtering happens at the gate, not in
 * the catalogue.
 *
 * Cached at boot in `src/index.ts` and reused for both seams the
 * catalogue feeds; pure, no I/O, safe to call any time.
 */
export function buildRemoteAdminCatalogue(): string {
  return Object.values(ADMIN_COMMANDS)
    .map((def) => {
      const shape = paramSummary(def.params);
      const params = shape === "" ? "no params" : shape;
      return `  • ${def.name} [${def.tier}, ${def.scope}] — ${params}`;
    })
    .join("\n");
}

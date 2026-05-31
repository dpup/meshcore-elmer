/**
 * Build a human-readable catalogue of every `admin` command surface from
 * the imported `ADMIN_COMMANDS` registry.
 *
 * Mirrors `@dpup/meshcore-mcp`'s own `tools/admin.ts::commandCatalogue()`
 * format verbatim — one line per command:
 *
 *     `  • <name> [<tier>, <scope>] — <params>`
 *
 * Why duplicate it instead of re-exporting upstream's? Upstream's
 * `commandCatalogue` lives behind the deep import path
 * `@dpup/meshcore-mcp/dist/tools/admin.js`, which the package's
 * `exports` map does not expose — only the public `.` entry is
 * re-exported, and `ADMIN_COMMANDS` is in that public surface but
 * `commandCatalogue` is not. We re-derive from the same source the
 * upstream helper uses, so the output stays in lock-step.
 *
 * The catalogue feeds two seams:
 *
 * 1. Baked into the agent-facing `admin_command` tool description at
 *    boot — so the agent sees the full command list on every turn
 *    without an extra discovery tool call. Cache-stable across turns;
 *    the prompt prefix only changes when meshcore-mcp's catalogue
 *    changes, which is the right invalidation signal (the agent's tool
 *    drift warning catches it).
 * 2. Appended to `withAdminAuthz`'s "unknown admin command" rejection
 *    so a guess at a wrong name returns the valid set in the error.
 *    Defense in depth: if the prompt-time catalogue ever drifts or the
 *    agent forgets, the failure surface still teaches.
 */

import { z } from "zod";

import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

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
 * Build the admin catalogue string from the imported
 * `ADMIN_COMMANDS` registry. One `  • name [tier, scope] — params`
 * line per command, in registry iteration order. Empty when the
 * registry is empty (defensive — a real meshcore-mcp install always
 * carries ≥ 1 command, but the type allows `Record<string, ...>` to
 * be empty).
 *
 * Cached at boot in `src/index.ts` and reused for both seams the
 * catalogue feeds; pure, no I/O, safe to call any time.
 */
export function buildAdminCatalogue(): string {
  return Object.values(ADMIN_COMMANDS)
    .map((def) => {
      const shape = paramSummary(def.params);
      const params = shape === "" ? "no params" : shape;
      return `  • ${def.name} [${def.tier}, ${def.scope}] — ${params}`;
    })
    .join("\n");
}

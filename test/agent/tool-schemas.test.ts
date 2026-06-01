/**
 * Regression — every M3 `CustomToolDef.input_schema` must be the strict subset
 * the Anthropic Managed Agents API accepts.
 *
 * ### Why this exists
 *
 * The live M2 smoke test originally failed with:
 *
 * ```
 * 400 tools.0.input_schema.additionalProperties: Extra inputs are not permitted
 * ```
 *
 * The API's `BetaTool.InputSchema` is **`{ type: "object"; properties?; required?
 * }`** plus an index signature — but the index signature is the SDK *type*'s
 * forgiveness, not the server's. The server rejects `additionalProperties`
 * (and almost certainly other JSON-Schema keys it doesn't model) at request
 * time. Stripping `additionalProperties` from every facade tool fixed the
 * smoke; this test pins that fix so a well-meaning future hand can't put it
 * back and silently break the cloud path that the offline suite never sees.
 *
 * ### The contract this asserts
 *
 * - Every facade tool has `input_schema.type === "object"`.
 * - The **top-level** input_schema carries only `type`, `properties`,
 *   `required` (no `additionalProperties`, no `$schema`, no `description`).
 * - **No `additionalProperties` anywhere** in the schema tree (including
 *   nested per-field schemas) — the API rejected it at the top level, so we
 *   exclude it everywhere out of caution.
 * - Per-field schemas (the values of `properties`) are allowed any standard
 *   JSON-Schema keys (`type`, `enum`, `description`, etc.) — the API tolerates
 *   those; we don't restrict them.
 */

import { describe, expect, it } from "vitest";

import type { EventLog } from "../../src/meshcore/eventlog.js";
import type { MeshcoreMcpClient } from "../../src/meshcore/mcp-client.js";
import { createTools } from "../../src/agent/tools.js";
import type { CustomToolDef } from "../../src/agent/session.js";

/**
 * Build the twelve facade tools the bridge actually ships. The factory needs an
 * `mcp`/`eventLog`/`recordOutcome` but **only the tool definitions** matter
 * here, not the executor — so a few cast-to-unknown stubs are fine; we never
 * call any of them.
 */
function facadeTools(): CustomToolDef[] {
  const mcp = {} as unknown as MeshcoreMcpClient;
  const eventLog = {} as unknown as EventLog;
  const recordOutcome = (): void => {};
  return createTools({ mcp, eventLog, recordOutcome }).tools;
}

/** Top-level keys the Anthropic API accepts on a custom-tool `input_schema`. */
const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
]);

/** Walk every node of a schema and call `visit(key, value, path)` for each pair. */
function walk(
  schema: unknown,
  visit: (key: string, value: unknown, path: readonly string[]) => void,
  path: readonly string[] = [],
): void {
  if (schema === null || typeof schema !== "object") return;
  if (Array.isArray(schema)) {
    schema.forEach((item, i) => walk(item, visit, [...path, String(i)]));
    return;
  }
  for (const [k, v] of Object.entries(schema)) {
    visit(k, v, path);
    walk(v, visit, [...path, k]);
  }
}

/**
 * The Anthropic API caps custom-tool `description` at 1024 chars. An
 * over-cap def surfaces as a 400 at agent-creation time (with the offending
 * index in the error message), which means the bridge fails to boot on a
 * fresh mint. This regression pins each description ≤ 1024 chars so an
 * over-eager edit can't get past local lint.
 */
const TOOL_DESCRIPTION_MAX_CHARS = 1024;

describe("M3 facade tool schemas — API compatibility (regression)", () => {
  const tools = facadeTools();

  it.each(facadeTools().map((t) => [t.name, t] as const))(
    "%s: description is ≤ 1024 chars (API cap)",
    (_name, tool) => {
      expect(
        tool.description.length,
        `tool "${tool.name}" description is ${tool.description.length} ` +
          `chars; the API rejects >${TOOL_DESCRIPTION_MAX_CHARS}. ` +
          `Tighten it.`,
      ).toBeLessThanOrEqual(TOOL_DESCRIPTION_MAX_CHARS);
    },
  );

  it("ships exactly the seventeen facade tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "admin_command",
        "export_contact",
        "forget_node_password",
        "get_channels",
        "get_contacts",
        "get_node_status",
        "get_recent_activity",
        "get_telemetry",
        "import_contact",
        "join_channel",
        "join_hashtag_channel",
        "remove_contact",
        "report_outcome",
        "reset_path",
        "send_mesh_message",
        "set_node_password",
        "share_contact",
      ].sort(),
    );
  });

  it.each(facadeTools().map((t) => [t.name, t] as const))(
    "%s: top-level input_schema carries only API-allowed keys",
    (_name, tool) => {
      expect(tool.input_schema.type).toBe("object");
      for (const key of Object.keys(tool.input_schema)) {
        expect(
          ALLOWED_TOP_LEVEL_KEYS.has(key),
          `\`input_schema.${key}\` is not one of the API-permitted top-level keys ` +
            `(${[...ALLOWED_TOP_LEVEL_KEYS].join(", ")})`,
        ).toBe(true);
      }
    },
  );

  it.each(facadeTools().map((t) => [t.name, t] as const))(
    "%s: no `additionalProperties` anywhere in the schema tree",
    (_name, tool) => {
      const offenders: string[] = [];
      walk(tool.input_schema, (key, _value, path) => {
        if (key === "additionalProperties") {
          offenders.push([...path, key].join("."));
        }
      });
      expect(
        offenders,
        `tool "${tool.name}" has \`additionalProperties\` at: ${offenders.join(", ")} — ` +
          "the Anthropic API rejects this key (see test header).",
      ).toEqual([]);
    },
  );
});

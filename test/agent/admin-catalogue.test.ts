/**
 * Tests for the admin-command catalogue helper + its two consumers:
 *
 * 1. {@link buildAdminCatalogue} format — one `  • name [tier, scope]
 *    — params` line per command in the imported `ADMIN_COMMANDS`
 *    registry. Mirrors `@dpup/meshcore-mcp`'s upstream
 *    `commandCatalogue()`; tested against representative commands so a
 *    silent drift in either the registry or the format trips the
 *    suite.
 * 2. {@link createTools} bakes the catalogue into the `admin_command`
 *    tool's description so the agent sees the full surface on every
 *    turn. Absent ⇒ legacy description (the static example seed).
 * 3. {@link withAdminAuthz}'s unknown-command rejection appends the
 *    catalogue to the agent-facing error so a guess at a wrong name
 *    teaches the valid set in the failure response.
 *
 * The same string flows through both seams (1)+(3), so the regression
 * surface is unified — a registry drift breaks both consumer tests
 * via this file, not just the silent prompt-cache prefix.
 */

import { describe, expect, it } from "vitest";

import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import { buildAdminCatalogue } from "../../src/agent/admin-catalogue.js";
import { createTools } from "../../src/agent/tools.js";
import { withAdminAuthz } from "../../src/admin/index.js";
import { createAdminPolicy } from "../../src/admin/policy.js";
import { createAudit } from "../../src/admin/audit.js";
import { defaultPreviewBuilder } from "../../src/confirm.js";
import { EventLog } from "../../src/meshcore/eventlog.js";
import { SimClock } from "@dpup/meshcore-sim";
import type {
  ToolExecutor,
  ToolResult,
  TurnContext,
} from "../../src/agent/session.js";
import type { Confirmer } from "../../src/confirm.js";
import type { MeshcoreMcpClient } from "../../src/meshcore/mcp-client.js";

// ---------------------------------------------------------------------------
// (1) Catalogue shape
// ---------------------------------------------------------------------------

describe("buildAdminCatalogue", () => {
  it("emits one `  • name [tier, scope] — params` line per registry entry", () => {
    const catalogue = buildAdminCatalogue();
    const lines = catalogue.split("\n");
    expect(lines.length).toBe(Object.keys(ADMIN_COMMANDS).length);
    for (const line of lines) {
      expect(line).toMatch(/^ {2}• [a-z][a-z0-9-]* \[[a-z]+, [a-z+-]+\] — /);
    }
  });

  it("includes the tonight-incident command (set-path-hash-mode) with config tier", () => {
    // Regression hook for the production session: the bot guessed at
    // command names because it had no catalogue. set-path-hash-mode is
    // the actual command for "two-byte routing prefixes" (mode 1); if
    // it ever drops out of the registry, this should fail loudly.
    const catalogue = buildAdminCatalogue();
    expect(catalogue).toContain("• set-path-hash-mode [config,");
    expect(catalogue).toContain("mode:");
  });

  it("includes well-known core commands at their tiers", () => {
    const catalogue = buildAdminCatalogue();
    expect(catalogue).toContain("• reboot [destructive,");
    expect(catalogue).toContain("• set-radio [config,");
    expect(catalogue).toContain("• set-admin-password [sensitive,");
  });

  it("names every key for commands whose params are a Zod object", () => {
    // set-radio is documented with freqMhz / bwKhz / sf / cr; the
    // catalogue's paramSummary should surface each key.
    const catalogue = buildAdminCatalogue();
    const radio = catalogue.split("\n").find((l) => l.includes("set-radio"));
    expect(radio).toBeDefined();
    expect(radio).toContain("freqMhz");
    expect(radio).toContain("bwKhz");
    expect(radio).toContain("sf");
    expect(radio).toContain("cr");
  });
});

// ---------------------------------------------------------------------------
// (2) createTools bakes catalogue into admin_command description
// ---------------------------------------------------------------------------

/** Stub MCP client — none of the tests in this file dispatch device calls. */
const STUB_MCP = {} as unknown as MeshcoreMcpClient;

describe("createTools — admin_command description", () => {
  it("omits the catalogue when adminCatalogue is undefined (legacy seed only)", () => {
    const { tools } = createTools({
      mcp: STUB_MCP,
      eventLog: new EventLog(new SimClock()),
      recordOutcome: () => {},
    });
    const admin = tools.find((t) => t.name === "admin_command");
    expect(admin?.description).toBeDefined();
    expect(admin?.description).not.toContain("Available commands");
    expect(admin?.description).not.toContain("• reboot");
  });

  it("appends the catalogue under an `Available commands` header when supplied", () => {
    const catalogue = buildAdminCatalogue();
    const { tools } = createTools({
      mcp: STUB_MCP,
      eventLog: new EventLog(new SimClock()),
      recordOutcome: () => {},
      adminCatalogue: catalogue,
    });
    const admin = tools.find((t) => t.name === "admin_command");
    expect(admin?.description).toBeDefined();
    expect(admin?.description).toContain("Available commands");
    expect(admin?.description).toContain(catalogue);
    // The seed text still leads — keeps the prompt-cache prefix stable.
    expect(admin?.description?.startsWith("Run one administrative")).toBe(true);
  });

  it("falls back to the seed when adminCatalogue is the empty string", () => {
    const { tools } = createTools({
      mcp: STUB_MCP,
      eventLog: new EventLog(new SimClock()),
      recordOutcome: () => {},
      adminCatalogue: "",
    });
    const admin = tools.find((t) => t.name === "admin_command");
    expect(admin?.description).not.toContain("Available commands");
  });
});

// ---------------------------------------------------------------------------
// (3) withAdminAuthz unknown-command rejection includes catalogue
// ---------------------------------------------------------------------------

const ADMIN_CHANNEL_IDX = 7;
const HOME = "home-node";

const CTX_ADMIN_CHANNEL: TurnContext = {
  kind: "channel",
  channelIdx: ADMIN_CHANNEL_IDX,
  decryptVerified: true,
};

const noopConfirmer = (): Confirmer => async () => ({
  approved: true,
  approvedReason: "test",
});

const recordingExecutor = (): { executor: ToolExecutor; calls: number } => {
  let calls = 0;
  const executor: ToolExecutor = async (): Promise<ToolResult> => {
    calls += 1;
    return { content: "inner-ok" };
  };
  return {
    executor,
    get calls() {
      return calls;
    },
  };
};

function buildWrap(opts: { adminCatalogue?: string }): ToolExecutor {
  const clock = new SimClock();
  const policy = createAdminPolicy({ homeNodeName: HOME, config: {} });
  const audit = createAudit({ sink: () => {}, clock });
  const { executor: inner } = recordingExecutor();
  return withAdminAuthz(inner, {
    policy,
    adminChannelIdx: ADMIN_CHANNEL_IDX,
    operatorPubkeys: [],
    homeNodeName: HOME,
    confirmer: noopConfirmer(),
    previewBuilder: defaultPreviewBuilder(),
    audit,
    clock,
    adminCatalogue: opts.adminCatalogue,
  });
}

describe("withAdminAuthz — unknown-command rejection", () => {
  it("bare reason when adminCatalogue is undefined (pre-catalogue behavior)", async () => {
    const wrap = buildWrap({});
    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "set-prefix-size" },
      CTX_ADMIN_CHANNEL,
    );
    expect(result.content).toContain("admin_command rejected:");
    expect(result.content).toContain('unknown admin command "set-prefix-size"');
    expect(result.content).not.toContain("Valid commands:");
    expect(result.content).not.toContain("• reboot");
  });

  it("appends the catalogue under `Valid commands:` when supplied", async () => {
    const catalogue = buildAdminCatalogue();
    const wrap = buildWrap({ adminCatalogue: catalogue });
    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "set-prefix-size" },
      CTX_ADMIN_CHANNEL,
    );
    expect(result.content).toContain("admin_command rejected:");
    expect(result.content).toContain('unknown admin command "set-prefix-size"');
    expect(result.content).toContain("Valid commands:");
    expect(result.content).toContain("• set-path-hash-mode");
    expect(result.content).toContain(catalogue);
  });

  it("falls back to bare reason for empty-string adminCatalogue", async () => {
    const wrap = buildWrap({ adminCatalogue: "" });
    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "set-prefix-size" },
      CTX_ADMIN_CHANNEL,
    );
    expect(result.content).not.toContain("Valid commands:");
  });
});

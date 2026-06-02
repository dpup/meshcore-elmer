/**
 * Tests for the admin catalogue helpers + their consumers:
 *
 * 1. {@link buildRemoteAdminCatalogue} format — one
 *    `  • name [tier, scope] — params` line per command in the imported
 *    `ADMIN_COMMANDS` registry. Mirrors `@dpup/meshcore-mcp`'s upstream
 *    `commandCatalogue()`; tested against representative commands so a
 *    silent drift in either the registry or the format trips the suite.
 * 2. {@link buildHomeAdminCatalogue} format — one
 *    `  • action [tier] — params` line per entry in
 *    {@link HOME_ADMIN_ACTIONS}. Same regression purpose for the home
 *    scope.
 * 3. {@link createTools} keeps the `remote_admin` tool description well
 *    under the 1024-char API cap and points the agent at the
 *    system-prompt catalogue (the full list lives there).
 * 4. {@link buildSystemPrompt} interpolates both catalogues into their
 *    respective subsections under §"Administrative actions".
 * 5. {@link withAdminAuthz}'s unknown-command rejection (remote_admin)
 *    appends the remote catalogue to the agent-facing error so a guess
 *    at a wrong name teaches the valid set in the failure response.
 */

import { describe, expect, it } from "vitest";

import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import {
  buildHomeAdminCatalogue,
  buildRemoteAdminCatalogue,
} from "../../src/agent/admin-catalogue.js";
import { buildSystemPrompt } from "../../src/agent/prompt.js";
import { createTools, HOME_ADMIN_ACTIONS } from "../../src/agent/tools.js";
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

describe("buildRemoteAdminCatalogue", () => {
  it("emits one `  • name [tier, scope] — params` line per registry entry", () => {
    const catalogue = buildRemoteAdminCatalogue();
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
    const catalogue = buildRemoteAdminCatalogue();
    expect(catalogue).toContain("• set-path-hash-mode [config,");
    expect(catalogue).toContain("mode:");
  });

  it("includes well-known core commands at their tiers", () => {
    const catalogue = buildRemoteAdminCatalogue();
    expect(catalogue).toContain("• reboot [destructive,");
    expect(catalogue).toContain("• set-radio [config,");
    expect(catalogue).toContain("• set-admin-password [sensitive,");
  });

  it("names every key for commands whose params are a Zod object", () => {
    // set-radio is documented with freqMhz / bwKhz / sf / cr; the
    // catalogue's paramSummary should surface each key.
    const catalogue = buildRemoteAdminCatalogue();
    const radio = catalogue.split("\n").find((l) => l.includes("set-radio"));
    expect(radio).toBeDefined();
    expect(radio).toContain("freqMhz");
    expect(radio).toContain("bwKhz");
    expect(radio).toContain("sf");
    expect(radio).toContain("cr");
  });
});

describe("buildHomeAdminCatalogue", () => {
  it("emits one `  • action [tier] — params` line per HOME_ADMIN_ACTIONS entry", () => {
    const catalogue = buildHomeAdminCatalogue();
    const lines = catalogue.split("\n");
    expect(lines.length).toBe(Object.keys(HOME_ADMIN_ACTIONS).length);
    for (const line of lines) {
      expect(line).toMatch(/^ {2}• [a-z][a-z0-9-]* \[[a-z]+\] — /);
    }
  });

  it("includes the 7 admin verbs and 9 facade verbs (16 total)", () => {
    const catalogue = buildHomeAdminCatalogue();
    // 7 admin verbs
    expect(catalogue).toContain("• reboot [destructive] — no params");
    expect(catalogue).toContain("• advert [benign] — mode:");
    expect(catalogue).toContain("• sync-time [benign] — no params");
    expect(catalogue).toContain("• set-radio [config] — freqMhz, bwKhz, sf, cr");
    expect(catalogue).toContain("• set-tx-power [config] — dbm");
    expect(catalogue).toContain("• set-name [config] — name");
    expect(catalogue).toContain("• set-location [config] — lat, lon");
    // 9 facade verbs
    expect(catalogue).toContain("• join-channel [config] — name, secret, index?");
    expect(catalogue).toContain("• join-hashtag-channel [config] — name, index?");
    expect(catalogue).toContain("• import-contact [config] — advertHex");
    expect(catalogue).toContain("• export-contact [read] — target?");
    expect(catalogue).toContain("• remove-contact [destructive] — target");
    expect(catalogue).toContain("• share-contact [config] — target");
    expect(catalogue).toContain("• reset-path [benign] — target");
    expect(catalogue).toContain("• set-auto-add-contacts [config] — autoAdd");
    expect(catalogue).toContain(
      "• set-contact-path [config] — target, pathHex",
    );
  });
});

// ---------------------------------------------------------------------------
// (2) admin_command tool description fits Anthropic's 1024-char cap and
// points at the system-prompt catalogue (the actual list lives there,
// not in the tool description, because the API rejects descriptions
// over 1024 chars and the catalogue is ~4 KB).
// ---------------------------------------------------------------------------

/** Stub MCP client — none of the tests in this file dispatch device calls. */
const STUB_MCP = {} as unknown as MeshcoreMcpClient;

describe("createTools — admin_command description", () => {
  it("stays well under the Anthropic API's 1024-char `tools[].description` cap", () => {
    const { tools } = createTools({
      mcp: STUB_MCP,
      eventLog: new EventLog(new SimClock()),
      recordOutcome: () => {},
      homeNodeName: "test-home",
    });
    const admin = tools.find((t) => t.name === "remote_admin");
    expect(admin?.description).toBeDefined();
    expect(admin?.description?.length).toBeLessThanOrEqual(1024);
  });

  it("points the agent at the system-prompt catalogue rather than embedding the list", () => {
    const { tools } = createTools({
      mcp: STUB_MCP,
      eventLog: new EventLog(new SimClock()),
      recordOutcome: () => {},
      homeNodeName: "test-home",
    });
    const admin = tools.find((t) => t.name === "remote_admin");
    expect(admin?.description).toContain("system prompt");
    // The catalogue itself must NOT be inlined here — it's load-bearing
    // that the description stays under 1024 chars, and the catalogue
    // would blow that budget on its own.
    expect(admin?.description).not.toContain("• reboot");
  });
});

// ---------------------------------------------------------------------------
// (2b) buildSystemPrompt — catalogue is interpolated into §Remote node
// administration when supplied.
// ---------------------------------------------------------------------------

describe("buildSystemPrompt — admin catalogue sections", () => {
  const baseInputs = {
    messageMaxChars: 142,
    homeNodeName: "home-node",
    adminChannel: { name: "elmer-admin", index: 7 },
    memoryEnabled: false,
  };

  it("omits both catalogue subsections when adminCatalogue is undefined", () => {
    const prompt = buildSystemPrompt(baseInputs);
    expect(prompt).not.toContain("Home action catalogue");
    expect(prompt).not.toContain("Remote command catalogue");
    expect(prompt).not.toContain("• reboot");
  });

  it("inserts both catalogue subsections when adminCatalogue is supplied", () => {
    const home = buildHomeAdminCatalogue();
    const remote = buildRemoteAdminCatalogue();
    const prompt = buildSystemPrompt({
      ...baseInputs,
      adminCatalogue: { home, remote },
    });
    // Both subsections appear with their headings + bodies.
    expect(prompt).toContain("### Home action catalogue");
    expect(prompt).toContain("### Remote command catalogue");
    expect(prompt).toContain(home);
    expect(prompt).toContain(remote);
    // Remote catalogue still pulls in the well-known set-path-hash-mode
    // command (regression hook against an upstream registry drift).
    expect(prompt).toContain("• set-path-hash-mode");
    // Both catalogues land inside §Administrative actions, in order
    // home → remote.
    const adminIdx = prompt.indexOf("## Administrative actions");
    const homeIdx = prompt.indexOf("### Home action catalogue");
    const remoteIdx = prompt.indexOf("### Remote command catalogue");
    expect(adminIdx).toBeGreaterThan(-1);
    expect(homeIdx).toBeGreaterThan(adminIdx);
    expect(remoteIdx).toBeGreaterThan(homeIdx);
  });

  it("falls back to no catalogue subsections for empty-string catalogues", () => {
    const prompt = buildSystemPrompt({
      ...baseInputs,
      adminCatalogue: { home: "", remote: "" },
    });
    expect(prompt).not.toContain("Home action catalogue");
    expect(prompt).not.toContain("Remote command catalogue");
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
      "remote_admin",
      { node: "rocky-ridge", command: "set-prefix-size" },
      CTX_ADMIN_CHANNEL,
    );
    expect(result.content).toContain("remote_admin rejected:");
    expect(result.content).toContain('unknown admin command "set-prefix-size"');
    expect(result.content).not.toContain("Valid commands:");
    expect(result.content).not.toContain("• reboot");
  });

  it("appends the catalogue under `Valid commands:` when supplied", async () => {
    const catalogue = buildRemoteAdminCatalogue();
    const wrap = buildWrap({ adminCatalogue: catalogue });
    const result = await wrap(
      "remote_admin",
      { node: "rocky-ridge", command: "set-prefix-size" },
      CTX_ADMIN_CHANNEL,
    );
    expect(result.content).toContain("remote_admin rejected:");
    expect(result.content).toContain('unknown admin command "set-prefix-size"');
    expect(result.content).toContain("Valid commands:");
    expect(result.content).toContain("• set-path-hash-mode");
    expect(result.content).toContain(catalogue);
  });

  it("falls back to bare reason for empty-string adminCatalogue", async () => {
    const wrap = buildWrap({ adminCatalogue: "" });
    const result = await wrap(
      "remote_admin",
      { node: "rocky-ridge", command: "set-prefix-size" },
      CTX_ADMIN_CHANNEL,
    );
    expect(result.content).not.toContain("Valid commands:");
  });
});

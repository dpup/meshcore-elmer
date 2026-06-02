/**
 * Integration tests for `set_node_password` / `forget_node_password` — the
 * agent-facing credential-cache surface PRD §8.4 extended Phase 2 adds.
 *
 * Same shape as `test/admin/join-channel.test.ts`: drive the production
 * composition (M3 facade + `withAdminAuthz`) over a sim-backed
 * `meshcore-mcp` so we can confirm `set_credential` / `forget_credential`
 * actually ran on the device-layer service, that the audit record carries
 * the right fields, and — critically — that the password never appears in
 * the audit record (the default-deny redaction in `createAudit` covers
 * bridge-side tools that aren't in `ADMIN_COMMANDS`).
 */

import { afterEach, describe, expect, it } from "vitest";
import { channel, contact, defineWorld, node } from "@dpup/meshcore-sim";

import { withAdminAuthz } from "../../src/admin/index.js";
import type { AdminAuditRecord } from "../../src/admin/audit.js";
import { createAudit } from "../../src/admin/audit.js";
import { createAdminPolicy } from "../../src/admin/policy.js";
import {
  LoggingPermissiveConfirmer,
  defaultPreviewBuilder,
} from "../../src/confirm.js";
import { createTools } from "../../src/agent/tools.js";
import type { TurnContext } from "../../src/agent/session.js";
import { EventLog } from "../../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../../src/meshcore/mcp-client.js";
import { makeSimServer } from "../helpers/sim-server.js";
import type { SimServer } from "../helpers/sim-server.js";

const OPERATOR_KEY = "0123456789ab";
const HOME_NODE = "home";
const REMOTE_NODE = "rocky-ridge";
const ADMIN_CHANNEL_IDX = 3;
const PASSWORD = "hunter2-super-secret";

/** World with an existing admin channel + rocky-ridge contact (target for credential ops). */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice"), node("rocky-ridge")],
    contacts: [contact("alice", "alice"), contact("rocky-ridge", "rocky-ridge")],
    channels: [channel(3, "elmer-admin")],
  });
}

interface Wired {
  harness: SimServer;
  mcp: MeshcoreMcpClient;
  audit: AdminAuditRecord[];
  guardedExecutor: import("../../src/agent/session.js").ToolExecutor;
}

/**
 * Bring up the production wiring around a sim-backed mcp. `policyConfig`
 * lets each test pick the authority required for `rocky-ridge.sensitive`
 * — the tier set/forget credential gate on.
 */
async function wireProductionStack(
  operatorPubkeys: readonly string[],
  policyConfig: Record<
    string,
    Partial<Record<import("@dpup/meshcore-mcp").RiskTier, import("../../src/config.js").Authority>>
  > = {},
): Promise<Wired> {
  const harness = await makeSimServer({ world: world() });
  const mcp = new MeshcoreMcpClient(harness.clientTransport);
  await mcp.connect();

  const eventLog = new EventLog(harness.clock);
  const { executor } = createTools({
    mcp,
    eventLog,
    recordOutcome: () => {},
    homeNodeName: HOME_NODE,
  });

  const audit: AdminAuditRecord[] = [];
  const sink = createAudit({
    sink: (rec) => audit.push(rec),
    clock: harness.clock,
  });

  const policy = createAdminPolicy({
    config: policyConfig,
    homeNodeName: HOME_NODE,
  });

  const guardedExecutor = withAdminAuthz(executor, {
    policy,
    adminChannelIdx: ADMIN_CHANNEL_IDX,
    operatorPubkeys,
    homeNodeName: HOME_NODE,
    confirmer: new LoggingPermissiveConfirmer({
      logger: { info: () => {}, error: () => {} },
    }).confirm,
    previewBuilder: defaultPreviewBuilder(),
    audit: sink,
    clock: harness.clock,
  });

  return { harness, mcp, audit, guardedExecutor };
}

const ALLOWLISTED_ROCKY = {
  [REMOTE_NODE]: { sensitive: "operator+confirm" as const },
};

describe("set_node_password / forget_node_password — PRD §8.4 extended Phase 2", () => {
  let wired: Wired | undefined;

  afterEach(async () => {
    if (wired !== undefined) {
      await wired.mcp.close();
      await wired.harness.cleanup();
      wired = undefined;
    }
  });

  it("EXECUTES set_node_password on a verified operator DM (sensitive: operator+confirm → confirm-approved)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY], ALLOWLISTED_ROCKY);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };

    const result = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "set", password: PASSWORD },
      ctx,
    );
    expect(result.content).not.toMatch(/^error:/);
    expect(result.content).toContain(REMOTE_NODE);

    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      command: "set_node_password",
      tier: "sensitive",
      targetNode: REMOTE_NODE,
      turnAuthority: "operator",
      authoritySource: "operator-dm",
      matchedPubkey: OPERATOR_KEY,
      requiredAuthority: "operator+confirm",
      decision: "confirm-approved",
      outcome: "executed",
    });
    // Belt-and-braces: the password must not appear anywhere on the
    // audit record — default-deny redacts params and resultSummary on
    // bridge-side tools that aren't in `ADMIN_COMMANDS`.
    expect(JSON.stringify(wired.audit[0])).not.toContain(PASSWORD);
  });

  it("forget after set is a round-trip; second forget reports no-op", async () => {
    wired = await wireProductionStack([OPERATOR_KEY], ALLOWLISTED_ROCKY);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };

    const setResult = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "set", password: PASSWORD },
      ctx,
    );
    expect(setResult.content).not.toMatch(/^error:/);

    const forgetResult = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "forget" },
      ctx,
    );
    expect(forgetResult.content).toMatch(/forgot credential for/);

    const forgetAgain = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "forget" },
      ctx,
    );
    expect(forgetAgain.content).toMatch(/no stored credential/);
  });

  it("set_node_password works on any node WITHOUT pre-configuring it in adminPolicy", async () => {
    // Empty policy config — rocky-ridge has no per-node entry. Operators
    // do NOT have to pre-allowlist remote nodes for the bridge to
    // remember credentials; the credential gate hardcodes
    // operator+confirm regardless of the per-node table (set_credential
    // affects bridge-local cache only, locally reversible).
    wired = await wireProductionStack([OPERATOR_KEY], {});
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };

    const result = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "set", password: PASSWORD },
      ctx,
    );
    expect(result.content).not.toMatch(/^error:/);
    expect(result.content).toContain(REMOTE_NODE);

    expect(wired.audit[0]).toMatchObject({
      command: "set_node_password",
      targetNode: REMOTE_NODE,
      requiredAuthority: "operator+confirm",
      decision: "confirm-approved",
      outcome: "executed",
    });
    // Password still must not appear in the audit record (default-deny
    // redaction covers bridge-side tools).
    expect(JSON.stringify(wired.audit[0])).not.toContain(PASSWORD);
  });

  it("REJECTS set_node_password from a non-allowlisted DM sender", async () => {
    wired = await wireProductionStack([OPERATOR_KEY], ALLOWLISTED_ROCKY);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "9999cccc1234",
      decryptVerified: true,
    };

    const result = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "set", password: PASSWORD },
      ctx,
    );
    expect(result.content).toMatch(/^error: remote_credential rejected:/);

    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      command: "set_node_password",
      decision: "rejected",
      outcome: "rejected",
      turnAuthority: undefined,
      authoritySource: undefined,
    });
    expect(JSON.stringify(wired.audit[0])).not.toContain(PASSWORD);
  });

  it("EXECUTES set_node_password on an admin-channel post (admin-channel + operator+confirm → confirm-approved)", async () => {
    wired = await wireProductionStack([], ALLOWLISTED_ROCKY);
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL_IDX,
      decryptVerified: true,
    };

    const result = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "set", password: PASSWORD },
      ctx,
    );
    expect(result.content).not.toMatch(/^error:/);
    expect(wired.audit[0]).toMatchObject({
      authoritySource: "admin-channel",
      decision: "confirm-approved",
      outcome: "executed",
    });
  });

  it("REJECTS an autonomous turn", async () => {
    wired = await wireProductionStack([OPERATOR_KEY], ALLOWLISTED_ROCKY);
    const ctx: TurnContext = { kind: "autonomous" };

    const result = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "set", password: PASSWORD },
      ctx,
    );
    expect(result.content).toMatch(/^error: remote_credential rejected:/);

    expect(wired.audit[0]).toMatchObject({
      turnAuthority: "autonomous",
      authoritySource: "autonomous",
      decision: "rejected",
    });
  });

  it("REJECTS forget_node_password from a non-operator DM", async () => {
    wired = await wireProductionStack([OPERATOR_KEY], ALLOWLISTED_ROCKY);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "9999cccc1234",
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "remote_credential",
      { node: REMOTE_NODE, action: "forget" },
      ctx,
    );
    expect(result.content).toMatch(/^error: remote_credential rejected:/);
    expect(wired.audit[0]).toMatchObject({
      command: "forget_node_password",
      decision: "rejected",
      outcome: "rejected",
    });
  });
});

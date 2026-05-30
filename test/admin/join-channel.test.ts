/**
 * Integration tests for the `join_channel` tool gate — the agent-facing
 * provisioning surface PRD §8.4 extended adds.
 *
 * The wrap (`withAdminAuthz`) intercepts `join_channel` exactly like it
 * intercepts `admin_command`: the operator-authority gate decides; every
 * branch writes an audit record with `authoritySource`. These tests drive
 * the production composition (`createTools` raw executor + `withAdminAuthz`
 * — no test-side wrap) over a sim-backed `meshcore-mcp` so we can confirm
 * the device-side `set_channel` *did* (or didn't) run.
 */

import { afterEach, describe, expect, it } from "vitest";
import { channel, contact, defineWorld, node } from "@dpup/meshcore-sim";

import { withAdminAuthz } from "../../src/admin/index.js";
import type { AdminAuditRecord } from "../../src/admin/audit.js";
import { createAudit } from "../../src/admin/audit.js";
import { createAdminPolicy } from "../../src/admin/policy.js";
import { LoggingPermissiveConfirmer, defaultPreviewBuilder } from "../../src/confirm.js";
import { createTools } from "../../src/agent/tools.js";
import type { TurnContext } from "../../src/agent/session.js";
import { EventLog } from "../../src/meshcore/eventlog.js";
import { MeshcoreMcpClient } from "../../src/meshcore/mcp-client.js";
import { makeSimServer } from "../helpers/sim-server.js";
import type { SimServer } from "../helpers/sim-server.js";

const OPERATOR_KEY = "0123456789ab";
const HOME_NODE = "home";
const ADMIN_CHANNEL_IDX = 3;
const SECRET_VALID = "deadbeefcafebabe0123456789abcdef";

/** A small world with an existing admin channel slot for the channel-authority case. */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
    contacts: [contact("alice", "alice")],
    channels: [channel(3, "elmer-admin")],
  });
}

interface Wired {
  harness: SimServer;
  mcp: MeshcoreMcpClient;
  audit: AdminAuditRecord[];
  guardedExecutor: import("../../src/agent/session.js").ToolExecutor;
}

/** Bring up the production wiring around a sim-backed mcp. */
async function wireProductionStack(
  operatorPubkeys: readonly string[],
): Promise<Wired> {
  const harness = await makeSimServer({ world: world() });
  const mcp = new MeshcoreMcpClient(harness.clientTransport);
  await mcp.connect();

  const eventLog = new EventLog(harness.clock);
  const { executor } = createTools({
    mcp,
    eventLog,
    recordOutcome: () => {},
  });

  const audit: AdminAuditRecord[] = [];
  const sink = createAudit({
    sink: (rec) => audit.push(rec),
    clock: harness.clock,
  });

  const policy = createAdminPolicy({
    config: {},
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

describe("join_channel gate — PRD §8.4 extended (operator-DM + admin-channel)", () => {
  let wired: Wired | undefined;

  afterEach(async () => {
    if (wired !== undefined) {
      await wired.mcp.close();
      await wired.harness.cleanup();
      wired = undefined;
    }
  });

  it("EXECUTES on a verified operator DM, records matchedPubkey + authoritySource='operator-dm'", async () => {
    // policy.config = {} → home node config tier uses CONSERVATIVE_HOME_DEFAULT:
    // `config: operator+confirm`. The LoggingPermissiveConfirmer always
    // approves, so the gate flows confirm → confirm-approved → dispatch.
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "join_channel",
      { name: "SIERRA", secret: SECRET_VALID },
      ctx,
    );

    expect(result.content).not.toMatch(/^error:/);
    expect(result.content).toMatch(/joined channel index=\d+ name="SIERRA"/);

    const setCh = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    expect(setCh.length).toBeGreaterThanOrEqual(1);

    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      command: "join_channel",
      tier: "config",
      turnAuthority: "operator",
      authoritySource: "operator-dm",
      matchedPubkey: OPERATOR_KEY,
      requiredAuthority: "operator+confirm",
      decision: "confirm-approved",
      outcome: "executed",
    });
  });

  it("EXECUTES on an admin-channel post and records authoritySource='admin-channel'", async () => {
    wired = await wireProductionStack([]);
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL_IDX,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "join_channel",
      { name: "SIERRA", secret: SECRET_VALID },
      ctx,
    );
    expect(result.content).not.toMatch(/^error:/);

    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      authoritySource: "admin-channel",
      decision: "confirm-approved",
      outcome: "executed",
    });
  });

  it("REJECTS overwriting the admin channel slot (operator-DM with index=adminChannelIdx)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "join_channel",
      {
        name: "EVIL",
        secret: SECRET_VALID,
        index: ADMIN_CHANNEL_IDX,
      },
      ctx,
    );
    expect(result.content).toMatch(
      /cannot overwrite the admin channel slot/,
    );
    const setCh = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    expect(setCh).toHaveLength(0);
    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      command: "join_channel",
      decision: "rejected",
      outcome: "rejected",
    });
    expect(wired.audit[0]?.rejectReason).toMatch(
      /admin channel slot/i,
    );
  });

  it("REJECTS a DM from a non-allowlisted contact (audit shows no authority)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "9999bbbb",
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "join_channel",
      { name: "SIERRA", secret: SECRET_VALID },
      ctx,
    );
    expect(result.content).toMatch(/^error: join_channel rejected:/);

    const setCh = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    expect(setCh).toHaveLength(0);

    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      command: "join_channel",
      decision: "rejected",
      outcome: "rejected",
      turnAuthority: undefined,
      authoritySource: undefined,
    });
  });

  it("REJECTS an operator posting on a NON-admin channel (operators speak ops on ops venues)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL_IDX + 1,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "join_channel",
      { name: "SIERRA", secret: SECRET_VALID },
      ctx,
    );
    expect(result.content).toMatch(/^error: join_channel rejected:/);
    expect(wired.audit[0]?.decision).toBe("rejected");
  });

  it("REJECTS an autonomous turn (the supervisor cannot mint channels)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = { kind: "autonomous" };
    const result = await wired.guardedExecutor(
      "join_channel",
      { name: "SIERRA", secret: SECRET_VALID },
      ctx,
    );
    expect(result.content).toMatch(/^error: join_channel rejected:/);
    expect(wired.audit[0]).toMatchObject({
      turnAuthority: "autonomous",
      authoritySource: "autonomous",
      decision: "rejected",
    });
  });
});

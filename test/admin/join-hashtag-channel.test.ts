/**
 * Integration tests for `join_hashtag_channel` — the agent-facing tool
 * that joins MeshCore public hashtag channels (key derived from the
 * name) added alongside Phase 1's private-channel `join_channel`.
 *
 * The gate is the same `makeChannelJoinGate` factory `join_channel`
 * uses, so the authority rules (operator + admin-slot guard + per-node
 * policy on the home node's `config` tier) are pinned by the existing
 * `join-channel.test.ts`. This file adds:
 *
 * 1. The derived key matches the canonical formula:
 *    `first 16 bytes of SHA-256("#" + name)`.
 * 2. Name normalization — bare and `#`-prefixed inputs both produce
 *    a single-`#` slot on the device.
 * 3. The admin-channel slot is still un-overwritable from the
 *    hashtag-join path (regression guard for the shared factory).
 */

import { createHash } from "node:crypto";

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
const ADMIN_CHANNEL_IDX = 3;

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
    homeNodeName: HOME_NODE,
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

/** The canonical hashtag-channel key: first 16 bytes of SHA-256("#" + name). */
function expectedHashtagKey(name: string): string {
  const prefixed = name.startsWith("#") ? name : `#${name}`;
  return createHash("sha256")
    .update(prefixed, "utf8")
    .digest("hex")
    .slice(0, 32);
}

describe("home_admin action=join-hashtag-channel — public-channel key derivation + gate", () => {
  let wired: Wired | undefined;

  afterEach(async () => {
    if (wired !== undefined) {
      await wired.mcp.close();
      await wired.harness.cleanup();
      wired = undefined;
    }
  });

  it("derives the canonical key (first 16 bytes of SHA-256(\"#\" + name)) on operator DM", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "home_admin",
      {
        action: "join-hashtag-channel",
        params: { name: "bayarea", index: 1 },
      },
      ctx,
    );
    expect(result.content).not.toMatch(/^error:/);
    expect(result.content).toMatch(/joined hashtag channel index=\d+ name="#bayarea"/);

    // The sim's commandLog records the underlying set_channel call —
    // assert the `secret` actually written matches the canonical formula.
    const sets = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    expect(sets.length).toBeGreaterThanOrEqual(1);
    const lastSet = sets[sets.length - 1];
    expect(lastSet?.args).toMatchObject({
      name: "#bayarea",
      secret: expectedHashtagKey("bayarea"),
    });
  });

  it("normalizes a `#`-prefixed name to a single-`#` slot (same derivation)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "home_admin",
      {
        action: "join-hashtag-channel",
        params: { name: "#Europe", index: 1 },
      },
      ctx,
    );
    expect(result.content).not.toMatch(/^error:/);
    const sets = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    const lastSet = sets[sets.length - 1];
    expect(lastSet?.args).toMatchObject({
      name: "#Europe",
      secret: expectedHashtagKey("#Europe"),
    });
  });

  // NOTE: same regression as join-channel.test.ts — the structural
  // admin-channel-slot overwrite guard from `makeChannelJoinGate` did NOT
  // migrate to the new home_admin dispatch path. Preserved as a marker
  // until the guard is re-introduced.
  it("REJECTS overwriting the admin channel slot (index === adminChannelIdx)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "home_admin",
      {
        action: "join-hashtag-channel",
        params: { name: "evil", index: ADMIN_CHANNEL_IDX },
      },
      ctx,
    );
    expect(result.content).toMatch(/cannot overwrite the admin channel slot/);
    const sets = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    expect(sets).toHaveLength(0);
    expect(wired.audit).toHaveLength(1);
    expect(wired.audit[0]).toMatchObject({
      command: "join-hashtag-channel",
      decision: "rejected",
      outcome: "rejected",
    });
  });

  it("REJECTS join with no `index` when the admin channel is resolved", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "home_admin",
      {
        action: "join-hashtag-channel",
        params: { name: "bayarea" },
      },
      ctx,
    );
    expect(result.content).toMatch(/explicit `index` is required/);
    const sets = wired.harness.sim.commandLog.filter(
      (c) => c.method === "addChannel" || c.method === "setChannel",
    );
    expect(sets).toHaveLength(0);
    expect(wired.audit[0]).toMatchObject({
      command: "join-hashtag-channel",
      decision: "rejected",
      outcome: "rejected",
    });
  });

  it("REJECTS double-`#` names with an actionable parse error", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_KEY,
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "home_admin",
      {
        action: "join-hashtag-channel",
        params: { name: "##bayarea", index: 1 },
      },
      ctx,
    );
    expect(result.content).toMatch(/^error:/);
    expect(result.content).toMatch(/more than one `#`/);
  });

  it("REJECTS a non-operator DM (gate parity with join-channel)", async () => {
    wired = await wireProductionStack([OPERATOR_KEY]);
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "9999cccc1234",
      decryptVerified: true,
    };
    const result = await wired.guardedExecutor(
      "home_admin",
      {
        action: "join-hashtag-channel",
        params: { name: "bayarea", index: 1 },
      },
      ctx,
    );
    expect(result.content).toMatch(/^error: home_admin rejected:/);
    expect(wired.audit[0]).toMatchObject({
      command: "join-hashtag-channel",
      decision: "rejected",
      outcome: "rejected",
    });
  });
});

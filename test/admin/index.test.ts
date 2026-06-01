/**
 * Unit tests for {@link withAdminAuthz} — the M8 integrating wrap.
 *
 * Drives the wrap against an in-memory audit sink + a scripted
 * {@link Confirmer} + a stubbed inner {@link ToolExecutor}. Exercises the
 * four gate decisions and each error path (unknown command, malformed
 * input, confirmer throw, preview-builder throw) — no sim, no bridge.
 *
 * Tests are deliberately granular and observable: assert on the inner
 * executor's call log, the recorded audit log, and the returned
 * {@link ToolResult}.
 */

import { describe, expect, it } from "vitest";
import { SimClock } from "@dpup/meshcore-sim";

import { createAudit, REDACTED_MARKER } from "../../src/admin/audit.js";
import type { AdminAuditRecord } from "../../src/admin/audit.js";
import { withAdminAuthz } from "../../src/admin/index.js";
import { createAdminPolicy } from "../../src/admin/policy.js";
import { defaultPreviewBuilder } from "../../src/confirm.js";
import type {
  Confirmer,
  ConfirmationDecision,
  ConfirmationRequest,
} from "../../src/confirm.js";
import type {
  ToolExecutor,
  ToolResult,
  TurnContext,
} from "../../src/agent/session.js";

const HOME = "home";
const ADMIN_CHANNEL_IDX = 3;

const CTX_ADMIN_CHANNEL: TurnContext = {
  kind: "channel",
  channelIdx: ADMIN_CHANNEL_IDX,
  decryptVerified: true,
};
const CTX_PUBLIC_CHANNEL: TurnContext = {
  kind: "channel",
  channelIdx: 7,
  decryptVerified: true,
};
const CTX_DM: TurnContext = {
  kind: "contact",
  contactKey: "abcdef",
  decryptVerified: true,
};
const CTX_AUTONOMOUS: TurnContext = { kind: "autonomous" };

function recordingExecutor(content = "ok"): {
  executor: ToolExecutor;
  calls: { name: string; input: unknown; ctx: TurnContext }[];
} {
  const calls: { name: string; input: unknown; ctx: TurnContext }[] = [];
  const executor: ToolExecutor = async (name, input, ctx) => {
    calls.push({ name, input, ctx });
    return { content };
  };
  return { executor, calls };
}

function approvingConfirmer(): {
  confirmer: Confirmer;
  requests: ConfirmationRequest[];
} {
  const requests: ConfirmationRequest[] = [];
  const confirmer: Confirmer = async (req) => {
    requests.push(req);
    return { approved: true, reason: "test-approve" };
  };
  return { confirmer, requests };
}

function denyingConfirmer(): {
  confirmer: Confirmer;
  requests: ConfirmationRequest[];
} {
  const requests: ConfirmationRequest[] = [];
  const confirmer: Confirmer = async (req) => {
    requests.push(req);
    return { approved: false, reason: "operator declined" };
  };
  return { confirmer, requests };
}

function noopConfirmer(): Confirmer {
  return async (): Promise<ConfirmationDecision> => {
    throw new Error(
      "confirmer should not have been called for this gate decision",
    );
  };
}

function buildWrap(
  policyConfig: Parameters<typeof createAdminPolicy>[0]["config"],
  confirmer: Confirmer,
  inner: ToolExecutor,
  opts: {
    adminChannelIdx?: number | undefined;
    operatorPubkeys?: readonly string[];
    homeNodeName?: string;
    onError?: (err: unknown) => void;
    previewBuilderThrows?: boolean;
  } = {},
): { wrap: ToolExecutor; audit: AdminAuditRecord[]; clock: SimClock } {
  const clock = new SimClock();
  const audit: AdminAuditRecord[] = [];
  const sink = createAudit({
    sink: (rec) => audit.push(rec),
    clock,
  });
  const policy = createAdminPolicy({
    homeNodeName: opts.homeNodeName ?? HOME,
    config: policyConfig,
  });
  const previewBuilder = opts.previewBuilderThrows
    ? () => {
        throw new Error("preview boom");
      }
    : defaultPreviewBuilder();
  const wrap = withAdminAuthz(inner, {
    policy,
    // Pass `undefined` through to exercise the fail-closed path; only fall
    // back to the default when the caller didn't supply the key at all.
    adminChannelIdx: "adminChannelIdx" in opts
      ? opts.adminChannelIdx
      : ADMIN_CHANNEL_IDX,
    operatorPubkeys: opts.operatorPubkeys ?? [],
    homeNodeName: opts.homeNodeName ?? HOME,
    confirmer,
    previewBuilder,
    audit: sink,
    clock,
    onError: opts.onError,
  });
  return { wrap, audit, clock };
}

// ---------------------------------------------------------------------------
// Pass-through (non-admin tools)
// ---------------------------------------------------------------------------

describe("withAdminAuthz — non-admin tools pass through", () => {
  it("does not intercept send_mesh_message, get_node_status, or report_outcome", async () => {
    const { executor: inner, calls } = recordingExecutor("inner-ok");
    const { wrap, audit } = buildWrap({}, noopConfirmer(), inner);

    const r1 = await wrap("send_mesh_message", { target: "alice", text: "hi" }, CTX_DM);
    const r2 = await wrap("get_node_status", {}, CTX_AUTONOMOUS);
    const r3 = await wrap(
      "report_outcome",
      { decision: "ignore", reason: "no need" },
      CTX_DM,
    );

    expect(r1.content).toBe("inner-ok");
    expect(r2.content).toBe("inner-ok");
    expect(r3.content).toBe("inner-ok");
    expect(calls).toHaveLength(3);
    expect(audit).toEqual([]); // no admin audit lines for non-admin tools
  });
});

// ---------------------------------------------------------------------------
// Gate decision: allow
// ---------------------------------------------------------------------------

describe("withAdminAuthz — allow (PRD §8.4 step 5)", () => {
  it("admin-channel operator turn against `operator` policy ⇒ allow + executed audit", async () => {
    const { executor: inner, calls } = recordingExecutor("admin command=reboot");
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toBe("admin command=reboot");
    expect(calls).toHaveLength(1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      decision: "allow",
      outcome: "executed",
      command: "reboot",
      tier: "destructive",
      turnAuthority: "operator",
      requiredAuthority: "operator",
      resultSummary: "admin command=reboot",
    });
  });

  it("autonomous turn against `autonomous` policy ⇒ allow", async () => {
    const { executor: inner, calls } = recordingExecutor("ok");
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { benign: "autonomous" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "advert" },
      CTX_AUTONOMOUS,
    );
    expect(result.content).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      decision: "allow",
      outcome: "executed",
      turnAuthority: "autonomous",
      requiredAuthority: "autonomous",
    });
  });
});

// ---------------------------------------------------------------------------
// Gate decision: confirm
// ---------------------------------------------------------------------------

describe("withAdminAuthz — confirm-approved (PRD §4.3 / §8.6 operator+confirm)", () => {
  it("operator turn against `operator+confirm` policy ⇒ confirmer asked + executed", async () => {
    const { executor: inner, calls } = recordingExecutor(
      "admin command=set-radio tier=config dryRun=false via=remote",
    );
    const { confirmer, requests } = approvingConfirmer();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { config: "operator+confirm" } },
      confirmer,
      inner,
    );

    const input = {
      target_node: "rocky-ridge",
      command: "set-radio",
      params: { freqMhz: 868.1, bwKhz: 125, sf: 7, cr: 5 },
    };
    const result = await wrap("admin_command", input, CTX_ADMIN_CHANNEL);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolName).toBe("admin_command");
    // Preview is the ADMIN_COMMANDS[command].preview(...) output — sanity check.
    expect(requests[0]?.preview).toContain("rocky-ridge");
    expect(requests[0]?.preview).toMatch(/868\.1|set/i);

    expect(calls).toHaveLength(1);
    expect(result.content).toContain("set-radio");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      decision: "confirm-approved",
      outcome: "executed",
      tier: "config",
      turnAuthority: "operator",
      requiredAuthority: "operator+confirm",
    });
  });
});

describe("withAdminAuthz — confirm-denied", () => {
  it("denying confirmer ⇒ error-shaped result + denied audit, inner never called", async () => {
    const { executor: inner, calls } = recordingExecutor("should-not-run");
    const { confirmer, requests } = denyingConfirmer();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { config: "operator+confirm" } },
      confirmer,
      inner,
    );

    const result = await wrap(
      "admin_command",
      {
        target_node: "rocky-ridge",
        command: "set-radio",
        params: { freqMhz: 868.1, bwKhz: 125, sf: 7, cr: 5 },
      },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("operator declined");
    expect(requests).toHaveLength(1);
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "confirm-denied",
      outcome: "denied",
      rejectReason: "operator declined",
    });
  });

  it("a throwing confirmer ⇒ fail-closed denied audit, onError called", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const errors: unknown[] = [];
    const throwingConfirmer: Confirmer = async () => {
      throw new Error("confirmer boom");
    };
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { config: "operator+confirm" } },
      throwingConfirmer,
      inner,
      { onError: (err) => errors.push(err) },
    );

    const result = await wrap(
      "admin_command",
      {
        target_node: "rocky-ridge",
        command: "set-radio",
        params: { freqMhz: 868.1, bwKhz: 125, sf: 7, cr: 5 },
      },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("confirmer boom");
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "confirm-denied",
      outcome: "denied",
    });
    expect(errors).toHaveLength(1);
  });

  it("a throwing previewBuilder ⇒ fail-closed denied audit, confirmer never called", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const errors: unknown[] = [];
    const { confirmer, requests } = approvingConfirmer();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { config: "operator+confirm" } },
      confirmer,
      inner,
      { onError: (err) => errors.push(err), previewBuilderThrows: true },
    );

    const result = await wrap(
      "admin_command",
      {
        target_node: "rocky-ridge",
        command: "set-radio",
        params: { freqMhz: 868.1, bwKhz: 125, sf: 7, cr: 5 },
      },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(requests).toHaveLength(0); // confirmer not asked
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "confirm-denied",
      outcome: "denied",
    });
    expect(errors).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Gate decision: reject
// ---------------------------------------------------------------------------

describe("withAdminAuthz — reject (PRD §8.3 Layer 2)", () => {
  it("DM (kind=contact) admin_command ⇒ rejected (no operator authority)", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_DM,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "rejected",
      outcome: "rejected",
      turnAuthority: undefined,
      requiredAuthority: "operator",
      trigger: { kind: "contact" },
    });
  });

  it("non-admin channel admin_command ⇒ rejected", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_PUBLIC_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(calls).toHaveLength(0);
    expect(audit[0]?.decision).toBe("rejected");
  });

  it("unverified admin-channel datagram ⇒ rejected", async () => {
    const { executor: inner } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL_IDX,
      decryptVerified: false,
    };
    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      ctx,
    );
    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(audit[0]).toMatchObject({
      decision: "rejected",
      turnAuthority: undefined,
    });
  });

  it("`never` tier rejects even on the admin channel with operator authority", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      // sensitive ⇒ never
      { "rocky-ridge": { sensitive: "never" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      {
        target_node: "rocky-ridge",
        command: "set-admin-password",
        params: { password: "supersecret" },
      },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "rejected",
      tier: "sensitive",
      requiredAuthority: "never",
    });
    // Secret command: params MUST be redacted in the audit log.
    expect(audit[0]?.params).toBe(REDACTED_MARKER);
  });

  it("implicit allowlist: an unconfigured remote node uses the conservative default tier policy", async () => {
    // No entry for `unknown-node` in adminPolicy. The conservative
    // default applies — `destructive` falls back to `"operator"`, so a
    // verified admin-channel post (operator authority) reaches the
    // inner executor.
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "unknown-node", command: "reboot" },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).not.toMatch(/^error:/);
    expect(calls).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      decision: "allow",
      requiredAuthority: "operator",
      targetNode: "unknown-node",
    });
  });

  it("conservative-default sensitive tier (`never`) still rejects on an unconfigured node — set-admin-password is the canonical case", async () => {
    // The implicit allowlist does NOT widen sensitive-tier access. A
    // device-side credential rewrite (`set-admin-password`) on an
    // unconfigured node still requires the operator to explicitly opt
    // that node's `sensitive` tier into something other than `never`.
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap({}, noopConfirmer(), inner);

    const result = await wrap(
      "admin_command",
      {
        target_node: "unknown-node",
        command: "set-admin-password",
        params: { password: "supersecret" },
      },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "rejected",
      tier: "sensitive",
      requiredAuthority: "never",
    });
    expect(audit[0]?.params).toBe(REDACTED_MARKER);
  });

  it("unknown command rejects with tier=unknown + requiredAuthority=unknown", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "self-destruct" },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(result.content).toContain("unknown admin command");
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      tier: "unknown",
      requiredAuthority: "unknown",
      decision: "rejected",
    });
  });

  // Regression: `isKnownCommand` used `ADMIN_COMMANDS[command] !== undefined`,
  // which for inherited `Object.prototype` keys (`toString`, `constructor`,
  // `__proto__`, `hasOwnProperty`, `valueOf`, …) resolved to the prototype
  // method (truthy) and let the command through as tier=read via the
  // `tierOf(command) ?? "read"` fallback. Anything that ends up at the
  // executor here is the bug; the gate must reject these names as unknown.
  it.each([
    "toString",
    "constructor",
    "hasOwnProperty",
    "valueOf",
    "__proto__",
  ])(
    "Object.prototype key %p rejects as unknown (not tier=read)",
    async (command) => {
      const { executor: inner, calls } = recordingExecutor();
      const { wrap, audit } = buildWrap(
        { "rocky-ridge": { destructive: "operator" } },
        noopConfirmer(),
        inner,
      );

      const result = await wrap(
        "admin_command",
        { target_node: "rocky-ridge", command },
        CTX_ADMIN_CHANNEL,
      );

      expect(result.content).toMatch(/^error: admin_command rejected:/);
      expect(result.content).toContain("unknown admin command");
      expect(calls).toHaveLength(0);
      expect(audit[0]).toMatchObject({
        command,
        tier: "unknown",
        requiredAuthority: "unknown",
        decision: "rejected",
      });
      expect(audit[0]?.tier).not.toBe("read");
    },
  );

  it("autonomous turn against operator policy rejects (no escalation)", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_AUTONOMOUS,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "rejected",
      turnAuthority: "autonomous",
      requiredAuthority: "operator",
    });
  });

  it("malformed input (no target_node) rejects with tier=unknown", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );

    const result = await wrap(
      "admin_command",
      { command: "reboot" },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: /);
    expect(calls).toHaveLength(0);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.tier).toBe("unknown");
  });

  it("fail-closed: adminChannelIdx undefined ⇒ admin-channel turn rejected (no operator)", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
      { adminChannelIdx: undefined },
    );

    const result = await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_ADMIN_CHANNEL,
    );

    expect(result.content).toMatch(/^error: admin_command rejected:/);
    expect(calls).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      decision: "rejected",
      turnAuthority: undefined,
    });
  });
});

// ---------------------------------------------------------------------------
// Audit trigger context capture (PRD §8.7)
// ---------------------------------------------------------------------------

describe("withAdminAuthz — audit record trigger context", () => {
  it("captures channelIdx + decryptVerified for a channel-kind ctx", async () => {
    const { executor: inner } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );
    await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_ADMIN_CHANNEL,
    );
    expect(audit[0]?.trigger).toEqual({
      kind: "channel",
      channelIdx: ADMIN_CHANNEL_IDX,
      decryptVerified: true,
    });
  });

  it("captures contactKey for a contact-kind ctx", async () => {
    const { executor: inner } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { destructive: "operator" } },
      noopConfirmer(),
      inner,
    );
    await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "reboot" },
      CTX_DM,
    );
    expect(audit[0]?.trigger).toEqual({
      kind: "contact",
      contactKey: "abcdef",
      decryptVerified: true,
    });
  });

  it("captures kind=autonomous for autonomous turns", async () => {
    const { executor: inner } = recordingExecutor();
    const { wrap, audit } = buildWrap(
      { "rocky-ridge": { benign: "autonomous" } },
      noopConfirmer(),
      inner,
    );
    await wrap(
      "admin_command",
      { target_node: "rocky-ridge", command: "advert" },
      CTX_AUTONOMOUS,
    );
    expect(audit[0]?.trigger).toEqual({ kind: "autonomous" });
  });
});

// ---------------------------------------------------------------------------
// Contact-management gating (meshcore-mcp 0.1.5+ wrap, src/admin/index.ts
// makeContactGate). Mirrors the audit + decision shape join_channel /
// set_node_password produce; each tier maps the operation to the right
// authority requirement.
// ---------------------------------------------------------------------------

describe("withAdminAuthz — contact-management tools", () => {
  it("export_contact passes through (read-only, not in GATED_TOOL_HANDLERS)", async () => {
    const { executor: inner, calls } = recordingExecutor("exported");
    const { wrap, audit } = buildWrap({}, noopConfirmer(), inner);
    const r = await wrap("export_contact", { target: "alice" }, CTX_DM);
    expect(r.content).toBe("exported");
    expect(calls).toHaveLength(1);
    expect(audit).toEqual([]); // no admin audit for ungated tools
  });

  it("reset_path: tier=benign → autonomous turn allowed; audited", async () => {
    const { executor: inner, calls } = recordingExecutor("path cleared");
    const { wrap, audit } = buildWrap({}, noopConfirmer(), inner);
    const r = await wrap(
      "reset_path",
      { target: "rocky-ridge" },
      CTX_AUTONOMOUS,
    );
    expect(r.content).toBe("path cleared");
    expect(calls).toHaveLength(1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      command: "reset_path",
      tier: "benign",
      targetNode: HOME,
      turnAuthority: "autonomous",
      requiredAuthority: "autonomous",
      decision: "allow",
      outcome: "executed",
    });
  });

  it("import_contact: tier=config → operator+confirm required; auto-approved confirmer dispatches", async () => {
    const { executor: inner, calls } = recordingExecutor("imported");
    const { confirmer, requests } = approvingConfirmer();
    const opKey = "abcdef123456";
    const { wrap, audit } = buildWrap(
      {},
      confirmer,
      inner,
      { operatorPubkeys: [opKey] },
    );
    const r = await wrap(
      "import_contact",
      { advertHex: "deadbeef" },
      { kind: "contact", contactKey: opKey, decryptVerified: true },
    );
    expect(r.content).toBe("imported");
    expect(calls).toHaveLength(1);
    expect(requests).toHaveLength(1); // operator+confirm fired the confirmer
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      command: "import_contact",
      tier: "config",
      targetNode: HOME,
      turnAuthority: "operator",
      requiredAuthority: "operator+confirm",
      decision: "confirm-approved",
      outcome: "executed",
    });
  });

  it("share_contact: tier=config → autonomous turn rejected", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap({}, noopConfirmer(), inner);
    const r = await wrap(
      "share_contact",
      { target: "alice" },
      CTX_AUTONOMOUS,
    );
    expect(r.content).toMatch(/^error:/);
    expect(r.content).toContain("share_contact rejected");
    expect(calls).toHaveLength(0); // inner never reached
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      command: "share_contact",
      tier: "config",
      targetNode: HOME,
      turnAuthority: "autonomous",
      requiredAuthority: "operator+confirm",
      decision: "rejected",
    });
  });

  it("remove_contact: tier=destructive → operator (no confirm); DM operator allowed", async () => {
    const { executor: inner, calls } = recordingExecutor("removed");
    const opKey = "abcdef123456";
    const { wrap, audit } = buildWrap(
      {},
      noopConfirmer(),
      inner,
      { operatorPubkeys: [opKey] },
    );
    const r = await wrap(
      "remove_contact",
      { target: "rocky-ridge" },
      { kind: "contact", contactKey: opKey, decryptVerified: true },
    );
    expect(r.content).toBe("removed");
    expect(calls).toHaveLength(1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      command: "remove_contact",
      tier: "destructive",
      targetNode: HOME,
      turnAuthority: "operator",
      requiredAuthority: "operator",
      decision: "allow",
      outcome: "executed",
    });
  });

  it("remove_contact: public-channel turn rejected (no operator authority)", async () => {
    const { executor: inner, calls } = recordingExecutor();
    const { wrap, audit } = buildWrap({}, noopConfirmer(), inner);
    const r = await wrap(
      "remove_contact",
      { target: "rocky-ridge" },
      CTX_PUBLIC_CHANNEL,
    );
    expect(r.content).toMatch(/^error:/);
    expect(r.content).toContain("remove_contact rejected");
    expect(calls).toHaveLength(0);
    expect(audit[0]?.decision).toBe("rejected");
  });
});

// Suppress unused warnings for test helpers above.
export type _unused = ToolResult;

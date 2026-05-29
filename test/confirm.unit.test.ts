/**
 * M7 per-component unit tests — `withConfirmation`, `defaultClassifier`,
 * `defaultPreviewBuilder`, and `LoggingPermissiveConfirmer` exercised in
 * isolation (no sim, no bridge).
 *
 * Together with `test/confirm.test.ts`, these pin the M7 mechanism without
 * exercising the device layer — focused, fast, deterministic.
 */

import { describe, expect, it } from "vitest";
import { ADMIN_COMMANDS } from "@dpup/meshcore-mcp";

import {
  LoggingPermissiveConfirmer,
  defaultClassifier,
  defaultPreviewBuilder,
  withConfirmation,
} from "../src/confirm.js";
import type {
  ConfirmLogger,
  Confirmer,
  ConfirmationRequest,
} from "../src/confirm.js";
import type {
  ToolExecutor,
  ToolResult,
  TurnContext,
} from "../src/agent/session.js";

const HOME = "home";

/** A no-op inner executor that records every call and returns a fixed digest. */
function recordingExecutor(digest = "ok"): {
  executor: ToolExecutor;
  calls: { name: string; input: unknown; ctx: TurnContext }[];
} {
  const calls: { name: string; input: unknown; ctx: TurnContext }[] = [];
  const executor: ToolExecutor = async (name, input, ctx) => {
    calls.push({ name, input, ctx });
    return { content: digest };
  };
  return { executor, calls };
}

/** A throwing inner executor — to prove the wrap doesn't call it on deny. */
function throwingExecutor(message = "inner should not have been called"): ToolExecutor {
  return async () => {
    throw new Error(message);
  };
}

const CTX_CONTACT: TurnContext = {
  kind: "contact",
  contactKey: "abcdef",
  decryptVerified: true,
};

const CTX_CHANNEL_ADMIN: TurnContext = {
  kind: "channel",
  channelIdx: 3,
  decryptVerified: true,
};

// ---------------------------------------------------------------------------
// defaultClassifier — per-tier, per-target gating decisions
// ---------------------------------------------------------------------------

describe("defaultClassifier", () => {
  const classifier = defaultClassifier({ homeNodeName: HOME });

  it("gates `destructive`-tier home admin (reboot)", () => {
    expect(
      classifier(
        "admin_command",
        { target_node: HOME, command: "reboot" },
        CTX_CONTACT,
      ),
    ).toBe(true);
  });

  it("gates `config`-tier home admin (set-radio)", () => {
    expect(
      classifier(
        "admin_command",
        {
          target_node: HOME,
          command: "set-radio",
          params: { freqMhz: 915, bwKhz: 125, sf: 9, cr: 5 },
        },
        CTX_CONTACT,
      ),
    ).toBe(true);
  });

  it("does NOT gate `benign`-tier home admin (advert)", () => {
    expect(
      classifier(
        "admin_command",
        { target_node: HOME, command: "advert", params: { mode: "flood" } },
        CTX_CONTACT,
      ),
    ).toBe(false);
  });

  it("does NOT gate `benign`-tier home admin (sync-time)", () => {
    expect(
      classifier(
        "admin_command",
        { target_node: HOME, command: "sync-time" },
        CTX_CONTACT,
      ),
    ).toBe(false);
  });

  it("does NOT gate admin on a non-home target (remote node — M8 territory)", () => {
    expect(
      classifier(
        "admin_command",
        { target_node: "rocky-ridge", command: "reboot" },
        CTX_CONTACT,
      ),
    ).toBe(false);
  });

  it("does NOT gate admin with an unknown command (the M3 facade rejects at the inner)", () => {
    expect(
      classifier(
        "admin_command",
        { target_node: HOME, command: "self-destruct" },
        CTX_CONTACT,
      ),
    ).toBe(false);
  });

  it("does NOT gate `send_mesh_message` (M7 invariant — replies are airtime-gated by refractory, not approval)", () => {
    expect(
      classifier(
        "send_mesh_message",
        { target: "alice", text: "ack" },
        CTX_CONTACT,
      ),
    ).toBe(false);
    expect(
      classifier(
        "send_mesh_message",
        { target: "#3", text: "report" },
        CTX_CHANNEL_ADMIN,
      ),
    ).toBe(false);
  });

  it("does NOT gate read-only tools (`get_*`) or `report_outcome`", () => {
    expect(classifier("get_node_status", {}, CTX_CONTACT)).toBe(false);
    expect(classifier("get_contacts", {}, CTX_CONTACT)).toBe(false);
    expect(classifier("get_recent_activity", {}, CTX_CONTACT)).toBe(false);
    expect(classifier("get_telemetry", { contact: "alice" }, CTX_CONTACT)).toBe(
      false,
    );
    expect(
      classifier(
        "report_outcome",
        { decision: "reply", reason: "x" },
        CTX_CONTACT,
      ),
    ).toBe(false);
  });

  it("matches home node name case-insensitively (display names aren't opaque ids)", () => {
    expect(
      classifier(
        "admin_command",
        { target_node: HOME.toUpperCase(), command: "reboot" },
        CTX_CONTACT,
      ),
    ).toBe(true);
  });

  it("returns false on malformed input (no throws — the wrap stays robust)", () => {
    expect(classifier("admin_command", null, CTX_CONTACT)).toBe(false);
    expect(classifier("admin_command", 42, CTX_CONTACT)).toBe(false);
    expect(classifier("admin_command", { target_node: 42 }, CTX_CONTACT)).toBe(
      false,
    );
    expect(
      classifier(
        "admin_command",
        { target_node: HOME, command: 42 },
        CTX_CONTACT,
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// defaultPreviewBuilder
// ---------------------------------------------------------------------------

describe("defaultPreviewBuilder", () => {
  const build = defaultPreviewBuilder();

  it("renders admin_command via ADMIN_COMMANDS[command].preview (reboot)", () => {
    const expected = (
      ADMIN_COMMANDS["reboot"] as {
        preview: (n: string, p: unknown) => string;
      }
    ).preview(HOME, {});
    const got = build("admin_command", {
      target_node: HOME,
      command: "reboot",
    });
    expect(got).toBe(expected);
  });

  it("renders admin_command via ADMIN_COMMANDS[command].preview (set-radio)", () => {
    const params = { freqMhz: 915, bwKhz: 125, sf: 9, cr: 5 };
    const expected = (
      ADMIN_COMMANDS["set-radio"] as {
        preview: (n: string, p: unknown) => string;
      }
    ).preview(HOME, params);
    const got = build("admin_command", {
      target_node: HOME,
      command: "set-radio",
      params,
    });
    expect(got).toBe(expected);
  });

  it("renders send_mesh_message as a compact transmit line", () => {
    expect(build("send_mesh_message", { target: "alice", text: "ack" })).toBe(
      'transmit "ack" to alice',
    );
  });

  it("returns a structural fallback for an unknown tool", () => {
    expect(build("frobnicate", { x: 1 })).toBe('frobnicate({"x":1})');
  });

  it("returns a structural fallback for an unknown admin command (does NOT throw)", () => {
    const got = build("admin_command", {
      target_node: HOME,
      command: "self-destruct",
    });
    expect(got).toContain("admin_command");
    expect(got).toContain("self-destruct");
    expect(got).toContain("unknown command");
  });

  it("does not crash on malformed input (defense-in-depth)", () => {
    expect(() => build("admin_command", null)).not.toThrow();
    expect(() => build("send_mesh_message", undefined)).not.toThrow();
    expect(() => build("anything", { circular: undefined })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// withConfirmation — gated approve / deny / pass-through / fail-closed
// ---------------------------------------------------------------------------

describe("withConfirmation", () => {
  const classifier = defaultClassifier({ homeNodeName: HOME });
  const previewBuilder = defaultPreviewBuilder();

  it("passes a non-gated call straight to the inner executor; confirmer not consulted", async () => {
    const { executor: inner, calls } = recordingExecutor("ok");
    const confirmerCalls: ConfirmationRequest[] = [];
    const confirmer: Confirmer = async (req) => {
      confirmerCalls.push(req);
      return { approved: true };
    };

    const wrapped = withConfirmation(inner, {
      confirmer,
      classifier,
      previewBuilder,
    });

    const result = await wrapped(
      "send_mesh_message",
      { target: "alice", text: "ack" },
      CTX_CONTACT,
    );

    expect(result.content).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("send_mesh_message");
    expect(confirmerCalls).toEqual([]);
  });

  it("approved gated call dispatches the inner, returns the inner's result verbatim", async () => {
    const { executor: inner, calls } = recordingExecutor("admin command=reboot tier=destructive dryRun=false via=home");
    const confirmer: Confirmer = async () => ({ approved: true });

    const wrapped = withConfirmation(inner, {
      confirmer,
      classifier,
      previewBuilder,
    });

    const result: ToolResult = await wrapped(
      "admin_command",
      { target_node: HOME, command: "reboot" },
      CTX_CONTACT,
    );

    expect(result.content.startsWith("error:")).toBe(false);
    expect(result.content).toContain("command=reboot");
    expect(calls).toHaveLength(1);
  });

  it("denied gated call returns error-shaped ToolResult with the reason, never touches the inner", async () => {
    const inner = throwingExecutor();
    const confirmer: Confirmer = async () => ({
      approved: false,
      reason: "operator declined",
    });

    const wrapped = withConfirmation(inner, {
      confirmer,
      classifier,
      previewBuilder,
    });

    const result = await wrapped(
      "admin_command",
      { target_node: HOME, command: "reboot" },
      CTX_CONTACT,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("operator declined");
  });

  it("denied gated call without a reason still produces a legible error string", async () => {
    const inner = throwingExecutor();
    const confirmer: Confirmer = async () => ({ approved: false });

    const wrapped = withConfirmation(inner, {
      confirmer,
      classifier,
      previewBuilder,
    });

    const result = await wrapped(
      "admin_command",
      { target_node: HOME, command: "reboot" },
      CTX_CONTACT,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("no reason provided");
  });

  it("fail-closed: a confirmer throw never dispatches the inner, routes to onError, returns an error-shaped result", async () => {
    const inner = throwingExecutor();
    const thrown = new Error("approval channel timed out");
    const confirmer: Confirmer = async () => {
      throw thrown;
    };
    const errors: unknown[] = [];

    const wrapped = withConfirmation(inner, {
      confirmer,
      classifier,
      previewBuilder,
      onError: (err) => errors.push(err),
    });

    const result = await wrapped(
      "admin_command",
      { target_node: HOME, command: "reboot" },
      CTX_CONTACT,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("approval channel timed out");
    expect(errors).toEqual([thrown]);
  });

  it("threads the right ConfirmationRequest into the confirmer (toolName, input, ctx, non-empty preview)", async () => {
    const { executor: inner } = recordingExecutor();
    const confirmerCalls: ConfirmationRequest[] = [];
    const confirmer: Confirmer = async (req) => {
      confirmerCalls.push(req);
      return { approved: true };
    };

    const wrapped = withConfirmation(inner, {
      confirmer,
      classifier,
      previewBuilder,
    });

    const input = { target_node: HOME, command: "reboot" };
    await wrapped("admin_command", input, CTX_CONTACT);

    expect(confirmerCalls).toHaveLength(1);
    const req = confirmerCalls[0];
    expect(req?.toolName).toBe("admin_command");
    expect(req?.input).toBe(input);
    expect(req?.ctx).toBe(CTX_CONTACT);
    expect((req?.preview ?? "").length).toBeGreaterThan(0);
    // The default preview is the registry's verbatim text.
    const expected = (
      ADMIN_COMMANDS["reboot"] as {
        preview: (n: string, p: unknown) => string;
      }
    ).preview(HOME, {});
    expect(req?.preview).toBe(expected);
  });

  it("a classifier throw is fail-closed too (defense-in-depth)", async () => {
    const inner = throwingExecutor();
    const errors: unknown[] = [];
    const broken: () => boolean = () => {
      throw new Error("policy bug");
    };

    const wrapped = withConfirmation(inner, {
      confirmer: async () => ({ approved: true }),
      classifier: () => broken(),
      previewBuilder,
      onError: (err) => errors.push(err),
    });

    const result = await wrapped(
      "admin_command",
      { target_node: HOME, command: "reboot" },
      CTX_CONTACT,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("policy bug");
    expect(errors).toHaveLength(1);
  });

  it("a previewBuilder throw is fail-closed too (defense-in-depth)", async () => {
    const inner = throwingExecutor();
    const errors: unknown[] = [];

    const wrapped = withConfirmation(inner, {
      confirmer: async () => ({ approved: true }),
      classifier,
      previewBuilder: () => {
        throw new Error("preview bug");
      },
      onError: (err) => errors.push(err),
    });

    const result = await wrapped(
      "admin_command",
      { target_node: HOME, command: "reboot" },
      CTX_CONTACT,
    );

    expect(result.content).toMatch(/^error: admin_command denied:/);
    expect(result.content).toContain("preview bug");
    expect(errors).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// LoggingPermissiveConfirmer — the M7 production default
// ---------------------------------------------------------------------------

describe("LoggingPermissiveConfirmer", () => {
  it("logs the request to the injected logger and auto-approves", async () => {
    const lines: string[] = [];
    const logger: ConfirmLogger = {
      info: (m) => lines.push(m),
    };
    const confirmer = new LoggingPermissiveConfirmer({ logger });

    const decision = await confirmer.confirm({
      toolName: "admin_command",
      input: { target_node: HOME, command: "reboot" },
      ctx: CTX_CONTACT,
      preview: "preview text",
    });

    expect(decision.approved).toBe(true);
    expect(lines).toHaveLength(1);
    // The log line carries the tool name, ctx kind, and preview text — the
    // minimum needed for an audit scrape to recover the gated call.
    const line = lines[0] ?? "";
    expect(line).toContain("admin_command");
    expect(line).toContain("contact");
    expect(line).toContain("preview text");
  });

  it("confirm is bound — destructured reference works without re-binding", async () => {
    const logger: ConfirmLogger = { info: () => {} };
    const confirmer = new LoggingPermissiveConfirmer({ logger });
    const { confirm } = confirmer;
    const decision = await confirm({
      toolName: "admin_command",
      input: { target_node: HOME, command: "reboot" },
      ctx: CTX_CONTACT,
      preview: "preview",
    });
    expect(decision.approved).toBe(true);
  });
});

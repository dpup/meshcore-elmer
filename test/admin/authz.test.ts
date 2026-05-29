/**
 * Unit tests for the §8.4 admin-channel authority gate (PRD §8.3 Layer 2,
 * §8.4, §8.6).
 *
 * Covers every `(kind × channelIdx × decryptVerified)` resolution for
 * {@link resolveTurnAuthority} and every `(turnAuthority × required)`
 * combination for {@link decide}, including the strict ordering
 * (autonomous cannot satisfy operator).
 */

import { describe, expect, it } from "vitest";

import { decide, resolveTurnAuthority } from "../../src/admin/authz.js";
import type { TurnContext } from "../../src/agent/session.js";

const ADMIN_CHANNEL = 3;

describe("resolveTurnAuthority — every (kind × channelIdx × decryptVerified)", () => {
  it("operator: channel kind, matching channelIdx, decryptVerified=true", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL,
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBe("operator");
  });

  it("undefined: channel kind, matching channelIdx, decryptVerified=false", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL,
      decryptVerified: false,
    };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBeUndefined();
  });

  it("undefined: channel kind, matching channelIdx, decryptVerified absent", () => {
    const ctx: TurnContext = { kind: "channel", channelIdx: ADMIN_CHANNEL };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBeUndefined();
  });

  it("undefined: channel kind, non-admin channelIdx, decryptVerified=true", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL + 1,
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBeUndefined();
  });

  it("autonomous: kind autonomous", () => {
    const ctx: TurnContext = { kind: "autonomous" };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBe("autonomous");
  });

  it("undefined: kind contact (a DM) — never operator (PRD §8.2)", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "abcdef",
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBeUndefined();
  });

  it("undefined: channel kind with no channelIdx (defensive)", () => {
    const ctx: TurnContext = { kind: "channel", decryptVerified: true };
    expect(resolveTurnAuthority(ctx, ADMIN_CHANNEL)).toBeUndefined();
  });

  it("fail-closed: adminChannelIdx undefined ⇒ operator authority NEVER granted", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL,
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, undefined)).toBeUndefined();
  });

  it("fail-closed: adminChannelIdx undefined still allows autonomous turns", () => {
    // Read-only / autonomous-permitted commands should still run on
    // scheduled checks even when the admin channel didn't resolve.
    const ctx: TurnContext = { kind: "autonomous" };
    expect(resolveTurnAuthority(ctx, undefined)).toBe("autonomous");
  });
});

describe("decide — every (turnAuthority × requiredAuthority)", () => {
  // ---- required: never -----------------------------------------------------
  it("never always rejects (operator turn)", () => {
    expect(decide("operator", "never")).toMatchObject({ kind: "reject" });
  });
  it("never always rejects (autonomous turn)", () => {
    expect(decide("autonomous", "never")).toMatchObject({ kind: "reject" });
  });
  it("never always rejects (no authority turn)", () => {
    expect(decide(undefined, "never")).toMatchObject({ kind: "reject" });
  });

  // ---- turn: undefined -----------------------------------------------------
  it("no authority rejects autonomous policy", () => {
    expect(decide(undefined, "autonomous")).toMatchObject({ kind: "reject" });
  });
  it("no authority rejects operator policy", () => {
    expect(decide(undefined, "operator")).toMatchObject({ kind: "reject" });
  });
  it("no authority rejects operator+confirm policy", () => {
    expect(decide(undefined, "operator+confirm")).toMatchObject({
      kind: "reject",
    });
  });

  // ---- required: autonomous ----------------------------------------------
  it("autonomous policy allowed by autonomous turn", () => {
    expect(decide("autonomous", "autonomous")).toEqual({ kind: "allow" });
  });
  it("autonomous policy allowed by operator turn (operator ⊃ autonomous)", () => {
    expect(decide("operator", "autonomous")).toEqual({ kind: "allow" });
  });

  // ---- required: operator -------------------------------------------------
  it("operator policy allowed by operator turn", () => {
    expect(decide("operator", "operator")).toEqual({ kind: "allow" });
  });
  it("operator policy REJECTS autonomous turn (autonomous cannot escalate)", () => {
    const res = decide("autonomous", "operator");
    expect(res.kind).toBe("reject");
    if (res.kind === "reject") {
      expect(res.reason).toMatch(/operator/i);
    }
  });

  // ---- required: operator+confirm ----------------------------------------
  it("operator+confirm policy routes operator turn through confirmation", () => {
    expect(decide("operator", "operator+confirm")).toEqual({ kind: "confirm" });
  });
  it("operator+confirm policy REJECTS autonomous turn (no operator to confirm with)", () => {
    const res = decide("autonomous", "operator+confirm");
    expect(res.kind).toBe("reject");
  });
});

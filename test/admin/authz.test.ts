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
const OPERATOR_A = "abc123def456";
const OPERATOR_B = "fedcba987654321001";

/** Default opts — no operators on the allowlist. */
function noOperators() {
  return { adminChannelIdx: ADMIN_CHANNEL, operatorPubkeys: [] };
}

/** Opts with an operator allowlist for DM-path tests. */
function withOperators() {
  return {
    adminChannelIdx: ADMIN_CHANNEL,
    operatorPubkeys: [OPERATOR_A, OPERATOR_B],
  };
}

describe("resolveTurnAuthority — admin-channel path", () => {
  it("operator: channel kind, matching channelIdx, decryptVerified=true", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL,
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, noOperators())).toEqual({
      authority: "operator",
      source: "admin-channel",
    });
  });

  it("undefined: channel kind, decryptVerified=false", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL,
      decryptVerified: false,
    };
    expect(resolveTurnAuthority(ctx, noOperators())).toEqual({
      authority: undefined,
      source: undefined,
    });
  });

  it("undefined: channel kind, non-admin channelIdx", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL + 1,
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, noOperators()).authority).toBeUndefined();
  });

  it("undefined: channel kind with no channelIdx", () => {
    const ctx: TurnContext = { kind: "channel", decryptVerified: true };
    expect(resolveTurnAuthority(ctx, noOperators()).authority).toBeUndefined();
  });

  it("fail-closed: adminChannelIdx undefined ⇒ admin-channel path closed", () => {
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL,
      decryptVerified: true,
    };
    expect(
      resolveTurnAuthority(ctx, { adminChannelIdx: undefined, operatorPubkeys: [] })
        .authority,
    ).toBeUndefined();
  });
});

describe("resolveTurnAuthority — operator-DM path (PRD §8.4 extended)", () => {
  it("operator: verified DM from a matching operator pubkey", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_A,
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, withOperators())).toEqual({
      authority: "operator",
      source: "operator-dm",
      matchedPubkey: OPERATOR_A,
    });
  });

  it("operator: sender is a hex prefix of an allowlisted full pubkey", () => {
    // The device-layer emits `sender` as a pubKeyPrefix; the allowlist may
    // contain the longer canonical key. Either-side prefix-matches — but
    // both sides must meet the 12-hex collision-resistance floor (see
    // MIN_OPERATOR_CONTACT_KEY_HEX in authz.ts). OPERATOR_B is 18 chars;
    // a 12-char sender prefix of it still satisfies the floor.
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "fedcba987654", // 12-char prefix of OPERATOR_B
      decryptVerified: true,
    };
    const resolved = resolveTurnAuthority(ctx, withOperators());
    expect(resolved.authority).toBe("operator");
    expect(resolved.matchedPubkey).toBe(OPERATOR_B);
  });

  it("undefined: sender shorter than the 12-hex floor (short-prefix attack)", () => {
    // A sender too short to carry collision-resistant identity is
    // rejected — even if its prefix would otherwise have matched an
    // allowlisted full key. Closes the bidirectional-prefix short-sender
    // attack surface.
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "abc1", // 4 chars — below the floor
      decryptVerified: true,
    };
    expect(
      resolveTurnAuthority(ctx, withOperators()).authority,
    ).toBeUndefined();
  });

  it("operator: allowlisted prefix matches a longer sender", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "abc123def456789aa",
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, withOperators()).authority).toBe(
      "operator",
    );
  });

  it("operator: case-insensitive match", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "ABC123DEF456",
      decryptVerified: true,
    };
    expect(resolveTurnAuthority(ctx, withOperators()).authority).toBe(
      "operator",
    );
  });

  it("undefined: DM from a non-allowlisted contact", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: "9999aaaa",
      decryptVerified: true,
    };
    expect(
      resolveTurnAuthority(ctx, withOperators()).authority,
    ).toBeUndefined();
  });

  it("undefined: unverified DM (even from allowlisted sender)", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_A,
      decryptVerified: false,
    };
    expect(
      resolveTurnAuthority(ctx, withOperators()).authority,
    ).toBeUndefined();
  });

  it("undefined: DM with no contactKey", () => {
    const ctx: TurnContext = { kind: "contact", decryptVerified: true };
    expect(
      resolveTurnAuthority(ctx, withOperators()).authority,
    ).toBeUndefined();
  });

  it("empty operator allowlist closes the DM path", () => {
    const ctx: TurnContext = {
      kind: "contact",
      contactKey: OPERATOR_A,
      decryptVerified: true,
    };
    expect(
      resolveTurnAuthority(ctx, noOperators()).authority,
    ).toBeUndefined();
  });

  it("operator on a NON-admin channel still has no authority on that turn", () => {
    // The pubkey allowlist authorizes operator status, but the venue
    // matters too — public-channel posts never carry operator authority.
    const ctx: TurnContext = {
      kind: "channel",
      channelIdx: ADMIN_CHANNEL + 1,
      decryptVerified: true,
    };
    expect(
      resolveTurnAuthority(ctx, withOperators()).authority,
    ).toBeUndefined();
  });
});

describe("resolveTurnAuthority — autonomous and degenerate paths", () => {
  it("autonomous: kind autonomous", () => {
    const ctx: TurnContext = { kind: "autonomous" };
    expect(resolveTurnAuthority(ctx, noOperators())).toEqual({
      authority: "autonomous",
      source: "autonomous",
    });
  });

  it("autonomous: adminChannelIdx undefined still allows autonomous turns", () => {
    const ctx: TurnContext = { kind: "autonomous" };
    expect(
      resolveTurnAuthority(ctx, {
        adminChannelIdx: undefined,
        operatorPubkeys: [],
      }).authority,
    ).toBe("autonomous");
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

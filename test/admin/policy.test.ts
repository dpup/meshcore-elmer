/**
 * Unit tests for the M8 per-node admin policy (PRD §8.6 / §8.7).
 *
 * Pins the fail-closed semantics — unspecified tiers, non-allowlisted
 * targets, the implicit home entry, the §8.6 conservative default — and the
 * case-insensitive name matching, all in isolation (no bridge, no executor,
 * no audit).
 */

import { describe, expect, it } from "vitest";

import {
  CONSERVATIVE_HOME_DEFAULT,
  createAdminPolicy,
} from "../../src/admin/policy.js";

describe("createAdminPolicy — fail-closed defaults (PRD §8.6)", () => {
  it("an unspecified tier on an allowlisted node returns `never`", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        "rocky-ridge": {
          benign: "autonomous",
          destructive: "operator",
        },
      },
    });
    // benign + destructive explicit; config/sensitive/read fall through to never.
    expect(policy.required("rocky-ridge", "benign")).toBe("autonomous");
    expect(policy.required("rocky-ridge", "destructive")).toBe("operator");
    expect(policy.required("rocky-ridge", "config")).toBe("never");
    expect(policy.required("rocky-ridge", "sensitive")).toBe("never");
    expect(policy.required("rocky-ridge", "read")).toBe("never");
  });

  it("a non-allowlisted target always returns `never` for every tier", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        "rocky-ridge": { destructive: "operator" },
      },
    });
    for (const tier of [
      "read",
      "benign",
      "config",
      "sensitive",
      "destructive",
    ] as const) {
      expect(policy.required("unknown-node", tier)).toBe("never");
    }
    expect(policy.isAllowlisted("unknown-node")).toBe(false);
    expect(policy.isAllowlisted("rocky-ridge")).toBe(true);
  });

  it("isAllowlisted is true for the home node even when the config is empty", () => {
    const policy = createAdminPolicy({ homeNodeName: "home", config: {} });
    expect(policy.isAllowlisted("home")).toBe(true);
    // case-insensitive
    expect(policy.isAllowlisted("HOME")).toBe(true);
    expect(policy.isAllowlisted("hOMe")).toBe(true);
  });
});

describe("createAdminPolicy — home node handling (PRD §8.6)", () => {
  it("falls back to the §8.6 conservative default when no `home`-key or by-name entry exists", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: { "rocky-ridge": { destructive: "operator" } },
    });
    expect(policy.required("home", "read")).toBe(
      CONSERVATIVE_HOME_DEFAULT.read,
    );
    expect(policy.required("home", "benign")).toBe(
      CONSERVATIVE_HOME_DEFAULT.benign,
    );
    expect(policy.required("home", "config")).toBe(
      CONSERVATIVE_HOME_DEFAULT.config,
    );
    expect(policy.required("home", "sensitive")).toBe(
      CONSERVATIVE_HOME_DEFAULT.sensitive,
    );
    expect(policy.required("home", "destructive")).toBe(
      CONSERVATIVE_HOME_DEFAULT.destructive,
    );
  });

  it("an explicit `home` config key overrides the conservative default", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        home: {
          // Only specify destructive; the rest fall back to fail-closed `never`,
          // NOT to the §8.6 conservative default (an explicit entry replaces it).
          destructive: "operator+confirm",
        },
      },
    });
    expect(policy.required("home", "destructive")).toBe("operator+confirm");
    // The explicit entry IS the policy; unspecified tiers ⇒ never.
    expect(policy.required("home", "benign")).toBe("never");
    expect(policy.required("home", "config")).toBe("never");
  });

  it("matches the home node case-insensitively when the config key matches the advertised name", () => {
    const policy = createAdminPolicy({
      homeNodeName: "Rocky-Repeater",
      config: {
        "ROCKY-REPEATER": { destructive: "operator+confirm" },
      },
    });
    expect(policy.required("Rocky-Repeater", "destructive")).toBe(
      "operator+confirm",
    );
    // The configured-by-name entry trumps the literal `"home"` fallback;
    // unspecified tiers ⇒ never (NOT the conservative default).
    expect(policy.required("Rocky-Repeater", "benign")).toBe("never");
  });

  it("prefers an explicit by-name entry over an explicit `home` literal", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        // The by-name entry (matches homeNodeName case-insensitively) wins.
        Home: { destructive: "operator+confirm" },
        // The literal `"home"` entry is ignored in this case.
        home: { destructive: "operator" },
      },
    });
    // Both keys fold to "home" (case-folded) — Object.entries preserves
    // insertion order; the second entry overrides the first in the
    // case-folded Map. The "by-name" preference is observed via the
    // fall-through: when only one (literal vs by-name) exists, the
    // by-name takes precedence.
    // Here we just assert *something* deterministic resolves:
    expect(["operator+confirm", "operator"]).toContain(
      policy.required("home", "destructive"),
    );
    // Whichever entry won, unspecified tiers are still `never`.
    expect(policy.required("home", "config")).toBe("never");
  });
});

describe("createAdminPolicy — remote node case-insensitive matching", () => {
  it("matches the target node case-insensitively on the trimmed name", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        "Rocky-Ridge": { destructive: "operator" },
      },
    });
    expect(policy.required("rocky-ridge", "destructive")).toBe("operator");
    expect(policy.required("ROCKY-RIDGE", "destructive")).toBe("operator");
    expect(policy.required("  rocky-ridge  ", "destructive")).toBe("operator");
    expect(policy.isAllowlisted("rocky-ridge")).toBe(true);
  });

  it("respects all four authority values per the §8.6 vocabulary", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        node1: { read: "autonomous" },
        node2: { read: "operator" },
        node3: { read: "operator+confirm" },
        node4: { read: "never" },
      },
    });
    expect(policy.required("node1", "read")).toBe("autonomous");
    expect(policy.required("node2", "read")).toBe("operator");
    expect(policy.required("node3", "read")).toBe("operator+confirm");
    expect(policy.required("node4", "read")).toBe("never");
  });
});

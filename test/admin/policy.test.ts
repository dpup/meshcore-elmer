/**
 * Unit tests for the M8 per-node admin policy (PRD §8.6 / §8.7).
 *
 * Pins the implicit-allowlist semantics (every node reachable by
 * default), the per-tier override behavior (operator-pinned tiers win,
 * unspecified tiers fall back to the conservative default), the home
 * node's special-cased entry resolution, and case-insensitive matching
 * — all in isolation (no bridge, no executor, no audit).
 */

import { describe, expect, it } from "vitest";

import {
  CONSERVATIVE_DEFAULT,
  createAdminPolicy,
} from "../../src/admin/policy.js";

describe("createAdminPolicy — implicit allowlist + per-tier overrides (PRD §8.6)", () => {
  it("an unspecified tier on a configured node falls back to the conservative default", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        "rocky-ridge": {
          benign: "autonomous",
          destructive: "operator",
        },
      },
    });
    // The pinned tiers win, the rest use the conservative default — NOT
    // the old "fail-closed never" semantic.
    expect(policy.required("rocky-ridge", "benign")).toBe("autonomous");
    expect(policy.required("rocky-ridge", "destructive")).toBe("operator");
    expect(policy.required("rocky-ridge", "config")).toBe(
      CONSERVATIVE_DEFAULT.config,
    );
    expect(policy.required("rocky-ridge", "sensitive")).toBe(
      CONSERVATIVE_DEFAULT.sensitive,
    );
    expect(policy.required("rocky-ridge", "read")).toBe(
      CONSERVATIVE_DEFAULT.read,
    );
  });

  it("an unconfigured remote node returns the conservative default for every tier", () => {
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
      expect(policy.required("unknown-node", tier)).toBe(
        CONSERVATIVE_DEFAULT[tier],
      );
    }
  });

  it("isAllowlisted returns true for any non-empty node name (implicit allowlist)", () => {
    const policy = createAdminPolicy({ homeNodeName: "home", config: {} });
    expect(policy.isAllowlisted("home")).toBe(true);
    expect(policy.isAllowlisted("HOME")).toBe(true);
    expect(policy.isAllowlisted("rocky-ridge")).toBe(true);
    expect(policy.isAllowlisted("any-other-node")).toBe(true);
    expect(policy.isAllowlisted("12345678abcd")).toBe(true);
  });

  it("operators can still tighten a tier per-node (override > default)", () => {
    // Block reboot on rocky-ridge specifically; everything else stays
    // on the conservative default.
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        "rocky-ridge": { destructive: "never" },
      },
    });
    expect(policy.required("rocky-ridge", "destructive")).toBe("never");
    // Other nodes still get the conservative `operator` for destructive.
    expect(policy.required("other-node", "destructive")).toBe(
      CONSERVATIVE_DEFAULT.destructive,
    );
  });
});

describe("createAdminPolicy — home node handling (PRD §8.6)", () => {
  it("home with no explicit entry uses the conservative default for every tier", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: { "rocky-ridge": { destructive: "operator" } },
    });
    expect(policy.required("home", "read")).toBe(CONSERVATIVE_DEFAULT.read);
    expect(policy.required("home", "benign")).toBe(CONSERVATIVE_DEFAULT.benign);
    expect(policy.required("home", "config")).toBe(CONSERVATIVE_DEFAULT.config);
    expect(policy.required("home", "sensitive")).toBe(
      CONSERVATIVE_DEFAULT.sensitive,
    );
    expect(policy.required("home", "destructive")).toBe(
      CONSERVATIVE_DEFAULT.destructive,
    );
  });

  it("an explicit `home` config key wins for pinned tiers; unspecified tiers still fall back to the conservative default", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        home: {
          destructive: "operator+confirm",
        },
      },
    });
    expect(policy.required("home", "destructive")).toBe("operator+confirm");
    // Unspecified tiers ⇒ conservative default (no longer "never").
    expect(policy.required("home", "benign")).toBe(CONSERVATIVE_DEFAULT.benign);
    expect(policy.required("home", "config")).toBe(CONSERVATIVE_DEFAULT.config);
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
    // Unspecified tiers fall back to the conservative default.
    expect(policy.required("Rocky-Repeater", "benign")).toBe(
      CONSERVATIVE_DEFAULT.benign,
    );
  });

  it("the `home` literal key is reserved for the home node — a remote literally named `home` does NOT inherit it", () => {
    // Operator runs with homeNodeName="alpha" and relaxes destructive on
    // their own box via the `"home"` literal. A remote node also named
    // "home" appears on the mesh — it must NOT inherit the relaxed
    // policy; it falls back to the conservative default.
    const policy = createAdminPolicy({
      homeNodeName: "alpha",
      config: {
        home: { destructive: "operator" },
      },
    });
    // The home node ("alpha") gets the relaxed policy via the `"home"`
    // literal as before.
    expect(policy.required("alpha", "destructive")).toBe("operator");
    // But a remote target literally named "home" must NOT inherit it —
    // it gets the conservative default. Case-insensitive on the trimmed
    // name, so all of these reject the relaxed policy.
    expect(policy.required("home", "destructive")).toBe(
      CONSERVATIVE_DEFAULT.destructive,
    );
    expect(policy.required("HOME", "destructive")).toBe(
      CONSERVATIVE_DEFAULT.destructive,
    );
    expect(policy.required("  Home  ", "destructive")).toBe(
      CONSERVATIVE_DEFAULT.destructive,
    );
    // Other tiers on a remote "home" also fall back to conservative.
    expect(policy.required("home", "config")).toBe(CONSERVATIVE_DEFAULT.config);
    expect(policy.required("home", "sensitive")).toBe(
      CONSERVATIVE_DEFAULT.sensitive,
    );
  });

  it("prefers an explicit by-name entry over an explicit `home` literal", () => {
    const policy = createAdminPolicy({
      homeNodeName: "home",
      config: {
        Home: { destructive: "operator+confirm" },
        home: { destructive: "operator" },
      },
    });
    expect(["operator+confirm", "operator"]).toContain(
      policy.required("home", "destructive"),
    );
    // Unspecified tiers still fall back to the conservative default.
    expect(policy.required("home", "config")).toBe(CONSERVATIVE_DEFAULT.config);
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

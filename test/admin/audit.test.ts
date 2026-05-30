/**
 * Unit tests for the §8.7 durable audit sink — every outcome records, secret
 * commands redact `params` and `resultSummary`, and `ts` comes from the
 * injected clock (never `Date.now()`).
 */

import { describe, expect, it } from "vitest";
import { SimClock } from "@dpup/meshcore-sim";

import { createAudit, REDACTED_MARKER } from "../../src/admin/audit.js";
import type { AdminAuditRecord } from "../../src/admin/audit.js";

describe("createAudit — basic recording (PRD §8.7)", () => {
  it("records each call with ts from the injected clock", () => {
    const clock = new SimClock();
    const sink: AdminAuditRecord[] = [];
    const audit = createAudit({ sink: (rec) => sink.push(rec), clock });

    // Stamp at t=0
    audit.record(makeRecord({ command: "reboot" }));

    // Advance and stamp again at t=1500
    clock.advance(1500);
    audit.record(makeRecord({ command: "advert" }));

    expect(sink).toHaveLength(2);
    expect(sink[0]?.ts).toBe(0);
    expect(sink[1]?.ts).toBe(1500);
  });

  it("records every gate outcome (allow, confirm-approved, confirm-denied, rejected)", () => {
    const clock = new SimClock();
    const sink: AdminAuditRecord[] = [];
    const audit = createAudit({ sink: (rec) => sink.push(rec), clock });

    audit.record(makeRecord({ decision: "allow", outcome: "executed" }));
    audit.record(
      makeRecord({ decision: "confirm-approved", outcome: "executed" }),
    );
    audit.record(
      makeRecord({
        decision: "confirm-denied",
        outcome: "denied",
        rejectReason: "operator declined",
      }),
    );
    audit.record(
      makeRecord({
        decision: "rejected",
        outcome: "rejected",
        rejectReason: "policy says never",
      }),
    );

    expect(sink.map((r) => r.decision)).toEqual([
      "allow",
      "confirm-approved",
      "confirm-denied",
      "rejected",
    ]);
    expect(sink.map((r) => r.outcome)).toEqual([
      "executed",
      "executed",
      "denied",
      "rejected",
    ]);
  });
});

describe("createAudit — secret-command redaction (PRD §8.5)", () => {
  it("redacts params for set-admin-password (secret:true) but leaves other fields", () => {
    const clock = new SimClock();
    const sink: AdminAuditRecord[] = [];
    const audit = createAudit({ sink: (rec) => sink.push(rec), clock });

    const rec = makeRecord({
      command: "set-admin-password",
      params: { password: "hunter2" },
      resultSummary: "admin command=set-admin-password tier=sensitive",
    });
    audit.record(rec);

    expect(sink).toHaveLength(1);
    const written = sink[0];
    expect(written?.params).toBe(REDACTED_MARKER);
    expect(written?.resultSummary).toBe(REDACTED_MARKER);
    // Non-redacted fields survive intact.
    expect(written?.command).toBe("set-admin-password");
    expect(written?.targetNode).toBe("rocky-ridge");
  });

  it("does not redact non-secret commands (e.g. reboot)", () => {
    const clock = new SimClock();
    const sink: AdminAuditRecord[] = [];
    const audit = createAudit({ sink: (rec) => sink.push(rec), clock });

    audit.record(
      makeRecord({
        command: "reboot",
        params: { foo: "bar" }, // not a secret command — preserved verbatim
        resultSummary: "admin command=reboot tier=destructive dryRun=false via=home",
      }),
    );

    const written = sink[0];
    expect(written?.params).toEqual({ foo: "bar" });
    expect(written?.resultSummary).toMatch(/^admin command=reboot /);
  });

  it("does not invent fields — undefined params/resultSummary stay undefined for secret commands", () => {
    const clock = new SimClock();
    const sink: AdminAuditRecord[] = [];
    const audit = createAudit({ sink: (rec) => sink.push(rec), clock });

    audit.record(
      makeRecord({
        command: "set-admin-password",
        params: undefined,
        resultSummary: undefined,
      }),
    );

    const written = sink[0];
    expect(written?.params).toBeUndefined();
    expect(written?.resultSummary).toBeUndefined();
  });

  it("does not mutate the input record", () => {
    const clock = new SimClock();
    const sink: AdminAuditRecord[] = [];
    const audit = createAudit({ sink: (rec) => sink.push(rec), clock });

    const original = makeRecord({
      command: "set-admin-password",
      params: { password: "hunter2" },
    });
    const beforeParams = original.params;
    audit.record(original);
    // Caller's record was not mutated — the audit sink wrote a shallow copy.
    expect(original.params).toBe(beforeParams);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRecord(overrides: Partial<AdminAuditRecord>): AdminAuditRecord {
  return {
    ts: 0,
    targetNode: "rocky-ridge",
    command: "reboot",
    tier: "destructive",
    turnAuthority: "operator",
    authoritySource: "admin-channel",
    requiredAuthority: "operator",
    decision: "allow",
    trigger: { kind: "channel", channelIdx: 3, decryptVerified: true },
    outcome: "executed",
    ...overrides,
  };
}

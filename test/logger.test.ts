/**
 * Unit tests for the bridge-side logger — pins the text and JSON
 * output shapes that operators and downstream log aggregators rely on.
 *
 * Both modes are deterministic-by-clock (SimClock-style fixed `now`)
 * and sink-injected (array push) so every test asserts on exact
 * emitted strings. The `outcome` field's special placement in text
 * mode (`name k=v → outcome`) is exercised against the recurring
 * shapes the production call sites emit: `window`, `tool`, `turn`,
 * `ambient`, `inbound`, `audit`.
 */

import { describe, expect, it } from "vitest";

import { createLogger } from "../src/logger.js";
import type { Logger, LogFields } from "../src/logger.js";

/** Fixed-time clock: epoch 1748793600000 → 2025-06-01T16:00:00.000Z. */
const FIXED_NOW = 1_748_793_600_000;
const FIXED_ISO = "2025-06-01T16:00:00.000Z";

function makeRecorder(): {
  lines: string[];
  sink: (line: string) => void;
} {
  const lines: string[] = [];
  return { lines, sink: (line) => lines.push(line) };
}

function makeLogger(
  format: "text" | "json",
): { logger: Logger; lines: string[] } {
  const { sink, lines } = makeRecorder();
  const logger = createLogger({
    format,
    sink,
    clock: { now: () => FIXED_NOW },
  });
  return { logger, lines };
}

describe("createLogger — text mode", () => {
  it("info: ISO timestamp + source + message", () => {
    const { logger, lines } = makeLogger("text");
    logger.info("bridge running");
    expect(lines).toEqual([`${FIXED_ISO} meshcore-elmer: bridge running`]);
  });

  it("warn: prefixes WARNING after the source label", () => {
    const { logger, lines } = makeLogger("text");
    logger.warn("admin channel secret mismatch on slot #7");
    expect(lines).toEqual([
      `${FIXED_ISO} meshcore-elmer: WARNING admin channel secret mismatch on slot #7`,
    ]);
  });

  it("error: prefixes ERROR and appends ': <detail>' when cause is supplied", () => {
    const { logger, lines } = makeLogger("text");
    logger.error("supervisor turn error", new Error("network down"));
    expect(lines).toEqual([
      `${FIXED_ISO} meshcore-elmer: ERROR supervisor turn error: network down`,
    ]);
  });

  it("error: omits the trailing detail when no cause is given", () => {
    const { logger, lines } = makeLogger("text");
    logger.error("bridge error (turn or ingestion)");
    expect(lines).toEqual([
      `${FIXED_ISO} meshcore-elmer: ERROR bridge error (turn or ingestion)`,
    ]);
  });

  it("event: name + key=value pairs; `outcome` moves to a → postfix", () => {
    const { logger, lines } = makeLogger("text");
    logger.event("window", {
      thread: "channel:0",
      events: 1,
      outcome: "turn",
    });
    expect(lines).toEqual([
      `${FIXED_ISO} meshcore-elmer: window thread=channel:0 events=1 → turn`,
    ]);
  });

  it("event: omits undefined fields entirely (priority=true only when priority is truthy)", () => {
    const { logger, lines } = makeLogger("text");
    const fields: LogFields = {
      thread: "channel:5",
      events: 3,
      priority: undefined,
      outcome: "turn",
    };
    logger.event("window", fields);
    expect(lines[0]).not.toContain("priority");
    expect(lines[0]).toBe(
      `${FIXED_ISO} meshcore-elmer: window thread=channel:5 events=3 → turn`,
    );
  });

  it("event: JSON-quotes string values that contain whitespace or quotes", () => {
    const { logger, lines } = makeLogger("text");
    logger.event("inbound", {
      kind: "channel",
      at: FIXED_NOW,
      from: "alice",
      text: 'Hi there! "test"',
    });
    expect(lines[0]).toContain(`text="Hi there! \\"test\\""`);
    expect(lines[0]).toContain(`from=alice`); // no whitespace → no quoting
  });

  it("event: renders the empty-string field as \"\" (not bare = sign)", () => {
    const { logger, lines } = makeLogger("text");
    logger.event("tool", { name: "send_mesh_message", text: "", outcome: "ok" });
    expect(lines[0]).toContain('text=""');
  });

  it("audit: prefixes with the meshcore-elmer-audit source channel", () => {
    const { logger, lines } = makeLogger("text");
    logger.audit({
      command: "reboot",
      tier: "destructive",
      outcome: "executed",
    });
    expect(lines).toEqual([
      `${FIXED_ISO} meshcore-elmer-audit: ` +
        `{"command":"reboot","tier":"destructive","outcome":"executed"}`,
    ]);
  });
});

describe("createLogger — JSON mode", () => {
  it("info: { ts, source, level: 'info', msg }", () => {
    const { logger, lines } = makeLogger("json");
    logger.info("bridge running");
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: FIXED_ISO,
      source: "meshcore-elmer",
      level: "info",
      msg: "bridge running",
    });
  });

  it("warn: level set to 'warn'", () => {
    const { logger, lines } = makeLogger("json");
    logger.warn("admin channel secret mismatch");
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      level: "warn",
      msg: "admin channel secret mismatch",
    });
  });

  it("error: adds `err` field with the cause's message", () => {
    const { logger, lines } = makeLogger("json");
    logger.error("supervisor turn error", new Error("network down"));
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: FIXED_ISO,
      source: "meshcore-elmer",
      level: "error",
      msg: "supervisor turn error",
      err: "network down",
    });
  });

  it("error: stringifies a non-Error throw", () => {
    const { logger, lines } = makeLogger("json");
    logger.error("unexpected", "some-string-thrown");
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      err: "some-string-thrown",
    });
  });

  it("event: { ts, source, level: 'info', event: name, ...fields }", () => {
    const { logger, lines } = makeLogger("json");
    logger.event("window", {
      thread: "channel:0",
      events: 1,
      outcome: "turn",
    });
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: FIXED_ISO,
      source: "meshcore-elmer",
      level: "info",
      event: "window",
      thread: "channel:0",
      events: 1,
      outcome: "turn",
    });
  });

  it("event: skips undefined fields cleanly", () => {
    const { logger, lines } = makeLogger("json");
    logger.event("window", {
      thread: "channel:0",
      events: 1,
      priority: undefined,
      outcome: "turn",
    });
    const parsed = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    expect("priority" in parsed).toBe(false);
  });

  it("audit: source = meshcore-elmer-audit; record fields are top-level", () => {
    const { logger, lines } = makeLogger("json");
    logger.audit({
      command: "reboot",
      tier: "destructive",
      outcome: "executed",
    });
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: FIXED_ISO,
      source: "meshcore-elmer-audit",
      level: "info",
      command: "reboot",
      tier: "destructive",
      outcome: "executed",
    });
  });

  it("every line is a single valid JSON object", () => {
    const { logger, lines } = makeLogger("json");
    logger.info("a");
    logger.warn("b");
    logger.error("c", new Error("oops"));
    logger.event("window", { thread: "channel:0", events: 2, outcome: "turn" });
    logger.audit({ command: "advert" });
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(lines.length).toBe(5);
  });
});

describe("createLogger — clock + source overrides", () => {
  it("uses the injected clock for the timestamp on every line", () => {
    const { lines, sink } = makeRecorder();
    let t = 1_000;
    const logger = createLogger({
      format: "json",
      sink,
      clock: { now: () => t },
    });
    logger.info("first");
    t = 5_000;
    logger.info("second");
    const a = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    const b = JSON.parse(lines[1] ?? "") as Record<string, unknown>;
    expect(a.ts).toBe(new Date(1_000).toISOString());
    expect(b.ts).toBe(new Date(5_000).toISOString());
  });

  it("honors a custom `source` for the runtime channel (audit channel is fixed)", () => {
    const { lines, sink } = makeRecorder();
    const logger = createLogger({
      format: "text",
      sink,
      clock: { now: () => FIXED_NOW },
      source: "elmer-staging",
    });
    logger.info("hi");
    logger.audit({ k: "v" });
    expect(lines[0]).toContain("elmer-staging: hi");
    expect(lines[1]).toContain("meshcore-elmer-audit:");
  });
});

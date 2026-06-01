/**
 * Unit tests for {@link loadConfig} — env → validated {@link ElmerConfig}
 * (PRD §9.1). Each case calls `loadConfig(fakeEnv)` with a synthetic environment,
 * never the real `process.env`. The focus is the validation contract: the
 * required fields, the JSON-shaped `mcp.args`/`mcp.env`/`adminPolicy`, the model
 * default, and actionable errors. Mirrors the sibling `@dpup/meshcore-mcp`'s
 * `test/config.test.ts`.
 */

import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "../src/config.js";

/** The minimal env that produces a valid config. */
const baseEnv = {
  ANTHROPIC_API_KEY: "sk-ant-test",
  ELMER_MCP_COMMAND: "meshcore-mcp",
  ELMER_ADMIN_CHANNEL: "ops",
} as const;

/** A copy of {@link baseEnv} with one required var removed. */
function without(key: keyof typeof baseEnv): Record<string, string> {
  const env: Record<string, string> = { ...baseEnv };
  delete env[key];
  return env;
}

describe("loadConfig", () => {
  describe("required fields", () => {
    it("loads a minimal valid config with sensible defaults", () => {
      const config = loadConfig({ ...baseEnv });
      expect(config.anthropicApiKey).toBe("sk-ant-test");
      expect(config.adminChannel).toBe("ops");
      expect(config.model).toBe("claude-sonnet-4-6");
      expect(config.mcp).toEqual({
        command: "meshcore-mcp",
        args: [],
        env: {},
      });
      expect(config.adminPolicy).toEqual({});
      expect(config.agentId).toBeUndefined();
      expect(config.environmentId).toBeUndefined();
      expect(config.sessionId).toBeUndefined();
    });

    it("rejects a missing ANTHROPIC_API_KEY with an actionable message", () => {
      const env = without("ANTHROPIC_API_KEY");
      expect(() => loadConfig(env)).toThrow(ConfigError);
      try {
        loadConfig(env);
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as ConfigError).message).toContain("ANTHROPIC_API_KEY");
      }
    });

    it("rejects a missing ELMER_MCP_COMMAND", () => {
      expect(() => loadConfig(without("ELMER_MCP_COMMAND"))).toThrow(
        /ELMER_MCP_COMMAND/,
      );
    });

    it("defaults ELMER_ADMIN_CHANNEL to 'elmer-admin' when absent", () => {
      const cfg = loadConfig(without("ELMER_ADMIN_CHANNEL"));
      expect(cfg.adminChannel).toBe("elmer-admin");
    });

    it("rejects a malformed ELMER_ADMIN_CHANNEL_SECRET (not 32 hex chars)", () => {
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_ADMIN_CHANNEL_SECRET: "not-hex" }),
      ).toThrow(/ELMER_ADMIN_CHANNEL_SECRET/);
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_ADMIN_CHANNEL_SECRET: "abcdef" }),
      ).toThrow(/ELMER_ADMIN_CHANNEL_SECRET/);
    });

    it("accepts a 32-hex-char ELMER_ADMIN_CHANNEL_SECRET", () => {
      const cfg = loadConfig({
        ...baseEnv,
        ELMER_ADMIN_CHANNEL_SECRET: "0123456789abcdef0123456789ABCDEF",
      });
      expect(cfg.adminChannelSecret).toBe(
        "0123456789abcdef0123456789ABCDEF",
      );
    });

    it("ELMER_AUTO_CREATE_ADMIN_CHANNEL parses as boolean (off by default)", () => {
      expect(loadConfig(baseEnv).autoCreateAdminChannel).toBe(false);
      expect(
        loadConfig({ ...baseEnv, ELMER_AUTO_CREATE_ADMIN_CHANNEL: "true" })
          .autoCreateAdminChannel,
      ).toBe(true);
      expect(
        loadConfig({ ...baseEnv, ELMER_AUTO_CREATE_ADMIN_CHANNEL: "yes" })
          .autoCreateAdminChannel,
      ).toBe(true);
    });

    it("treats a whitespace-only required var as absent", () => {
      expect(() => loadConfig({ ...baseEnv, ANTHROPIC_API_KEY: "   " })).toThrow(
        ConfigError,
      );
    });
  });

  describe("the mcp subprocess launch spec", () => {
    it("parses ELMER_MCP_ARGS / ELMER_MCP_ENV as JSON", () => {
      const config = loadConfig({
        ...baseEnv,
        ELMER_MCP_ARGS: JSON.stringify(["--flag", "value"]),
        ELMER_MCP_ENV: JSON.stringify({ MESHCORE_HOST: "100.64.0.1" }),
      });
      expect(config.mcp.args).toEqual(["--flag", "value"]);
      expect(config.mcp.env).toEqual({ MESHCORE_HOST: "100.64.0.1" });
    });

    it("rejects malformed ELMER_MCP_ARGS with an actionable message", () => {
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_MCP_ARGS: "not json" }),
      ).toThrow(/ELMER_MCP_ARGS/);
    });

    it("rejects a non-array ELMER_MCP_ARGS", () => {
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_MCP_ARGS: JSON.stringify({ a: 1 }) }),
      ).toThrow(/ELMER_MCP_ARGS/);
    });

    it("rejects a non-string-valued ELMER_MCP_ENV", () => {
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_MCP_ENV: JSON.stringify({ X: 1 }) }),
      ).toThrow(/ELMER_MCP_ENV/);
    });
  });

  describe("the model and bootstrap ids", () => {
    it("honors an explicit ELMER_MODEL override", () => {
      const config = loadConfig({ ...baseEnv, ELMER_MODEL: "claude-opus-4-7" });
      expect(config.model).toBe("claude-opus-4-7");
    });

    it("carries the bootstrap ids when present", () => {
      const config = loadConfig({
        ...baseEnv,
        ELMER_AGENT_ID: "agent_123",
        ELMER_ENVIRONMENT_ID: "env_456",
        ELMER_SESSION_ID: "sess_789",
      });
      expect(config.agentId).toBe("agent_123");
      expect(config.environmentId).toBe("env_456");
      expect(config.sessionId).toBe("sess_789");
    });
  });

  describe("the admin policy table", () => {
    it("parses a per-node tier→authority policy", () => {
      const policy = {
        "rocky-ridge": {
          benign: "autonomous",
          config: "operator+confirm",
          destructive: "operator",
          sensitive: "never",
        },
      };
      const config = loadConfig({
        ...baseEnv,
        ELMER_ADMIN_POLICY: JSON.stringify(policy),
      });
      expect(config.adminPolicy).toEqual(policy);
    });

    it("rejects an unknown authority value", () => {
      const config = JSON.stringify({ "rocky-ridge": { config: "superuser" } });
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_ADMIN_POLICY: config }),
      ).toThrow(/ELMER_ADMIN_POLICY/);
    });

    it("rejects an unknown risk tier", () => {
      const config = JSON.stringify({ "rocky-ridge": { nuclear: "operator" } });
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_ADMIN_POLICY: config }),
      ).toThrow(/ELMER_ADMIN_POLICY/);
    });

    it("rejects malformed ELMER_ADMIN_POLICY JSON", () => {
      expect(() =>
        loadConfig({ ...baseEnv, ELMER_ADMIN_POLICY: "{not json" }),
      ).toThrow(/ELMER_ADMIN_POLICY/);
    });
  });

  describe("the passive buffer tunables", () => {
    it("defaults to a 15 min ceiling and 30 event cap when env vars are absent", () => {
      const cfg = loadConfig({ ...baseEnv });
      expect(cfg.passiveBuffer.ceilingMs).toBe(15 * 60_000);
      expect(cfg.passiveBuffer.maxCount).toBe(30);
    });

    it("honors a custom ELMER_PASSIVE_BUFFER_MS positive integer", () => {
      const cfg = loadConfig({
        ...baseEnv,
        ELMER_PASSIVE_BUFFER_MS: "600000",
      });
      expect(cfg.passiveBuffer.ceilingMs).toBe(600_000);
    });

    it("honors a custom ELMER_PASSIVE_BUFFER_MAX_COUNT positive integer", () => {
      const cfg = loadConfig({
        ...baseEnv,
        ELMER_PASSIVE_BUFFER_MAX_COUNT: "50",
      });
      expect(cfg.passiveBuffer.maxCount).toBe(50);
    });

    it("rejects non-positive / non-integer / non-finite ELMER_PASSIVE_BUFFER_MS", () => {
      for (const bad of ["0", "-1", "abc", "1.5", "NaN"]) {
        expect(() =>
          loadConfig({ ...baseEnv, ELMER_PASSIVE_BUFFER_MS: bad }),
        ).toThrow(/ELMER_PASSIVE_BUFFER_MS/);
      }
    });

    it("rejects non-positive / non-integer ELMER_PASSIVE_BUFFER_MAX_COUNT", () => {
      for (const bad of ["0", "-5", "abc", "2.5"]) {
        expect(() =>
          loadConfig({ ...baseEnv, ELMER_PASSIVE_BUFFER_MAX_COUNT: bad }),
        ).toThrow(/ELMER_PASSIVE_BUFFER_MAX_COUNT/);
      }
    });
  });

  describe("log format", () => {
    it("defaults to 'text' when ELMER_LOG_FORMAT is absent", () => {
      const cfg = loadConfig({ ...baseEnv });
      expect(cfg.logFormat).toBe("text");
    });

    it("accepts 'text' and 'json' (case-insensitive)", () => {
      expect(loadConfig({ ...baseEnv, ELMER_LOG_FORMAT: "text" }).logFormat).toBe(
        "text",
      );
      expect(loadConfig({ ...baseEnv, ELMER_LOG_FORMAT: "json" }).logFormat).toBe(
        "json",
      );
      expect(loadConfig({ ...baseEnv, ELMER_LOG_FORMAT: "JSON" }).logFormat).toBe(
        "json",
      );
      expect(
        loadConfig({ ...baseEnv, ELMER_LOG_FORMAT: "  Text " }).logFormat,
      ).toBe("text");
    });

    it("rejects an unknown ELMER_LOG_FORMAT value", () => {
      for (const bad of ["jsonl", "yaml", "structured", "false"]) {
        expect(() =>
          loadConfig({ ...baseEnv, ELMER_LOG_FORMAT: bad }),
        ).toThrow(/ELMER_LOG_FORMAT/);
      }
    });
  });
});

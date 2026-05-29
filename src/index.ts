/**
 * meshcore-elmer entrypoint — the policy / conversation bridge between a MeshCore
 * radio network (reached through `@dpup/meshcore-mcp`) and a Claude Managed
 * Agents session (PRD §1, §3).
 *
 * M0 keeps this **deliberately thin**: load and validate the {@link ElmerConfig}
 * (fail fast with a legible {@link ConfigError} to stderr), then construct the
 * production MCP client over a `meshcore-mcp` **stdio subprocess** from
 * `config.mcp.{command,args,env}` and connect it. The bridge proper — ingestion
 * (M1), the agent session (M2), the tool facade / policy / admin gate (M3–M8) —
 * is built in later milestones and wires onto this connected client and the
 * injected `SystemClock`.
 *
 * The `SystemClock` is imported from `@dpup/meshcore-mcp` (the same `Clock`
 * contract the device layer uses) so that every later time-domain component
 * takes its time from one injected clock — never `Date.now()` (plan §4, §5).
 */

import { SystemClock } from "@dpup/meshcore-mcp";
import type { Clock } from "@dpup/meshcore-mcp";

import { ConfigError, loadConfig } from "./config.js";
import { MeshcoreMcpClient } from "./meshcore/mcp-client.js";

/**
 * Boot the bridge: load config, connect the device layer. Returns the connected
 * MCP client and the injected clock so later milestones can build on top; M0
 * does no further work.
 */
export async function main(): Promise<{ mcp: MeshcoreMcpClient; clock: Clock }> {
  const config = loadConfig();
  const clock: Clock = new SystemClock();

  const mcp = MeshcoreMcpClient.subprocess(config.mcp);
  await mcp.connect();

  return { mcp, clock };
}

// Run when invoked directly (not when imported, e.g. by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    if (err instanceof ConfigError) {
      process.stderr.write(`config error: ${err.message}\n`);
    } else {
      const detail = err instanceof Error ? err.stack ?? err.message : String(err);
      process.stderr.write(`fatal: ${detail}\n`);
    }
    process.exitCode = 1;
  });
}

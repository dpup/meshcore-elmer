/**
 * Live subprocess smoke test for the **production** transport path (plan §7
 * "Subprocess transport").
 *
 * The stdio path is load-bearing for production, so it is implemented for real
 * ({@link MeshcoreMcpClient.subprocess} → `StdioClientTransport` spawning the
 * `meshcore-mcp` binary). But it cannot run in CI without a device / a configured
 * `meshcore-mcp` install, so — like a live-integration test — it is **skipped by
 * default** and only runs when the environment names a real device transport.
 *
 * Enable it by setting `MESHCORE_HOST` (the home node's tailnet IP/host); the
 * subprocess is launched with `ELMER_MCP_COMMAND` (default `"meshcore-mcp"`),
 * `ELMER_MCP_ARGS` (a JSON string-array, default `[]` — matches the
 * `src/config.ts` parsing so a `.env.local` that uses e.g. `bunx
 * @dpup/meshcore-mcp` works here too), and `MESHCORE_HOST`/`MESHCORE_PORT`
 * forwarded into its environment. The assertions mirror the in-process M0
 * test: `survey_mesh` and `get_node_health` round-trip.
 */

import { afterAll, describe, expect, it } from "vitest";

import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";

const host = process.env.MESHCORE_HOST;
// Gate the whole suite on a configured device, analogous to an API-key-gated
// live test (plan §8): no host ⇒ skipped, never failing CI.
const describeLive = host !== undefined && host.trim() !== "" ? describe : describe.skip;

describeLive("MeshcoreMcpClient over a meshcore-mcp subprocess (live)", () => {
  let client: MeshcoreMcpClient | undefined;

  afterAll(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
  });

  it("connects to a spawned meshcore-mcp and round-trips the read tools", async () => {
    const env: Record<string, string> = {
      MESHCORE_HOST: host as string,
    };
    if (process.env.MESHCORE_PORT !== undefined) {
      env.MESHCORE_PORT = process.env.MESHCORE_PORT;
    }

    // Match the production `src/config.ts` parsing: ELMER_MCP_ARGS is a JSON
    // string-array. Default to `[]` so a globally-installed `meshcore-mcp`
    // binary still works without it.
    const argsRaw = process.env.ELMER_MCP_ARGS;
    let args: string[] = [];
    if (argsRaw !== undefined && argsRaw.trim() !== "") {
      const parsed: unknown = JSON.parse(argsRaw);
      if (
        !Array.isArray(parsed) ||
        !parsed.every((s): s is string => typeof s === "string")
      ) {
        throw new Error("ELMER_MCP_ARGS must be a JSON array of strings");
      }
      args = parsed;
    }

    const mcp = MeshcoreMcpClient.subprocess({
      command: process.env.ELMER_MCP_COMMAND ?? "meshcore-mcp",
      args,
      env,
    });
    await mcp.connect();
    client = mcp;

    const survey = await mcp.surveyMesh();
    expect(survey.home).toBeDefined();

    const health = await mcp.getNodeHealth();
    expect(health.kind).toBe("home");
  });
});

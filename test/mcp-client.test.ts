/**
 * M0 acceptance test — the bridge's {@link MeshcoreMcpClient} round-trips
 * `survey_mesh` and `get_node_health` against a **real** `@dpup/meshcore-mcp`
 * server over the in-process sim path (plan §7 "M0 — Done when"; PRD §3).
 *
 * This genuinely exercises the device layer — `makeSimServer` stands up the same
 * `createServer({ service })` server the production subprocess runs, backed by a
 * seeded `@dpup/meshcore-sim` world over an `InMemoryTransport` — not a mock. The
 * only thing swapped versus production is the transport, which is exactly the
 * seam M0 exists to prove (plan §4): the bridge code under test is identical.
 *
 * Assertions are on observable results, not internals, and tolerate the sim
 * returning a node id in place of a display name (plan §7).
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  contact,
  defineWorld,
  node,
} from "@dpup/meshcore-sim";

import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/** The seeded world: a home node and two contacts reachable over the mesh. */
function seededWorld() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice"), node("bob")],
    contacts: [contact("Alice", "alice"), contact("Bob", "bob")],
  });
}

describe("MeshcoreMcpClient over the in-process sim path (M0)", () => {
  let harness: SimServer | undefined;
  let client: MeshcoreMcpClient | undefined;

  afterEach(async () => {
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (harness !== undefined) {
      await harness.cleanup();
      harness = undefined;
    }
  });

  /** Build the sim-backed stack and a connected bridge MCP client over it. */
  async function connectClient(): Promise<MeshcoreMcpClient> {
    harness = await makeSimServer({ world: seededWorld() });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;
    return mcp;
  }

  it("surveyMesh() returns the seeded home node and at least one contact", async () => {
    const mcp = await connectClient();

    const survey = await mcp.surveyMesh();

    // A home node is present (assert on presence, not display-name casing — the
    // sim may surface the node id rather than the configured name; plan §7).
    expect(survey.home).toBeDefined();
    expect(typeof survey.home.name).toBe("string");
    expect(survey.home.name.length).toBeGreaterThan(0);

    // The seeded roster yields at least one contact.
    expect(Array.isArray(survey.contacts)).toBe(true);
    expect(survey.contacts.length).toBeGreaterThanOrEqual(1);
  });

  it("getNodeHealth() with no arg returns a home snapshot (kind === 'home')", async () => {
    const mcp = await connectClient();

    const health = await mcp.getNodeHealth();

    expect(health.kind).toBe("home");
  });
});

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
import type { TrafficEvent } from "@dpup/meshcore-mcp";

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

/**
 * Regression: the live-traffic dedupe set is FIFO-capped at
 * `SEEN_TRAFFIC_IDS_CAPACITY` (5000) so a long-running bridge does not leak
 * memory. Feed many more events than the cap through the `subscribeTraffic`
 * pull seam and assert the internal dedupe map's size is exactly the cap —
 * the eviction is the load-bearing invariant.
 */
describe("MeshcoreMcpClient live-traffic dedupe FIFO eviction", () => {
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

  it("caps the seenTrafficIds set at 5000 entries after folding 6000 events", async () => {
    harness = await makeSimServer({
      world: defineWorld({
        homeNodeId: "home",
        nodes: [node("home"), node("alice")],
      }),
    });
    const mcp = new MeshcoreMcpClient(harness.clientTransport);
    await mcp.connect();
    client = mcp;

    // Build 6000 unique events; the seed pull folds them all in one batch.
    const events: TrafficEvent[] = Array.from({ length: 6_000 }, (_, i) => ({
      id: `evt-${i}`,
      at: i + 1,
      kind: "contact" as const,
      decryptVerified: true,
      sender: "alice",
      text: `m${i}`,
    }));

    let pulled = false;
    const pull = async (): Promise<TrafficEvent[]> => {
      if (pulled) return [];
      pulled = true;
      return events;
    };

    const subscription = await mcp.subscribeTraffic(
      () => {
        // The seed pull folds without emitting; subsequent pulls return [].
      },
      undefined,
      pull,
    );
    await harness.flush();

    // The Set is private; reach in via a structural cast to assert the cap.
    // This is intentionally tight: the invariant is that size is exactly the
    // cap (5000) after folding 6000 unique ids, not just <= cap.
    const internal = mcp as unknown as {
      seenTrafficIds: Map<string, null>;
    };
    expect(internal.seenTrafficIds.size).toBe(5_000);

    // FIFO semantics: the oldest 1000 ids are evicted; the newest 5000 remain.
    expect(internal.seenTrafficIds.has("evt-0")).toBe(false);
    expect(internal.seenTrafficIds.has("evt-999")).toBe(false);
    expect(internal.seenTrafficIds.has("evt-1000")).toBe(true);
    expect(internal.seenTrafficIds.has("evt-5999")).toBe(true);

    await subscription.close();
  });
});

/**
 * M1 regression test — the **subscribe-window ordering race** in
 * {@link MeshcoreMcpClient.subscribeTraffic} (PRD §4.1; the "never silently drop
 * an inbound message" invariant of the ingestion layer).
 *
 * ### The defect this pins
 *
 * notify-then-pull seeds the cursor/dedupe state at subscribe time by pulling the
 * current buffer and marking those ids **seen without emitting** (so the startup
 * backlog isn't replayed). If that seeding pull runs *after* the notification
 * handler is installed and the resource is subscribed, it can race a
 * notification-driven pull on the internal pump: a brand-new event arriving in
 * the subscribe→seed window is captured by *both* the seed snapshot and the
 * notification pull, and — because the seed only marks-seen — the notification
 * pull finds the id already seen and **skips it**, silently dropping an inbound
 * message. Whether it drops depends on which of two concurrent pulls resolves
 * first, so it's nondeterministic in the wild.
 *
 * The fix orders the seed **before** subscribing (the server pushes no
 * `resources/updated` until a subscription exists, so the seed cannot race
 * anything), then enqueues one initial pull to capture any event from the
 * seed→subscribe gap — every emit thereafter serialized on the pump and deduped
 * by `id`.
 *
 * ### Why this test is deterministic (not a timing-hope)
 *
 * It drives the exact micro-ordering through the `subscribeTraffic` internal
 * `pull` seam rather than hoping a real race triggers, modelling reality
 * faithfully:
 *
 * - the backlog event `B` is in the device buffer from the start;
 * - the brand-new event `E` enters the buffer the instant the resource
 *   subscription completes (the subscribe→seed window the real bug needs) — the
 *   injected pull reflects `E` only after `subscribeResource` has resolved, and a
 *   real server-side `resources/updated` is fired at that same instant.
 *
 * Under the **old** ordering the seed pull runs *after* `subscribeResource`, so
 * its snapshot already contains `E`, and the concurrently-enqueued
 * notification-driven pull finds `E.id` already seen and skips it — `E` is
 * silently dropped (the bug), depending only on which pull resolves first. Under
 * the **fix** the seed runs *before* `subscribeResource`, so `E` is not yet in
 * the buffer and the seed folds only `B`; the post-subscribe initial pull then
 * surfaces `E` exactly once. The assertions are pure observable outcomes: `E`
 * emitted exactly once, backlog `B` never emitted.
 */

import { afterEach, describe, expect, it } from "vitest";
import { defineWorld, node } from "@dpup/meshcore-sim";
import type { TrafficEvent } from "@dpup/meshcore-mcp";

import { MeshcoreMcpClient } from "../src/meshcore/mcp-client.js";
import type { TrafficSubscription } from "../src/meshcore/mcp-client.js";
import { makeSimServer } from "./helpers/sim-server.js";
import type { SimServer } from "./helpers/sim-server.js";

/** The canonical live-traffic uri the server pushes updates for. */
const TRAFFIC_LIVE_URI = "meshcore://traffic/live";

/** A minimal world — this test drives traffic through the injected pull, not the sim timeline. */
function world() {
  return defineWorld({
    homeNodeId: "home",
    nodes: [node("home"), node("alice")],
  });
}

/** A pre-existing backlog event present at subscribe time — must be folded as "seen", never emitted. */
const BACKLOG: TrafficEvent = {
  id: "evt-1",
  at: 1_000,
  kind: "contact",
  decryptVerified: true,
  sender: "alice",
  text: "earlier — before we subscribed",
};

/** A brand-new event arriving in the subscribe window — must be emitted exactly once. */
const NEW_EVENT: TrafficEvent = {
  id: "evt-2",
  at: 2_000,
  kind: "contact",
  decryptVerified: true,
  sender: "alice",
  text: "live — never drop me",
};

describe("subscribeTraffic subscribe-window ordering (regression)", () => {
  let harness: SimServer | undefined;
  let client: MeshcoreMcpClient | undefined;
  let subscription: TrafficSubscription | undefined;

  afterEach(async () => {
    if (subscription !== undefined) {
      await subscription.close();
      subscription = undefined;
    }
    if (client !== undefined) {
      await client.close();
      client = undefined;
    }
    if (harness !== undefined) {
      await harness.cleanup();
      harness = undefined;
    }
  });

  it("emits a new event arriving in the subscribe window exactly once, and never replays the backlog", async () => {
    harness = await makeSimServer({ world: world() });

    // Model E's arrival precisely at subscribe time: wrap the client transport's
    // send so the instant the bridge issues `resources/subscribe`, E enters the
    // buffer and one real server-side resources/updated fires for the live uri.
    // This is the subscribe→seed window the bug needs — and it is the single
    // fact that distinguishes the orderings: under the old code the seed pull
    // runs *after* this (so its snapshot has E), under the fix the seed runs
    // *before* this (so its snapshot has only B).
    let subscribed = false;
    const transport = harness.clientTransport;
    const realSend = transport.send.bind(transport);
    transport.send = async (message, options) => {
      await realSend(message, options);
      if (
        !subscribed &&
        typeof message === "object" &&
        message !== null &&
        "method" in message &&
        message.method === "resources/subscribe"
      ) {
        subscribed = true;
        // E is now buffered at the device, and the server pushes its update.
        await harness!.server.server.sendResourceUpdated({ uri: TRAFFIC_LIVE_URI });
      }
    };

    const mcp = new MeshcoreMcpClient(transport);
    await mcp.connect();
    client = mcp;

    const emitted: TrafficEvent[] = [];
    const errors: unknown[] = [];

    // The injected pull models the device buffer: B from the start, plus E once
    // the subscription has been established (the wrapped send above). The seed's
    // classification of E therefore depends entirely on whether the seed runs
    // before or after `resources/subscribe` — which is exactly the fix.
    const pull = async (): Promise<TrafficEvent[]> =>
      subscribed ? [BACKLOG, NEW_EVENT] : [BACKLOG];

    subscription = await mcp.subscribeTraffic(
      (events) => {
        emitted.push(...events);
      },
      (err) => {
        errors.push(err);
      },
      pull,
    );

    // Let the notification handler, the pump, and any enqueued pulls fully drain.
    await harness.flush();

    const emittedIds = emitted.map((e) => e.id);

    // The core invariant: the brand-new event is delivered to the listener
    // exactly once — never dropped (the old-ordering bug), never doubled.
    expect(emittedIds.filter((id) => id === NEW_EVENT.id)).toEqual([NEW_EVENT.id]);

    // The pre-existing backlog event is folded as "seen" at seed time and never
    // replayed to the listener.
    expect(emittedIds).not.toContain(BACKLOG.id);

    // No pull/listener failures leaked.
    expect(errors).toEqual([]);
  });
});

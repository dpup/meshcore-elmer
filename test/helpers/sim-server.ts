/**
 * The reusable full-stack offline harness — the centre of gravity for every M0+
 * test (plan §1, §4; PRD §3). It wires the whole seam in one process, no
 * hardware, no sockets, in virtual time:
 *
 * ```
 * MeshcoreMcpClient ⟷ InMemoryTransport ⟷ McpServer(createServer({ service }))
 *                        → MeshService → MeshCoreClient → SimConnection → world+SimClock
 * ```
 *
 * Seeded from the proven foundation spike (`/tmp/elmer-spike/spike.ts`) and
 * styled after the sibling `@dpup/meshcore-mcp`'s own `test/helpers/sim-server.ts`.
 *
 * A test builds a world (+ optional scenario), calls {@link makeSimServer}, then
 * constructs the bridge's {@link MeshcoreMcpClient} against the returned
 * **client-side transport** — exactly as production constructs it against a
 * `StdioClientTransport`, so the bridge code under test is identical on both
 * paths (plan §4). Assert on the **tool result** through the wrapper, never on
 * server / sim internals.
 *
 * ### autoSync timing
 *
 * Inherited from the sibling harness: under `autoSync`, the `MeshCoreClient`
 * drains queued messages on **microtasks after `clock.advance()` returns**. So
 * advancing in one big jump collapses every event's `at` stamp onto that far
 * instant. {@link SimServer.advance} steps the virtual clock in fine increments
 * with a bounded microtask flush between each, so each event is stamped near its
 * own fire time and traffic delivery settles deterministically before
 * assertions. M0 does not exercise live traffic, but M1 will, and the harness is
 * built once.
 */

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MeshCoreClient } from "@dpup/meshcore-ts";
import { SimClock, SimConnection, toMillis } from "@dpup/meshcore-sim";
import type { MeshWorld, Scenario } from "@dpup/meshcore-sim";
import {
  InMemoryCredentialStore,
  MeshService,
  createServer,
} from "@dpup/meshcore-mcp";

/** Options for {@link makeSimServer}. */
export interface MakeSimServerOptions {
  /** The simulated world (built with `defineWorld`). */
  world: MeshWorld;
  /** An optional timeline driving live traffic / node-state changes (M1+). */
  scenario?: Scenario;
  /** An optional pre-built clock; one is created if omitted. */
  clock?: SimClock;
}

/** The wired full stack plus teardown, returned by {@link makeSimServer}. */
export interface SimServer {
  /**
   * The **client-side** in-memory transport, already connected to the server. A
   * test hands this to `new MeshcoreMcpClient(transport)` — the same shape the
   * production stdio transport satisfies — then calls `.connect()`.
   */
  clientTransport: Transport;
  /** The `McpServer` under test (the real `@dpup/meshcore-mcp` server). */
  server: McpServer;
  /** The device-facing core the server's tools call. */
  service: MeshService;
  /** The virtual clock the whole stack shares; `advance()` it to drive time. */
  clock: SimClock;
  /** The simulated connection backing the `MeshCoreClient`. */
  sim: SimConnection;
  /** The `MeshCoreClient` driven by the sim. */
  meshClient: MeshCoreClient;
  /**
   * Advance the virtual clock by `by` (a `Duration`), stepping in fine
   * increments with a bounded microtask flush between each so `autoSync` traffic
   * settles and each event is stamped near its own fire time.
   */
  advance(by: string | number): Promise<void>;
  /** Flush the microtask queue (the client's async drain chain). */
  flush(times?: number): Promise<void>;
  /** Close the server and stop the service. */
  cleanup(): Promise<void>;
}

/**
 * Flush the microtask queue enough times for the client's drain chain to fully
 * settle. The `MeshCoreClient` drain is async and re-entrant, spanning many
 * microtask turns; a generous bounded loop drains it deterministically without
 * touching real time.
 */
async function flushMicrotasks(times = 64): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

/**
 * Build the full sim-backed `meshcore-mcp` stack, connect the server side of an
 * in-memory transport pair, and return the client side (plus the world handles)
 * so a test can construct the bridge's MCP client against it.
 *
 * @example
 * ```ts
 * const h = await makeSimServer({ world });
 * const mcp = new MeshcoreMcpClient(h.clientTransport);
 * await mcp.connect();
 * const survey = await mcp.surveyMesh();
 * await mcp.close();
 * await h.cleanup();
 * ```
 */
export async function makeSimServer(
  opts: MakeSimServerOptions,
): Promise<SimServer> {
  const clock = opts.clock ?? new SimClock();
  const sim = new SimConnection({
    world: opts.world,
    clock,
    scenario: opts.scenario,
  });
  const meshClient = new MeshCoreClient(sim.asConnection(), { autoSync: true });
  // v0.1.2 requires a credentialStore on MeshService — use the process-local
  // store the package ships for this exact purpose (no I/O, fresh per test).
  const service = new MeshService(meshClient, clock, {
    credentialStore: new InMemoryCredentialStore(),
  });
  await service.start();

  const server = createServer({ service });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  /** Fine-step advance: 250ms slices keep each event near its own fire time. */
  async function advance(by: string | number): Promise<void> {
    const totalMs = toMillis(by);
    const step = 250;
    let elapsed = 0;
    while (elapsed < totalMs) {
      const slice = Math.min(step, totalMs - elapsed);
      clock.advance(slice);
      elapsed += slice;
      await flushMicrotasks();
    }
    // A final flush in case totalMs was zero or an exact multiple settled late.
    await flushMicrotasks();
  }

  async function cleanup(): Promise<void> {
    await server.close();
    await service.stop();
  }

  return {
    clientTransport,
    server,
    service,
    clock,
    sim,
    meshClient,
    advance,
    flush: flushMicrotasks,
    cleanup,
  };
}

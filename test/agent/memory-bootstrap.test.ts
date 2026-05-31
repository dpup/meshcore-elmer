/**
 * Unit tests for the memory-related bootstrap helpers shipped with the
 * "persistent working memory" feature (docs/plans/2026-05-31-memory.md):
 *
 * - `ensureMemoryStore` — create-or-retrieve, same id-precedence shape as
 *   the existing `ensureAgent` / `ensureEnvironment` / `ensureSession`
 *   helpers.
 * - `buildAutonomousUserMessage` — toggle for the supervisor's narrow
 *   stale-watch sweep clause.
 *
 * Live-API behavior (actual mint vs retrieve) is covered by the smoke
 * test; this file pins the surface shape against a tiny fake client.
 */

import { describe, expect, it } from "vitest";

import { ensureMemoryStore } from "../../src/agent/bootstrap.js";
import {
  DEFAULT_USER_MESSAGE,
  STALE_WATCH_SWEEP_CLAUSE,
  buildAutonomousUserMessage,
} from "../../src/supervisor.js";

interface FakeStore {
  id: string;
  name: string;
  description?: string;
}

/**
 * Narrow fake of the Anthropic SDK surface `ensureMemoryStore` actually
 * touches: `beta.memoryStores.create` and `beta.memoryStores.retrieve`.
 * Casts to `Anthropic` at the boundary — same `as unknown as` pattern
 * the other bootstrap tests use.
 */
function makeFakeClient(initial: { stores: FakeStore[] }) {
  const created: FakeStore[] = [];
  const client = {
    beta: {
      memoryStores: {
        create: async (params: { name: string; description?: string }) => {
          const store: FakeStore = {
            id: `memstore_minted_${initial.stores.length + created.length}`,
            name: params.name,
            ...(params.description !== undefined
              ? { description: params.description }
              : {}),
          };
          created.push(store);
          return store;
        },
        retrieve: async (id: string) => {
          const found = initial.stores.find((s) => s.id === id);
          if (found === undefined) {
            throw new Error(`fake: no store ${id}`);
          }
          return found;
        },
      },
    },
  };
  return {
    client: client as unknown as import("@anthropic-ai/sdk").default,
    created,
  };
}

describe("ensureMemoryStore", () => {
  it("retrieves an existing store when memoryStoreId is set (no mint)", async () => {
    const { client, created } = makeFakeClient({
      stores: [
        {
          id: "memstore_existing",
          name: "meshcore-elmer-memory",
        },
      ],
    });
    const id = await ensureMemoryStore(client, {
      memoryStoreId: "memstore_existing",
    });
    expect(id).toBe("memstore_existing");
    expect(created).toHaveLength(0);
  });

  it("mints a fresh store when memoryStoreId is undefined", async () => {
    const { client, created } = makeFakeClient({ stores: [] });
    const id = await ensureMemoryStore(client, {});
    expect(id).toMatch(/^memstore_minted_/);
    expect(created).toHaveLength(1);
    expect(created[0]?.name).toBe("meshcore-elmer-memory");
    // The mint description carries the "/episodes/" pointer so the agent
    // sees it in the auto-injected mount summary line.
    expect(created[0]?.description ?? "").toMatch(/episodes/);
  });
});

describe("buildAutonomousUserMessage", () => {
  it("returns the bare periodic-check sentence when memory is disabled", () => {
    const msg = buildAutonomousUserMessage({ memoryEnabled: false });
    expect(msg).toBe(DEFAULT_USER_MESSAGE);
    expect(msg).not.toContain("watch");
  });

  it("appends the stale-watch sweep clause when memory is enabled", () => {
    const msg = buildAutonomousUserMessage({ memoryEnabled: true });
    expect(msg.startsWith(DEFAULT_USER_MESSAGE)).toBe(true);
    expect(msg).toContain(STALE_WATCH_SWEEP_CLAUSE.trim());
    // The sweep is deliberately scoped: only watches, only active, only
    // older than 14 days. Pin the scope so a future "broaden the sweep"
    // diff has to remove these assertions explicitly.
    expect(msg).toMatch(/watch/);
    expect(msg).toMatch(/status:\s*active/);
    expect(msg).toMatch(/14 days/);
  });
});

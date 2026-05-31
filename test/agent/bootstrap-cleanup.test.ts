/**
 * Unit tests for {@link cleanupOrphans} — the dev-side helper that archives
 * Managed Agents resources left over from previous bridge runs.
 *
 * Drives the function against a hand-rolled fake Anthropic client (the same
 * structural-subset pattern `managed-session.test.ts` uses) so the assertions
 * pin behavior, not network traffic.
 */

import { describe, expect, it } from "vitest";

import { cleanupOrphans } from "../../src/agent/bootstrap.js";

/**
 * Each member of the registry doubles as both the typed return shape and a
 * convenient handle to assert against. Tests construct minimal fixtures
 * (`id` + the filter fields the function reads) so we don't have to model
 * the whole SDK surface.
 */
interface FakeAgent {
  id: string;
  name: string;
  archived_at: string | null;
}
interface FakeEnvironment {
  id: string;
  name: string;
  archived_at: string | null;
}
interface FakeSession {
  id: string;
  agent: { id: string };
  archived_at: string | null;
}
interface FakeMemoryStore {
  id: string;
  name: string;
  archived_at: string | null;
}

/**
 * Build a fake structurally compatible with the (narrow) slice of the
 * Anthropic client `cleanupOrphans` actually touches. Returns the client +
 * mutator helpers + the archived-id sets the assertions inspect.
 */
function makeFakeClient(initial: {
  agents: FakeAgent[];
  environments: FakeEnvironment[];
  sessions: FakeSession[];
  memoryStores?: FakeMemoryStore[];
}) {
  const archived = {
    agents: new Set<string>(),
    environments: new Set<string>(),
    sessions: new Set<string>(),
    memoryStores: new Set<string>(),
  };
  const client = {
    beta: {
      agents: {
        list: () => {
          // The SDK's list returns an async-iterable page collection; for the
          // function under test, a plain async iterator is structurally fine.
          return (async function* () {
            for (const a of initial.agents) yield a;
          })();
        },
        archive: async (id: string) => {
          archived.agents.add(id);
        },
      },
      environments: {
        list: () => {
          return (async function* () {
            for (const e of initial.environments) yield e;
          })();
        },
        archive: async (id: string) => {
          archived.environments.add(id);
        },
      },
      sessions: {
        list: () => {
          return (async function* () {
            for (const s of initial.sessions) yield s;
          })();
        },
        archive: async (id: string) => {
          archived.sessions.add(id);
        },
      },
      memoryStores: {
        list: () => {
          return (async function* () {
            for (const m of initial.memoryStores ?? []) yield m;
          })();
        },
        archive: async (id: string) => {
          archived.memoryStores.add(id);
        },
      },
    },
  };
  // Cast: the function takes a real `Anthropic`. Our fake satisfies the
  // narrow subset it actually reads — same shape the production code goes
  // through. A one-line `as unknown as` documented here is fine.
  return { client: client as unknown as import("@anthropic-ai/sdk").default, archived };
}

describe("cleanupOrphans", () => {
  const keep = {
    agentId: "agent_keep",
    environmentId: "env_keep",
    sessionId: "sesn_keep",
  };

  it("archives elmer-named agents that aren't the keeper", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
        { id: "agent_orphan1", name: "meshcore-elmer", archived_at: null },
        { id: "agent_orphan2", name: "meshcore-elmer", archived_at: null },
      ],
      environments: [],
      sessions: [],
    });
    const counts = await cleanupOrphans(client, keep);
    expect(counts.agents).toBe(2);
    expect(archived.agents).toEqual(new Set(["agent_orphan1", "agent_orphan2"]));
  });

  it("does NOT archive agents whose name doesn't match", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
        { id: "agent_other", name: "some-other-app", archived_at: null },
      ],
      environments: [],
      sessions: [],
    });
    const counts = await cleanupOrphans(client, keep);
    expect(counts.agents).toBe(0);
    expect(archived.agents.size).toBe(0);
  });

  it("does NOT re-archive already-archived agents", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
        { id: "agent_old", name: "meshcore-elmer", archived_at: "2026-05-29T00:00:00Z" },
      ],
      environments: [],
      sessions: [],
    });
    const counts = await cleanupOrphans(client, keep);
    expect(counts.agents).toBe(0);
    expect(archived.agents.size).toBe(0);
  });

  it("archives elmer environments that aren't the keeper, filtered by name", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
      ],
      environments: [
        { id: "env_keep", name: "meshcore-elmer-env", archived_at: null },
        { id: "env_orphan", name: "meshcore-elmer-env", archived_at: null },
        { id: "env_unrelated", name: "other-app-env", archived_at: null },
      ],
      sessions: [],
    });
    const counts = await cleanupOrphans(client, keep);
    expect(counts.environments).toBe(1);
    expect(archived.environments).toEqual(new Set(["env_orphan"]));
  });

  it("archives sessions whose agent is an elmer agent, excluding the keeper", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
        { id: "agent_orphan", name: "meshcore-elmer", archived_at: null },
      ],
      environments: [],
      sessions: [
        { id: "sesn_keep", agent: { id: "agent_keep" }, archived_at: null },
        { id: "sesn_old", agent: { id: "agent_orphan" }, archived_at: null },
        { id: "sesn_stale_on_keep", agent: { id: "agent_keep" }, archived_at: null },
        // A session on an unrelated agent — must be left alone.
        { id: "sesn_unrelated", agent: { id: "agent_other_app" }, archived_at: null },
      ],
    });
    const counts = await cleanupOrphans(client, keep);
    expect(counts.sessions).toBe(2);
    expect(archived.sessions).toEqual(new Set(["sesn_old", "sesn_stale_on_keep"]));
  });

  it("archives elmer-named memory stores that aren't the keeper (only when keep.memoryStoreId is set)", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
      ],
      environments: [
        { id: "env_keep", name: "meshcore-elmer-env", archived_at: null },
      ],
      sessions: [
        { id: "sesn_keep", agent: { id: "agent_keep" }, archived_at: null },
      ],
      memoryStores: [
        {
          id: "memstore_keep",
          name: "meshcore-elmer-memory",
          archived_at: null,
        },
        {
          id: "memstore_orphan1",
          name: "meshcore-elmer-memory",
          archived_at: null,
        },
        {
          id: "memstore_orphan2",
          name: "meshcore-elmer-memory",
          archived_at: null,
        },
        {
          id: "memstore_unrelated",
          name: "some-other-app",
          archived_at: null,
        },
        {
          id: "memstore_already_archived",
          name: "meshcore-elmer-memory",
          archived_at: "2026-05-01T00:00:00Z",
        },
      ],
    });
    const counts = await cleanupOrphans(client, {
      ...keep,
      memoryStoreId: "memstore_keep",
    });
    expect(counts.memoryStores).toBe(2);
    expect(archived.memoryStores).toEqual(
      new Set(["memstore_orphan1", "memstore_orphan2"]),
    );
  });

  it("does NOT touch any memory store when keep.memoryStoreId is undefined (memory disabled)", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
      ],
      environments: [
        { id: "env_keep", name: "meshcore-elmer-env", archived_at: null },
      ],
      sessions: [
        { id: "sesn_keep", agent: { id: "agent_keep" }, archived_at: null },
      ],
      memoryStores: [
        {
          id: "memstore_other_run",
          name: "meshcore-elmer-memory",
          archived_at: null,
        },
      ],
    });
    // memoryStoreId is OMITTED on `keep` — memory is disabled in this run.
    // The fence keeps us from archiving stores that may belong to a
    // sibling run that has memory enabled.
    const counts = await cleanupOrphans(client, keep);
    expect(counts.memoryStores).toBe(0);
    expect(archived.memoryStores.size).toBe(0);
  });

  it("returns zero counts and archives nothing when there are no orphans", async () => {
    const { client, archived } = makeFakeClient({
      agents: [
        { id: "agent_keep", name: "meshcore-elmer", archived_at: null },
      ],
      environments: [
        { id: "env_keep", name: "meshcore-elmer-env", archived_at: null },
      ],
      sessions: [
        { id: "sesn_keep", agent: { id: "agent_keep" }, archived_at: null },
      ],
    });
    const counts = await cleanupOrphans(client, keep);
    expect(counts).toEqual({
      agents: 0,
      environments: 0,
      sessions: 0,
      memoryStores: 0,
    });
    expect(archived.agents.size).toBe(0);
    expect(archived.environments.size).toBe(0);
    expect(archived.sessions.size).toBe(0);
  });
});

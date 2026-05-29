# AGENTS.md

Guidance for AI agents (and humans) working on **meshcore-elmer**. Keep this
current when architecture or conventions change.

## What this is

meshcore-elmer is the **policy and conversation bridge** between a MeshCore radio
network and a **Claude Managed Agents** session. It owns no devices and hosts no
model: it reaches the mesh **only** through [`@dpup/meshcore-mcp`](https://github.com/dpup/meshcore-mcp)
(the *device layer*, consumed as a local MCP server) and drives the *reasoning
core* (Anthropic-hosted) behind one `AgentSession` seam. Its whole job is the gap
between those two contracts: deciding **when to think** (the coalescer, on a
clock) and enforcing **what may happen** (the admin-channel gate, in code) —
neither of which either contract does for it.

Companion projects, by the same author — keep all consistent in stack, style,
and tone:

- [`@dpup/meshcore-ts`](https://github.com/dpup/meshcore-ts) — the typed device
  client.
- [`@dpup/meshcore-sim`](https://github.com/dpup/meshcore-sim) — the deterministic
  simulator we test against (dev dependency; never shipped).
- [`@dpup/meshcore-mcp`](https://github.com/dpup/meshcore-mcp) — the device-layer
  MCP server: a runtime dependency (consumed over MCP) **and** a build-time type
  import (`TrafficEvent`, `RiskTier`, `ADMIN_COMMANDS`, the `Clock`/`SystemClock`
  contract — never redeclared here).

See `docs/plans/` for the PRD (v0.8) and the execution plan (the authoritative
milestone sequence, M0–M9).

## The two contracts (read this first)

The bridge is wedged between two contracts it does **not** own.

**Below — `@dpup/meshcore-mcp`, over MCP.** The bridge is an MCP `Client`. In
production it spawns the `meshcore-mcp` binary and speaks `StdioClientTransport`;
in tests it links to an in-process `createServer({ service })` over
`InMemoryTransport`. The transport is **injected** into `MeshcoreMcpClient`, so
nothing above it knows which wiring it got — the load-bearing seam the offline
test strategy hangs on (plan §4).

**Above — Claude Managed Agents** via `@anthropic-ai/sdk`, quarantined behind the
`AgentSession` seam (a scripted fake drives offline tests; the real adapter lands
at M2).

**The full-stack offline test seam** exercises the device contract in one
process, no hardware, in virtual time:

```
MeshcoreMcpClient ⟷ InMemoryTransport ⟷ McpServer[@dpup/meshcore-mcp]
                      → MeshService → MeshCoreClient → SimConnection → world+SimClock
```

Assert on the **tool result** through the wrapper, never on server / sim
internals. That is the centre of gravity (`test/helpers/sim-server.ts`).

## Layout (target — built incrementally per the milestones)

```
src/
  index.ts               entrypoint: loadConfig → subprocess MeshcoreMcpClient + SystemClock (thin at M0)
  config.ts              env → validated ElmerConfig (PRD §9.1); legible ConfigError, fail-fast
  meshcore/
    mcp-client.ts        transport-injected MCP client of meshcore-mcp (subprocess | in-process)
    filter.ts            relevance filter — fixed rules, no LLM (M1)
    eventlog.ts          rolling TrafficEvent log with provenance (M1)
    coalescer.ts         per-thread debounce/coalescing on the injected Clock (M5)
  agent/                 AgentSession seam + Managed Agents adapter + tool facade (M2, M3)
  admin/                 admin-channel gate + per-node policy + tier classification (M8)
  bridge.ts              inbound/outbound orchestration (M4)
  supervisor.ts          scheduled check-ins on the injected Clock (M6)
test/
  helpers/sim-server.ts  sim world → MeshCoreClient → createServer → InMemoryTransport (the harness)
  helpers/fake-session.ts scripted AgentSession for deterministic policy tests (M2)
```

## Commands

```sh
bun install
bun run typecheck   # tsc --noEmit (strict, src + test)
bun run lint        # eslint (incl. the no-Date.now()/no-global-setTimeout rule in src/)
bun run test        # vitest run
bun run build       # tsc -p tsconfig.build.json -> dist/
bun run dev         # run the entrypoint over bun (bun src/index.ts)
```

**Use bun ≥ 1.2** (`engines.bun` + `moat.yaml` pin it).

## Conventions

- **ESM-only, Node ≥ 20.** `module`/`moduleResolution: NodeNext`; `.js` import
  extensions; `verbatimModuleSyntax` on — split type-only imports/exports.
- **strict + `noUncheckedIndexedAccess`.** Guard indexed reads.
- **Injected clock — never `Date.now()` in `src/`.** Take time from the `Clock`
  imported from `@dpup/meshcore-mcp` (`SystemClock` in prod, `SimClock` in tests).
  This is lint-enforced, not just documented, because it is what makes the
  time-domain conversation policy testable in virtual time (plan §4/§5/§6).
- **Don't redeclare device shapes.** Import `TrafficEvent`, `RiskTier`,
  `ADMIN_COMMANDS`, etc. from `@dpup/meshcore-mcp`.
- **Secrets are the device layer's.** Node passwords and channel keys ride
  opaquely through `ElmerConfig.mcp.env`; the bridge and the agent never read
  them.
- **Tests assert on results, not internals.** The sim-server (and, from M2, the
  fake-session) helpers are the centre of gravity.

## Don't-regress list

1. **Transport injection** — `MeshcoreMcpClient` takes a `Transport`; the sim and
   subprocess paths differ only in which transport. Nothing above it branches on
   the wiring.
2. **No `Date.now()` / global `setTimeout`** in `src/` — use the injected `Clock`.
   The lint rule guards this.
3. **No building ahead of the current milestone** — unused methods are not
   pre-stubbed; they land in their milestone with their test.
4. **Authz fails closed** (from M8): unknown command, unresolved admin channel,
   or unspecified tier ⇒ reject / no authority.
5. **Assert app-visible behavior**, never sim/server internals.

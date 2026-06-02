# AGENTS.md

Guidance for AI agents (and humans) working on **meshcore-elmer**. Keep this
current when architecture or conventions change.

## What this is

meshcore-elmer is the **policy and conversation bridge** between a MeshCore radio
network and a **Claude Managed Agents** session. It owns no devices and hosts no
model: it reaches the mesh **only** through [`@dpup/meshcore-mcp`](https://github.com/dpup/meshcore-mcp)
(the *device layer*, consumed as a local MCP server) and drives the *reasoning
core* (Anthropic-hosted) behind one `AgentSession` seam. Its whole job is the gap
between those two contracts: deciding **when to think** (the coalescer + the
supervisor's scheduled tick) and enforcing **what may happen** (the
admin-channel + operator-DM authority gate, in code) — neither of which either
contract does for it.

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

## Related docs

- The README is the public landing page (tagline → quick start → surface → docs).
- `docs/plans/` holds the design history (PRD v0.8, the execution plan, the
  memory + trusted-operators briefs). All five carry "historical / superseded"
  banners — treat the source tree as authoritative when they disagree.
  - [PRD (v0.8)](./docs/plans/2026-05-26-initial-prd.md) — the original design contract; sections §7 / §8.5 / §11 drift vs. shipped code (see banner).
  - [Execution plan](./docs/plans/2026-05-29-execution-plan.md) — M0–M9 framing; cross-check against `git log`.
  - [Memory store](./docs/plans/2026-05-31-memory.md) — agent toolset / mount / tag taxonomy for the persistent `MemoryStore`.
  - [Trusted operators](./docs/plans/2026-05-31-trusted-operators.md) — operator-DM authority alongside the admin channel.

## The two contracts (read this first)

The bridge is wedged between two contracts it does **not** own.

**Below — `@dpup/meshcore-mcp`, over MCP.** The bridge is an MCP `Client`. In
production it spawns the `meshcore-mcp` binary and speaks `StdioClientTransport`;
in tests it links to an in-process `createServer({ service })` over
`InMemoryTransport`. The transport is **injected** into `MeshcoreMcpClient`, so
nothing above it knows which wiring it got — the load-bearing seam the offline
test strategy hangs on.

**Above — Claude Managed Agents** via `@anthropic-ai/sdk`, quarantined behind the
`AgentSession` seam: `ManagedAgentSession` is the production adapter,
`FakeAgentSession` (in `test/helpers/fake-session.ts`) drives deterministic
tests.

**The full-stack offline test seam** exercises the device contract in one
process, no hardware, in virtual time:

```
MeshcoreMcpClient ⟷ InMemoryTransport ⟷ McpServer[@dpup/meshcore-mcp]
                      → MeshService → MeshCoreClient → SimConnection → world+SimClock
```

Assert on the **tool result** through the wrapper, never on server / sim
internals. That is the centre of gravity (`test/helpers/sim-server.ts` +
`test/helpers/fake-session.ts`).

## Layout (M0–M8 shipped)

```
src/
  index.ts                 entrypoint: loadConfig → bootstrap → bridge.start; SIGTERM/SIGINT teardown
  config.ts                env → validated ElmerConfig; legible ConfigError, fail-fast
  state.ts                 .elmer-state.json reader/writer for bootstrap ids
  logger.ts                structured logger (text + json modes) + .audit envelope
  bridge.ts                inbound/outbound orchestration (M4)
  supervisor.ts            in-process scheduled-check driver feeding autonomous turns (M6)
  confirm.ts               Confirmer / PreviewBuilder / LoggingPermissiveConfirmer seams (M7 → composed by M8)
  meshcore/
    mcp-client.ts          transport-injected MCP client of meshcore-mcp (subprocess | in-process)
    filter.ts              relevance filter — fixed rules, no LLM (M1)
    eventlog.ts            rolling TrafficEvent log with provenance (M1)
    ingestion.ts           live-traffic subscription → filter → eventlog → trigger (M1)
    coalescer.ts           per-thread debounce/coalescing + refractory + prefilter + passive buffer (M5)
  agent/
    bootstrap.ts           ensureAgent / ensureEnvironment / ensureSession / ensureMemoryStore (M2)
    session.ts             AgentSession seam (TurnContext, TurnResult, ToolExecutor, CustomToolDef)
    managed-session.ts     ManagedAgentSession — production AgentSession over Anthropic SDK
    tools.ts               10-tool surface + HOME_ADMIN_ACTIONS registry + executor (M3)
    admin-catalogue.ts     human-readable home / remote admin catalogues for the system prompt
    prompt.ts              shipped system prompt
  admin/                   admin-channel + operator-DM gate; per-node policy; tier classification (M8)
    index.ts               withAdminAuthz; HOME_ADMIN_ACTIONS dispatch; structural guards
    authz.ts               resolveTurnAuthority — admin-channel + operator-DM authority paths
    policy.ts              AdminPolicy.required(node, tier) → required authority
    commands.ts            typed helper over meshcore-mcp's ADMIN_COMMANDS — tier lookup
    audit.ts               AdminAuditRecord redaction + sink envelope
scripts/
  supervisor.ts            watch-mode wrapper: child process + touchfile bounce + log rotation
test/
  helpers/sim-server.ts    sim world → MeshCoreClient → createServer → InMemoryTransport (the harness)
  helpers/fake-session.ts  scripted AgentSession for deterministic policy tests (M2)
```

Two `supervisor.ts` files — distinct: `src/supervisor.ts` is the **in-process
scheduled-check driver** (PRD §4.2 — fires the agent on a 15-min cadence);
`scripts/supervisor.ts` is the **watch-mode wrapper** (parent process around
`bun src/index.ts` with restart-on-crash and a touchfile bounce contract).

## Tool surface

The agent sees a **scope-split surface**: read paths exposed as their own tools,
all writes funneled through small, enumerated **multiplexers**. Adding an admin
verb is one entry in a registry, not a new top-level tool.

The canonical list is `src/agent/tools.ts::TOOL_NAMES`. Ten tools today:

| Tool | Scope | Kind |
| --- | --- | --- |
| `home_status` | home node | read |
| `home_contacts` | home node | read |
| `home_channels` | home node | read |
| `home_admin` | home node | **multiplexer** — `HOME_ADMIN_ACTIONS` registry |
| `remote_status` | remote node | read |
| `remote_admin` | remote node | **multiplexer** — meshcore-mcp's `ADMIN_COMMANDS` |
| `remote_credential` | remote node | bridge-local password cache (no mesh) |
| `send_mesh_message` | mesh | DM or channel post |
| `recent_activity` | mesh | read from rolling buffer |
| `report_outcome` | bridge-internal | turn terminator — `reply` / `ignore` / `hold` |

Every state-changing call is mediated by `withAdminAuthz`
(`src/admin/index.ts`), which resolves the **turn's authority** (autonomous /
operator / operator+confirm) from the inbound event, looks up the per-node tier
requirement (`src/admin/policy.ts`), and either runs the command, queues a
confirmation prompt, or rejects with an operator-facing reason. Audit records
cover every gate decision (`src/admin/audit.ts`).

## Adding tools and actions

**Adding a new `home_admin` action** (the common case). One change:

1. Add an entry to `HOME_ADMIN_ACTIONS` in `src/agent/tools.ts`:
   - `tier`: one of `read` / `benign` / `config` / `sensitive` / `destructive`.
   - `kind`: `"facade"` (bridge-only handler) or `"admin"` (passes through to `meshcore-mcp`'s `admin`).
   - For `facade`: `handler(mcp, params)`.

The registry is the single source of truth — the admin gate, the executor
dispatch, and the audit log all key on the same entry. Update tests in
`test/admin/` to cover the new action's authority + execution paths.

If the new action's `params` carry **no credential**, add the hyphenated
action name to `KNOWN_NON_SECRET_COMMANDS` in `src/admin/audit.ts` so the
audit log shows the params instead of `[redacted: secret command]`. If it
carries a secret, leave it out — default-deny redaction will do the right
thing.

**Adding a new top-level tool** (rare). Three coordinated changes:

1. Add a name to `TOOL_NAMES` in `src/agent/tools.ts`.
2. Add a `CustomToolDef` to the registry returned by `createTools(...)`.
3. Add an executor branch in the closure `createTools(...)` returns from `src/agent/tools.ts` (the `executor` callback's `switch (name)`).

If the tool is state-changing, wrap the executor with `withAdminAuthz` and
add it to `GATED_TOOL_HANDLERS` in `src/admin/index.ts`.

## Run modes

| Script | Purpose |
| --- | --- |
| `bun run dev` | Single foreground process. Reattaches the persisted Managed Agents session if present; mints + persists ids on first run. |
| `bun run dev:fresh` | Same as `dev` but deletes `.elmer-state.json` and clears `ELMER_AGENT_ID` / `ELMER_ENVIRONMENT_ID` / `ELMER_SESSION_ID` so the next run mints a clean set. The memory store is preserved. |
| `bun run watch` | The supervisor wrapper (`scripts/supervisor.ts`). Auto-restarts the child on crash; reads `.elmer-control/restart` as a touchfile bounce signal; rotates per-child stderr into `.logs/`. |
| `bun run watch:fresh` | Supervisor + `ELMER_FRESH_ON_FIRST_BOOT=true`, so the first spawn boots with fresh ids; later restarts reattach normally. |

The supervisor is a thin parent process — keep it that way. All bridge
behavior lives in `src/`; the supervisor's job is start/restart and stream
shaping. `.elmer-control/` and `.logs/` are gitignored; both are operational,
not architectural.

## Testing

```sh
bun run typecheck   # tsc --noEmit (strict, src + test)
bun run lint        # eslint (incl. the no-Date.now()/no-global-setTimeout rule in src/)
bun run test        # vitest run — full unit + harness suite
```

- The harness in `test/helpers/sim-server.ts` is the device-side seam. It
  builds a sim world, wires `MeshcoreMcpClient` through `InMemoryTransport`,
  and is what makes the bridge testable offline.
- `test/helpers/fake-session.ts` is the agent-side seam. Script tools to
  emit per turn, assert on what the executor saw and what the bridge did.
- Time-domain behavior (coalescing, refractory, supervisor cadence) is tested
  through `SimClock` — never `setTimeout`.
- Assert on the **tool result** or the **audit record**, not on sim / SDK internals.

**Use bun ≥ 1.2** (`engines.bun` + `moat.yaml` pin it).

## Conventions

- **ESM-only, Node ≥ 20.** `module`/`moduleResolution: NodeNext`; `.js` import
  extensions; `verbatimModuleSyntax` on — split type-only imports/exports.
- **strict + `noUncheckedIndexedAccess`.** Guard indexed reads.
- **Injected clock — never `Date.now()` in `src/`.** Take time from the `Clock`
  imported from `@dpup/meshcore-mcp` (`SystemClock` in prod, `SimClock` in tests).
  Lint-enforced.
- **Don't redeclare device shapes.** Import `TrafficEvent`, `RiskTier`,
  `ADMIN_COMMANDS`, etc. from `@dpup/meshcore-mcp`.
- **Secrets are the device layer's.** Node passwords and channel keys ride
  opaquely through `ElmerConfig.mcp.env`; the bridge and the agent never read
  them.
- **stdout is the MCP subprocess's.** The spawned `meshcore-mcp` child owns
  stdout for JSON-RPC framing. The bridge's own logs go to **stderr**, period.
  Anything that writes to stdout corrupts the protocol; the logger and audit
  envelope both write to stderr by construction.
- **Tests assert on results, not internals.** The sim-server and fake-session
  helpers are the centre of gravity.

## Don't-regress list

1. **Transport injection** — `MeshcoreMcpClient` takes a `Transport`; the sim and
   subprocess paths differ only in which transport. Nothing above it branches on
   the wiring.
2. **No `Date.now()` / global `setTimeout`** in `src/` — use the injected `Clock`.
   The lint rule guards this.
3. **stdout discipline** — the bridge's logger and audit envelope write to
   stderr only. The MCP subprocess child owns stdout for JSON-RPC. A single
   `console.log` in the bridge will corrupt the protocol stream.
4. **Authz fails closed** — unknown command, unresolved admin channel, or
   unspecified tier ⇒ reject / no authority.
5. **Audit `params` redaction is default-deny.** A new command name not in
   `meshcore-mcp`'s `ADMIN_COMMANDS` and not in
   `KNOWN_NON_SECRET_COMMANDS` (`src/admin/audit.ts`) is treated as carrying
   a secret. Adding a public-params action requires an explicit audit entry.
6. **`HOME_ADMIN_ACTIONS` is the single source of truth** for home admin
   actions — gate, dispatch, and audit all key on the same registry entry.
7. **Assert app-visible behavior**, never sim/server internals.

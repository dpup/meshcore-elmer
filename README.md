# meshcore-elmer

> The policy and conversation bridge between a [MeshCore](https://meshcore.co.uk)
> radio network — reached via [`@dpup/meshcore-mcp`](https://github.com/dpup/meshcore-mcp) —
> and a long-lived [Claude Managed Agents](https://docs.claude.com/en/api/agent-sdk/overview) session.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Module: ESM](https://img.shields.io/badge/module-ESM-f7df1e.svg)](#)
[![Runtime: bun](https://img.shields.io/badge/runtime-bun-black.svg)](#)

**Quick start** — clone, configure, and bring the bridge up against a wired
node:

```sh
git clone https://github.com/dpup/meshcore-elmer && cd meshcore-elmer
bun install
cp .env.example .env.local && $EDITOR .env.local   # set ANTHROPIC_API_KEY + MESHCORE_HOST
bun run watch                                       # supervisor wrapper, auto-restart on crash
```

The bridge logs to stderr in the foreground, drives the home radio through a
spawned `meshcore-mcp` subprocess, and reattaches the same Managed Agents
session across restarts.

`meshcore-elmer` is **policy in code over an ungated device layer**:
[`meshcore-mcp`](https://github.com/dpup/meshcore-mcp) exposes the mesh as a
short, faithful tool surface — read messages, send messages, run admin
commands — and that surface, by design, has no policy of its own. With a human
at Claude Code, every step is human-gated; for an **autonomous** agent on the
same surface, the bridge is what makes that safe. It owns no devices and hosts
no model. Its whole job is the gap between those two contracts: deciding **when
to think** (a per-thread coalescer plus a scheduled supervisor) and enforcing
**what may happen** (an admin-channel / operator-DM authority gate, in code).

> [!NOTE]
> The bridge is a **host process**, not an installable client. It runs as a
> long-lived daemon next to a node and authenticates to Anthropic with your
> `ANTHROPIC_API_KEY`. Treat it like any other always-on service: keep the
> machine reachable, the radio attached, and the API key out of source.

## What it does

- **One long-lived agent.** A single Managed Agents `Session` and
  `MemoryStore`, persisted across restarts via `.elmer-state.json` (dev) or
  injected env (`ELMER_AGENT_ID` / `ELMER_ENVIRONMENT_ID` / `ELMER_SESSION_ID`
  / `ELMER_MEMORY_STORE_ID`). The agent remembers — across reboots, across
  weeks — what's happened on the mesh.
- **Inbound spine.** Live mesh traffic from `meshcore://traffic/live` is
  per-thread coalesced (configurable debounce / max-wait / sticky-open) so a
  flurry of messages produces one agent turn instead of N. Channels carry a
  token-bucket refractory; DMs are exempt.
- **Cheap pre-filter on noisy public channels.** On configured public
  channels (`ELMER_PREFILTER_CHANNELS`, default `["Public"]`), only home-node
  mentions, radio-check phrases, and priority keywords reach the agent
  immediately. Everything else routes into a per-thread **passive buffer**
  that fires one **ambient** turn when its time/count ceiling hits.
- **Admin-channel + operator-DM authority gate.** State-changing admin
  commands require *operator authority*, established either by a verified
  post on the configured admin channel or a verified DM from an allowlisted
  pubkey. Per-node, per-tier policy (`ELMER_ADMIN_POLICY`) maps `read` /
  `benign` / `config` / `sensitive` / `destructive` to
  `autonomous` / `operator` / `operator+confirm` / `never`. Default is
  fail-closed.
- **Confirmation flow.** Tiers wired to `operator+confirm` need a second
  message from the same operator before a side-effect lands.
- **Autonomous supervisor.** A scheduled tick (default 15 min) gives the
  agent a heartbeat to summarize, plan, or proactively message — even when
  the mesh is quiet.

## The surface

A scope-split surface — read paths exposed as their own tools, all writes
funneled through small, enumerated **multiplexers**. Adding an admin verb
means adding one entry to a single registry, not a new top-level tool.

| Tool | Intent |
| --- | --- |
| `home_status` | Consolidated health snapshot of the home node — identity, radio, battery, uptime/queue, packet/radio stats. |
| `home_contacts` | The home node's stored contact list. |
| `home_channels` | The home node's channel slots and identities. |
| `home_admin(action, params?, dryRun?)` | One enumerated **action** against the home node — `setName`, `setAutoAddContacts`, `importContact`, `removeContact`, `joinHashtagChannel`, …. Per-action risk tier; `dryRun: true` previews without contacting the device. |
| `remote_status(node)` | Consolidated health snapshot of a remote node, with the `login → CliData → reply` handshake collapsed inside. |
| `remote_admin(node, command, params?, dryRun?)` | One enumerated **admin command** against a remote node (the curated `meshcore-mcp` admin set). Per-command risk tier; `dryRun: true` previews. |
| `remote_credential(node, password)` | Bridge-local login-password cache for a remote node — does not transmit on the mesh. |
| `send_mesh_message(target, text)` | Transmit a DM (name or hex prefix) or channel post (`#name`, `#index`, or bare index). |
| `recent_activity(since?)` | Recent live mesh traffic from the rolling buffer, with provenance. |
| `report_outcome(decision, reason?)` | The bridge's per-turn outcome recorder. The agent ends each turn with one — `reply`, `ignore`, or `hold` — and the bridge audits it. |

Every state-changing call is mediated by the admin gate (`src/admin/authz.ts`),
which resolves the **turn's authority** (autonomous / operator / operator+confirm)
from the inbound event, looks up the per-node tier requirement, and either
runs the command, queues a confirmation prompt, or rejects with an
operator-facing reason. Audit log entries cover every gate decision.

## Configuration

Configuration is environment-driven and validated at boot (`src/config.ts`).
A malformed or missing value throws a legible `ConfigError` to stderr — never
a stack trace.

The bridge needs three things to start: an Anthropic API key, a launch
command for the `meshcore-mcp` subprocess, and the device's transport
(`MESHCORE_HOST` + `MESHCORE_PORT`, or `MESHCORE_SERIAL_PATH`) handed through
in `ELMER_MCP_ENV`. Everything else has a sensible default — see
[`.env.example`](./.env.example) for the full surface with annotated defaults.

The headline switches:

| Variable | Meaning |
| --- | --- |
| `ANTHROPIC_API_KEY` | Drives the Managed Agents session. **Required.** |
| `ELMER_MCP_COMMAND` | The `meshcore-mcp` binary the bridge spawns (e.g. `meshcore-mcp` if on PATH, or `npx`). **Required.** |
| `ELMER_MCP_ARGS` / `ELMER_MCP_ENV` | JSON-shaped argv / env for that subprocess — where you carry `MESHCORE_HOST` / `MESHCORE_PORT` / per-node passwords. |
| `ELMER_ADMIN_CHANNEL` | The name (or `"#<index>"`) of the admin channel; admin posts here resolve to operator authority. Default `elmer-admin`. |
| `ELMER_OPERATOR_PUBKEYS` | JSON array of operator companion-node hex pubkeys; verified DMs from these resolve to operator authority. Empty by default — DM authority path closed. |
| `ELMER_ADMIN_POLICY` | JSON object mapping `node → { tier → authority }`. Unspecified tiers are `never` (fail-closed). |
| `ELMER_MODEL` | Agent model. Default `claude-sonnet-4-6`. |
| `ELMER_DISABLE_MEMORY` | When `true`, skip the memory store and the agent toolset. Default `false`. |
| `ELMER_SUPERVISOR_INTERVAL_MS` | Scheduled-check cadence (ms). Default 15 min. |
| `ELMER_PREFILTER_CHANNELS` | JSON array of channel names that route through the public-channel pre-filter. Default `["Public"]`. Pass `[]` to disable. |
| `ELMER_LOG_FORMAT` | `text` (default) or `json`. JSON emits one structured record per line. |
| `ELMER_STATE_FILE` | Path to the local state file the bridge reads/writes for bootstrap ids. Default `.elmer-state.json`. |

## Run modes

| Script | Purpose |
| --- | --- |
| `bun run dev` | Single foreground process. Reattaches to the persisted session if present; mints + persists ids on first run. |
| `bun run dev:fresh` | Same, but deletes `.elmer-state.json` first and clears `ELMER_AGENT_ID` / `ELMER_ENVIRONMENT_ID` / `ELMER_SESSION_ID` so the next run mints a clean set. The memory store is **preserved**. |
| `bun run watch` | The supervisor wrapper (`scripts/supervisor.ts`). Auto-restarts the bridge on crash, supports a touchfile-based bounce contract (`.elmer-control/`), and rotates per-child stderr into `.logs/`. |
| `bun run watch:fresh` | Supervisor + `ELMER_FRESH_ON_FIRST_BOOT=true`, so the first spawn boots with fresh ids; later restarts reattach normally. |

## Documentation

- **[docs/plans/2026-05-26-initial-prd.md](./docs/plans/2026-05-26-initial-prd.md)** — the PRD (`v0.8`): the design contract, milestone framing (M0–M9), and the rationale behind the coalescer, authority gate, and supervisor.
- **[docs/plans/2026-05-29-execution-plan.md](./docs/plans/2026-05-29-execution-plan.md)** — the milestone-by-milestone execution plan; cross-reference against `git log` for what's actually shipped.
- **[docs/plans/2026-05-31-memory.md](./docs/plans/2026-05-31-memory.md)** — design notes for the agent's persistent memory store (toolset, mount, tag taxonomy).
- **[docs/plans/2026-05-31-trusted-operators.md](./docs/plans/2026-05-31-trusted-operators.md)** — the operator-DM authority path that runs in parallel to the admin channel.
- **[AGENTS.md](./AGENTS.md)** — architecture and contribution notes for humans and agents editing the codebase.

> The `docs/plans/` documents are **design history**, not a hand-maintained
> reference. They were written ahead of (or alongside) implementation and
> reflect intent at the time. When they disagree with the code, the code
> wins — and the file probably wants a header noting it's been superseded.

## Develop

```sh
bun install
bun run typecheck   # tsc --noEmit (strict)
bun run test        # vitest — unit + harness tests over the inbound spine
bun run lint        # eslint
bun run build       # emit dist/ (ESM + .d.ts)
```

The test suite has no radio dependency: a harness in `test/helpers/` stubs the
`meshcore-mcp` client and the Anthropic SDK so coalescer / authority / gate /
memory behavior is exercised deterministically.

## Companion projects

By the same author — keep all consistent in stack, style, and tone:

- [`@dpup/meshcore-ts`](https://github.com/dpup/meshcore-ts) — the typed device
  client.
- [`@dpup/meshcore-sim`](https://github.com/dpup/meshcore-sim) — the
  deterministic simulator used in tests (dev dependency; never shipped).
- [`@dpup/meshcore-mcp`](https://github.com/dpup/meshcore-mcp) — the
  device-layer MCP server: a runtime dependency and a build-time type import.

## Design notes

- **Two contracts, one bridge.** `meshcore-elmer` sits between the
  **Managed Agents API** above (the agent / session / memory-store seam) and
  the **`meshcore-mcp` device layer** below (the curated mesh tool surface).
  It owns neither, and almost every design decision falls out of taking both
  seriously.
- **Injected client + clock.** The bridge takes its `meshcore-mcp` MCP
  client, its Anthropic SDK, and its clock by injection. Tests substitute a
  `SimClock` and stubbed clients; production wires the real ones. Time is
  always the clock — never raw `Date.now()` / `setTimeout`.
- **Policy is in code, by design.** The authority gate is enumerated, static,
  and small (`HOME_ADMIN_ACTIONS` + the remote `ADMIN_COMMANDS` registry from
  `meshcore-mcp`, plus a per-node tier→authority map). No LLM judgment on
  whether a side-effect may fire — only on what to do once authority is
  established.
- **One session, long-lived.** A single Managed Agents `Session` persists
  across restarts. The memory store carries durable context (preferences,
  incidents, watches) and is the right place to encode anything that should
  survive a reboot.

## License

[MIT](./LICENSE) © Dan Pupius

# meshcore-elmer — Execution Plan

**Derived from:** [`2026-05-26-initial-prd.md`](./2026-05-26-initial-prd.md) (Design doc v0.8)
**Status:** Ready to build
**Target package:** `meshcore-elmer` (new, TypeScript / Node.js)

This turns the PRD into a buildable sequence. It locks the two contracts
`meshcore-elmer` sits between — the **mesh**, reached through `@dpup/meshcore-mcp`
below, and the **reasoning core**, Claude Managed Agents above — mirrors the
stack and conventions of [`@dpup/meshcore-ts`](https://github.com/dpup/meshcore-ts),
[`@dpup/meshcore-sim`](https://github.com/dpup/meshcore-sim), and
[`@dpup/meshcore-mcp`](https://github.com/dpup/meshcore-mcp) so all four read as
one author's work, and breaks the work into checkpointed milestones with a
self-contained, **sim-backed, fully-offline** end-to-end scenario as the headline
acceptance test.

The single most important property of this plan: **everything except the live
Managed Agents session (M2) and the deploy (M9) is built and tested offline,
deterministically, against the simulator** — driven through a real
`meshcore-mcp` server and a scripted `AgentSession` fake. The cloud and the cloud
budget are touched only twice.

---

## 1. The central problem: a policy bridge between two contracts

`meshcore-elmer` owns no devices and hosts no model. It is the **policy and
conversation layer** wedged between two contracts it does not own: the mesh
(via `meshcore-mcp`) and the agent loop (Managed Agents). Almost every decision
in this plan falls out of taking both seriously — and out of one consequence:
the agent contract lives in Anthropic's cloud and cannot be simulated, so the
plan is shaped to keep it behind a seam and out of the test loop.

```
                ┌──────────────────────────────────────────────┐
                │ Claude Managed Agents (cloud)                 │
                │   long-lived session · Sonnet 4.6 · custom    │
                │   tools only                                  │
                └───────────────────────┬──────────────────────┘
                       AgentSession seam │  (real ⟷ scripted fake)
                                         ▼
   ┌──────────────────────────── meshcore-elmer ───────────────────────────┐
   │  bridge.ts   filter · coalescer · eventlog · authz · confirm          │
   │  agent/* (session, stream, tools, prompt)   admin/* (policy, authz)   │
   │                          │                                            │
   │                    MCP client                                         │
   └──────────────────────────┼────────────────────────────────────────────┘
        MCP (tools · resources · notify-then-pull)
                              ▼
   ┌──────────────────────── @dpup/meshcore-mcp ────────────────────────┐
   │  ungated device layer: get_node_health · survey_mesh ·             │
   │  get_recent_traffic · send_message · admin · traffic/live          │
   │              │  MeshService + injected MeshCoreClient + Clock        │
   └──────────────┼──────────────────────────────────────────────────────┘
                  ▼  real TCP/serial   │   SimConnection (@dpup/meshcore-sim, tests)
```

The bridge's whole job is the **gap between the two contracts**: deciding *when
to think* (the coalescer, cheaply, on the clock) and enforcing *what may happen*
(the admin-channel gate, deterministically, in code) — neither of which either
contract does for it. `meshcore-mcp` is ungated by design; Managed Agents is a
cooperative model, not an enforcement boundary. Both gaps are the bridge's.

---

## 2. Contract below — `@dpup/meshcore-mcp` (the device layer)

The mesh is reached **only** through `meshcore-mcp`. The bridge relates to it two
ways, and both matter:

- **At runtime, over MCP.** The bridge is an MCP `Client`. In production it spawns
  the `meshcore-mcp` binary and speaks over `StdioClientTransport`; in tests it
  links to an in-process server over `InMemoryTransport` (§4). It calls tools and
  reads/subscribes resources — it never reaches into `meshcore-mcp` internals.
- **At build time, as a typed import.** `@dpup/meshcore-mcp` is an npm package that
  exports its types and the `ADMIN_COMMANDS` registry. The bridge imports
  `TrafficEvent`, `TrafficKind`, `RiskTier`, `ADMIN_COMMANDS`, `annotationsForTier`,
  and the `Clock` / `SystemClock` contract. It does **not** redeclare device
  shapes (PRD §9.2) and classifies admin tiers locally with no device round-trip
  (PRD §8.4).

The surface, as shipped in v0.1.x (full reference: the package's `docs/api.md`):

| What the bridge uses | Kind | Notes |
|---|---|---|
| `get_node_health(node?)` | tool | home or remote `NodeHealth`. Backs `get_node_status` / `get_telemetry`. |
| `survey_mesh()` | tool | `MeshSurvey` (home + contacts). Backs `get_contacts`. |
| `get_recent_traffic(since?)` | tool | `TrafficEvent[]`. The **pull** half of live ingestion. `since` prefers a relative duration. |
| `send_message(target, text, confirm?)` | tool | `confirm` = delivery ack, **not** the bridge's approval gate (PRD §7). |
| `admin(node, command, params?, dryRun?)` | tool | one multiplexed tool over 16 enumerated commands; `dryRun` returns the preview. |
| `meshcore://traffic/live` | resource | **subscribable**; notify-then-pull (below). |
| `meshcore://channels` | resource | resolves `adminChannel` name → `channelIdx` at startup (PRD §8.7). |

**Two integration facts the bridge must respect** (both verified against the
source, not assumed):

1. **Live traffic is notify-then-pull.** Subscribing to `meshcore://traffic/live`
   yields `notifications/resources/updated` carrying **only the uri** — never the
   payload. On each notification the bridge pulls via `get_recent_traffic(since)`
   and **dedupes by the monotonic `id`** (`"evt-N"`). The resource read itself
   returns only the last ~100 events, so `get_recent_traffic` with a cursor is the
   reliable incremental path. Dedupe-by-id is correct under either clock.
2. **`admin` is ungated.** It validates the command, injects credentials from its
   own config (`MESHCORE_NODE_PASSWORDS` / `…_FILE`), and dispatches — but enforces
   **no** channel policy. The admin-channel gate is entirely the bridge's (PRD
   §8.3 Layer 2), applied *before* the `admin` call is made.

---

## 3. Contract above — Claude Managed Agents (the reasoning core)

The agent is a single long-lived Managed Agents session (PRD §6, §10). The bridge
owns the session, executes the custom tools, and drives one **turn** per coalesced
window or scheduled check.

This contract is quarantined behind the **`AgentSession` seam** (PRD §9.3):

```ts
interface AgentSession {
  runTurn(userMessage: string, ctx: TurnContext, executor: ToolExecutor): Promise<TurnResult>;
}
```

- **`ManagedAgentSession`** (production) drives `client.beta.sessions` via
  `@anthropic-ai/sdk`. `runTurn` is concretely: `beta.sessions.events.send(
  sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }]
  }] })` to deliver the window, then `beta.sessions.events.toolRunner(sessionId,
  { tools })` to stream the turn — it dispatches each `agent.custom_tool_use`
  through the bridge's handlers (which apply policy + turn context) and posts the
  `user.custom_tool_result` back, the session idling unbilled between calls. The
  tool list contains **only** elmer's custom tools — never `betaAgentToolset20260401`.
  Bootstrap (agent via `beta.agents.create`, environment via
  `beta.environments.create`, idempotent) lives in `agent/bootstrap.ts`; session
  create/reattach is `beta.sessions.create` / `beta.sessions.retrieve`.
- **`FakeAgentSession`** (tests) replays a **scripted** sequence of tool calls and
  a `report_outcome` for a given input — no network, fully deterministic. This is
  what makes M3–M8 testable offline.

> **SDK verified.** The Managed Agents surface is present in
> `@anthropic-ai/sdk@0.100.1` (`beta.agents` / `beta.environments` /
> `beta.sessions`, `managed-agents-2026-04-01`), and the call shapes above are
> read from its source — `runTurn` is not built against guesses (PRD §6, §15.4).
> The remaining action is operational: **pin** `@anthropic-ai/sdk` to a
> known-good `^0.100` and keep one live smoke test out of the default run. The
> `AgentSession` seam still quarantines the dependency behind one adapter.

---

## 4. The full-stack offline test seam (the de-risking insight)

Both contracts are exercised at once, in one process, no hardware, no sockets, no
cloud, in virtual time:

```
FakeAgentSession (scripted tool calls + report_outcome)
        │
   meshcore-elmer bridge   (filter · coalescer · eventlog · authz · tool execs)
        │  MCP Client ⟷ InMemoryTransport ⟷ McpServer[@dpup/meshcore-mcp]
        │                                      → MeshService
        │                                        → MeshCoreClient (@dpup/meshcore-ts)
        │                                          → SimConnection (@dpup/meshcore-sim)
        │                                            → world + SimClock
        ▼
   assert on: transmissions, turn outcomes, the audit log
```

Two seams make this work, and both are inherited rather than invented:

- **Inject the MCP wiring.** `createServer({ service })` from `@dpup/meshcore-mcp`
  builds a server around a `MeshService` the test constructs over
  `new MeshCoreClient(sim.asConnection())`. The bridge's MCP client connects over
  `InMemoryTransport.createLinkedPair()`. Production swaps in the stdio subprocess;
  nothing above the MCP client knows which (`test/helpers/sim-server.ts`).
- **Inject the clock.** The coalescer, refractory, supervisor, and event-log
  stamps all schedule on the `Clock` imported from `@dpup/meshcore-mcp`
  (`SystemClock` in prod, `SimClock` in tests). `SimClock.advance("90s")` fires
  the debounce/max-wait/refractory timers in zero real seconds. **No `Date.now()`
  anywhere in the bridge** — this is the one rule that makes the time-domain
  policy (PRD §5) testable at all. `meshcore-sim`'s README calls this out as
  exactly its purpose: "time-domain debounce/coalescing" and "admin-channel gates
  (adversarial inputs you shouldn't produce on hardware)".

Assert on the observable result — what was transmitted, the `TurnOutcome`, the
audit record — **never** on bridge internals.

**Headline acceptance test** (the `examples/demo.ts` analog — one deterministic
sim scenario, one seed, exercised end to end):

1. A 3-message burst on a **public** channel where humans answer their own
   question → the bridge coalesces the window, the (scripted) agent returns
   `ignore`, **nothing is transmitted**.
2. A **directed** question to the home node → `reply`; assert one `send_message`
   with the expected target, then the refractory cooldown blocks an immediate
   second transmit on that thread.
3. `admin_command(rocky-ridge, "reboot")` arriving on the **admin channel**
   (decrypt-verified) → authorized by policy → one `admin` call; audit record
   written with tier `destructive` + authority `operator`.
4. The *same* command arriving on a **public** channel → **rejected** before any
   `admin` call; audit record of the rejection; the agent gets a brief decline.
5. A **scheduled check** finds a degraded node (sim: an offline repeater) →
   autonomous turn reports it.

Green on one seed, byte-identical on re-run.

---

## 5. Conventions (mirror the sibling repos)

- **Stack:** TypeScript (strict), ESM-only, Node ≥ 20, `bun` for scripts,
  `vitest` for tests. `tsc --noEmit` strict in CI.
- **Clock:** injected everywhere; never `Date.now()` in `src/` (lint/grep guard).
- **Logs:** structured JSON to stdout/CloudWatch; **never** to the MCP stdio
  channel of the subprocess. Every gated decision and every admin call (including
  rejections) is logged.
- **Secrets:** node passwords and channel keys are `meshcore-mcp`'s, passed
  through `ElmerConfig.mcp.env`; the bridge and the agent never read them.
- **Tests assert on results, not internals.** The sim-server + fake-session
  helpers are the centre of gravity.
- **Docs:** keep an `AGENTS.md` + `README.md` consistent with the three siblings;
  the system prompt is the separate artifact (`2026-05-28-system-prompt.md`),
  refined at M5.

---

## 6. Cross-cutting decisions, locked

These are settled for this push so milestones don't re-litigate them:

1. **Orchestrator = Claude Managed Agents.** The Hermes variant (PRD Appendix A)
   is documented but not built.
2. **Admin tiers = `meshcore-mcp`'s five `RiskTier`s**, classified locally from
   the imported `ADMIN_COMMANDS`. No parallel taxonomy.
3. **One admin facade.** `admin_command(target_node, command, params?)` covers
   home and remote; the home node is an implicit policy entry. `set_radio_config`
   does not exist as a separate tool. `set_channel`/`delete_channel` are out of
   scope for v1.
4. **`report_outcome` is a control tool** — bridge-internal, never a device call;
   emitted exactly once per turn.
5. **Self-echo suppression is two-layer:** drop `direction: "out"` and drop
   `sender` prefix-matching the home node's own key.
6. **Ingestion is notify-then-pull, deduped by `id`.**
7. **Authz fails closed:** unknown command, unresolved admin channel, or
   unspecified tier ⇒ reject / no authority.

---

## 7. Milestones

Each milestone is a checkpoint: it builds, types, and has a green acceptance test.
"Workable tool" is reached at **M8** (fully functional against the sim *and* a live
session); **M9** operationalizes it.

### M0 — Scaffold + dual-wired `meshcore-mcp` integration
- **Goal.** New TS/ESM project (`package.json`, `tsconfig`, vitest, lint). Depend
  on `@dpup/meshcore-mcp` (runtime + types) and, as dev deps, `@dpup/meshcore-ts`
  + `@dpup/meshcore-sim`. Build `meshcore/mcp-client.ts` with **both** transports:
  in-process (`createServer` + `InMemoryTransport`) and stdio subprocess. Wire
  `config.ts` → `ElmerConfig` (PRD §9.1). Build `test/helpers/sim-server.ts`.
- **Files.** `index.ts`, `config.ts`, `meshcore/mcp-client.ts`, `test/helpers/sim-server.ts`.
- **Done when.** The MCP client connects both ways and `get_node_health` /
  `survey_mesh` round-trip; the sim-backed in-process path returns the seeded
  world's home node and contacts.

### M1 — Inbound ingestion (no agent)
- **Goal.** Subscribe to `meshcore://traffic/live`; on each notification pull via
  `get_recent_traffic(since)` and **dedupe by `id`** (`mcp-client.ts`). The
  relevance **filter** (`filter.ts`) keeps decrypt-verified `contact`/`channel`,
  drops `advert`/`raw`/`channelData` and `direction:"out"`. The **event log**
  (`eventlog.ts`) retains recent `TrafficEvent`s with provenance. All on the
  injected `Clock`.
- **Files.** `meshcore/filter.ts`, `meshcore/eventlog.ts`, ingestion in `mcp-client.ts`.
- **Done when.** A sim `traffic.burst` (verified channel msgs + an advert + a raw
  datagram) arrives; the log holds exactly the verified messages, deduped, in
  order, with no self-echo; advancing the `SimClock` replays it in virtual time.

### M2 — `AgentSession` seam + Managed Agents
- **Goal.** Pin `@anthropic-ai/sdk@^0.100`. Define `AgentSession` +
  `FakeAgentSession` (scripted). Implement `ManagedAgentSession` against the
  verified surface (§3): `agent/bootstrap.ts` (idempotent `beta.agents.create` +
  `beta.environments.create`), session create/reattach (`beta.sessions.create` /
  `.retrieve`), and `runTurn` over `beta.sessions.events.send` +
  `.toolRunner` (PRD §6, §10). `agent/stream.ts` wraps the tool-call dispatch.
- **Files.** `agent/session.ts`, `agent/bootstrap.ts`, `agent/stream.ts`,
  `test/helpers/fake-session.ts`.
- **Done when.** The fake replays a scripted turn deterministically; **and** a
  live smoke test creates/reattaches a session and round-trips one trivial
  `user.message` (network test, gated on an API key — kept out of the default run).

### M3 — Custom tool facade
- **Goal.** Define the agent-facing tools (`get_node_status`, `get_contacts`,
  `get_recent_activity`, `get_telemetry`, `send_mesh_message`, `admin_command`,
  `report_outcome`) and their executors, threading `TurnContext`. Read/`send`
  executors delegate to `meshcore-mcp`; `report_outcome` is bridge-internal.
- **Files.** `agent/tools.ts`, `agent/prompt.ts` (initial).
- **Done when.** Driven by the **fake session** over the sim: a scripted turn that
  calls `get_node_status` then `send_mesh_message` then `report_outcome("reply")`
  produces the expected transmission and a recorded outcome.

### M4 — End-to-end inbound (the spine)
- **Goal.** Wire `bridge.ts`: relevant event → (trivial immediate window for now)
  → `AgentSession.runTurn` → tool execution → reply. Establishes the full inbound
  path before the policy nuance of M5.
- **Files.** `bridge.ts`.
- **Done when.** Offline: a directed sim message flows filter → session(fake) →
  `send_mesh_message` → reply observed on the sim mesh. Then the same path once
  against the **live** session as a smoke test.

### M5 — Conversation policy
- **Goal.** Replace the trivial window with the real **coalescer** (`coalescer.ts`):
  per-thread trailing debounce keyed by `channelIdx`/`contactKey`, `MAX_WAIT` cap,
  out-of-order tolerance, `WINDOW_CHANNEL`/`WINDOW_DIRECTED` sizing. Enforce the
  `reply`/`hold`/`ignore` contract, the **refractory** cooldown after a transmit,
  the **priority lane** (PRD §5.5), and two-layer self-echo. Refine the system
  prompt to the voice guide.
- **Files.** `meshcore/coalescer.ts`, refractory + priority in `bridge.ts`, `agent/prompt.ts`.
- **Done when.** `SimClock`-driven tests cover: burst coalescing into one turn;
  `MAX_WAIT` firing under a steady drip; `hold` re-arming; refractory blocking a
  second transmit; a priority-keyword event bypassing the window; crosstalk
  absorption (a human answer in-window → `ignore`).

### M6 — Scheduled check-ins
- **Goal.** `supervisor.ts` fires a periodic autonomous turn (`kind:"autonomous"`)
  on the injected clock (default 15 min; PRD §4.2). "All normal" ⇒ silence.
- **Files.** `supervisor.ts`.
- **Done when.** Advancing the `SimClock` past the cadence triggers a health-review
  turn; a sim with a degraded node yields a report, a healthy sim yields silence.

### M7 — Gating + confirmation flow (home node)
- **Goal.** `confirm.ts`: hold gated calls (`send_mesh_message`; home-node
  `config`/`destructive`-tier `admin_command`), surface for approval with the
  `admin` `dryRun:true` preview, execute only on approval (PRD §4.3). Initial
  approval channel: log + manual.
- **Files.** `confirm.ts`, gating hooks in `agent/tools.ts`.
- **Done when.** A gated call is held and not executed until approved; the dry-run
  preview is surfaced; an unapproved/denied call never reaches `meshcore-mcp`.

### M8 — Remote node administration *(workable tool)*
- **Goal.** `admin/policy.ts` (allowlist + `adminChannel`→`channelIdx` resolution
  + per-node tier→authority), `admin/authz.ts` (the §8.4 gate), `admin/commands.ts`
  (tier classification via `ADMIN_COMMANDS`), and a **durable audit log** of every
  admin call and rejection (PRD §8.7). Credential injection is `meshcore-mcp`'s.
- **Files.** `admin/policy.ts`, `admin/authz.ts`, `admin/commands.ts`, audit sink.
- **Done when.** The sim drives the adversarial matrix: authorized command on the
  admin channel executes; the same command on a public channel / a DM / an
  *unverified* admin-channel datagram is rejected; `never`-tier always rejects;
  `operator+confirm` routes through M7; every path writes an audit record. This is
  the headline scenario (§4) green.

### M9 — Deploy
- **Goal.** Dockerfile (bridge + `meshcore-mcp` co-process), Fargate **service**
  in a public subnet, tailnet reach to the home node (subnet router vs.
  Tailscale-in-task — confirm with maintainer), secrets in Secrets Manager/SSM,
  CloudWatch structured logs + alerts (PRD §12). Session reattach across restarts.
- **Files.** `Dockerfile`, `infra/`.
- **Done when.** The service runs on Fargate, reaches the home node over the
  tailnet, survives a restart by reattaching the session, and alerts on
  disconnect / session-terminated / repeated tool failures / any rejected admin
  call.

---

## 8. Sequencing & risk notes

- **No remaining hard external blocker.** The one prior unknown — whether the SDK
  exposes Managed Agents — is verified (§3). Should a future SDK revision change
  the surface, the blast radius is `agent/session.ts` + `agent/stream.ts` behind
  the `AgentSession` seam, not the bridge. M0, M1, and the fake-driven M3–M8 stay
  independent of the live API regardless.
- **Cloud/budget is touched twice:** M2 (live round-trip + smoke) and M4/M9 (live
  smoke, deploy). Everything else is free and deterministic. Keep live tests out
  of the default `vitest` run (an `API_KEY`-gated suite).
- **M8 is "workable."** Through M8 the tool does the real job end-to-end against
  the sim and a live session. M9 is operations, not capability.
- **Field tuning is expected.** The §5.6 windows, the priority keyword set, and
  the per-node policies are starting points; they are config, not code, so they
  move without a rebuild.

---

## 9. Out of scope for v1

Multi-agent triage; channel slot management surfaced to the agent
(`set_channel`/`delete_channel`); auto-approval of gated calls beyond log+manual;
session recycling (PRD §10 — keep the seam, default off); the Hermes orchestrator
(Appendix A); any device access that does not go through `meshcore-mcp`.

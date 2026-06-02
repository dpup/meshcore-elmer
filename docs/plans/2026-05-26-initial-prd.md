# meshcore-elmer — MeshCore Node Administrator Agent

**Design doc · v0.8**
**Status:** Historical — design intent captured before implementation. Milestones M0–M8 have shipped; specific shapes evolved during implementation. Treat code as authoritative when this document disagrees with it.
**Audience:** Coding agent (Claude Code) implementing the new `meshcore-elmer` project.

> **v0.8 — reconciled against the built prerequisites.** `@dpup/meshcore-ts`,
> `@dpup/meshcore-sim`, and `@dpup/meshcore-mcp` are now built and published, so
> the device boundary this spec previously deferred is pinned to the real
> `meshcore-mcp` surface (v0.1.x). The substantive changes: the inbound event is
> the real `TrafficEvent` (§9.2), the admin facade adopts `meshcore-mcp`'s
> enumerated commands and five-tier risk model (§8), live traffic is consumed
> notify-then-pull (§4.1), and an injectable `AgentSession` seam (§9.3) makes the
> whole bridge testable offline against the sim. The orchestrator is committed to
> **Claude Managed Agents** (Appendix A's Hermes variant is retained as a
> documented, un-built alternative). The companion execution plan
> (`2026-05-29-execution-plan.md`) turns this into a buildable sequence.

> [!IMPORTANT]
> **Drift vs. shipped code.** As of 2026-06, the following sections describe
> intent that the implementation refined:
>
> - **§7 (tool surface)** ships as **10 tools** scope-split into home /
>   remote / mesh — `home_status` · `home_contacts` · `home_channels` ·
>   `home_admin` · `remote_status` · `remote_admin` · `remote_credential` ·
>   `send_mesh_message` · `recent_activity` · `report_outcome`. Channel slot
>   management (`set_channel`-equivalents) DID land — `home_admin`'s
>   `join-channel` / `join-hashtag-channel` actions. The canonical surface
>   is the README "The surface" table and `src/agent/tools.ts::TOOL_NAMES`.
> - **§8.5 (command tiers)** quotes a 16-command `meshcore-mcp` registry —
>   the shipped `meshcore-mcp` 0.1.6 carries 48 commands. The tier model
>   (read / benign / config / sensitive / destructive) is unchanged; the
>   per-command list is `ADMIN_COMMANDS` in the device-layer package.
> - **§11 (repository structure)** no longer matches the source tree.
>   Notable additions / renames: `src/index.ts` is the full entrypoint
>   (not thin); `src/admin/` is `index.ts` + `audit.ts` + `authz.ts` +
>   `confirm.ts` + `policy.ts`; `src/agent/` includes `bootstrap.ts`,
>   `managed-session.ts`, `memory.ts`, `prompt.ts`, `tools.ts`,
>   `tool-executors.ts`, `tool-summaries.ts`; `scripts/supervisor.ts`
>   exists as the watch-mode wrapper. Tree walks should use the current
>   source.

---

## 1. Context

`meshcore-elmer` is an **autonomous administrator for a MeshCore network**: an AI
agent that observes mesh activity and node health, answers operators, and performs
scoped administration. Its home node is a `companion_radio_wifi` device reachable
over WiFi; the host running `meshcore-elmer` reaches it over a Tailscale tailnet.
The agent also performs scoped administration on a preapproved set of *other*
nodes (see §8).

It is a new project, built fresh for MeshCore. (A simpler rule-based predecessor,
`checkmate`, runs on Meshtastic and is unrelated; `meshcore-elmer` is a
reasoning-capable agent, not a repurposing of it.)

The reasoning core is a **Claude Managed Agents** session: a long-lived, stateful
agent (Anthropic-hosted) that acts through a constrained set of tools.
`meshcore-elmer` is the **bridge** between the MeshCore devices and that agent —
the policy and conversation layer.

Device access is factored into a separate component, **`meshcore-mcp`** — an MCP
server that wraps the MeshCore libraries and exposes the network as a clean
tool/resource surface (specified separately). `meshcore-elmer` is the policy and
conversation layer; `meshcore-mcp` is the device layer. The bridge consumes
`meshcore-mcp` as a local MCP client. See §3 and the `meshcore-mcp` spec.

### Language decision

`meshcore-elmer` (the bridge and policy layer) is **TypeScript / Node.js**.
Rationale: Anthropic's Managed Agents SDK has a first-class TypeScript binding,
and TypeScript is the maintainer's preferred language.

The MeshCore device library is encapsulated inside `meshcore-mcp` — in practice
`@dpup/meshcore-ts`, a typed wrapper over `meshcore.js` — a separate process
whose language does not constrain `meshcore-elmer`. The device integration sits
behind the MCP boundary.

---

## 2. Goals / Non-goals

### Goals

- One long-lived Managed Agents session acts as administrator for the network.
- The agent observes inbound mesh traffic and node health, and can transmit
  replies, answer queries, and report status.
- The agent applies a deliberate **conversation policy** (§5): silence is the
  default, bursts are coalesced, and "no response" is a first-class outcome.
- The agent performs **remote administration** on a preapproved allowlist of nodes
  (§8), with admin authority structurally confined to a dedicated admin channel.
- All device interaction happens through a small, explicit, auditable tool surface.
- Destructive or on-air actions are gated; remote admin authority is enforced by
  the tool layer, not assumed from the agent's cooperation.
- Runs unattended on AWS Fargate inside a VPC with tailnet reach to the home node.

### Non-goals

- No multi-agent / triage split. A single Sonnet agent handles everything for now.
- No self-hosted sandbox. The agent runs in an Anthropic-managed cloud container;
  device access is exclusively via custom tools executed by the bridge.
- No general-purpose shell or web access for the agent.
- Not a general fleet-management platform. Remote administration is limited to a
  static, preconfigured node allowlist (§8) and is never expanded at runtime.

---

## 3. Architecture

```
                 Tailscale tailnet
  ┌───────────────┐                   ┌──────────────────────────────────┐
  │ MeshCore home │◄──── TCP :5000 ───►│  Fargate service (VPC)           │
  │ node          │   inbound events   │                                  │
  │ companion_    │                    │  ┌────────────────────────────┐  │
  │ radio_wifi    │                    │  │ meshcore-mcp — device layer │  │
  └───────┬───────┘                    │  │ holds the MeshCore conn.    │  │
          │ LoRa mesh                  │  └──────────────┬─────────────┘  │
          ▼                            │   MCP over stdio (subprocess)    │
  ┌───────────────┐                    │  ┌──────────────┴─────────────┐  │
  │ remote nodes  │                    │  │ elmer bridge               │  │
  │ (repeaters,   │                    │  │  MCP client · filter ·     │  │
  │  room servers)│                    │  │  coalescer · tool execs ·  │  │
  └───────────────┘                    │  │  admin authz · session mgr │  │
                                       │  └──────────────┬─────────────┘  │
                                       └─────────────────┼────────────────┘
                                                         │ HTTPS / SSE
                                                         ▼
                                       ┌──────────────────────────────────┐
                                       │ Claude Managed Agents (cloud)     │
                                       │  agent: Sonnet 4.6 · long-lived   │
                                       │  session · custom tools only      │
                                       └──────────────────────────────────┘
```

In production `meshcore-mcp` runs as a **local subprocess** the bridge spawns and
speaks MCP to over stdio (`StdioClientTransport` → the `meshcore-mcp` binary). In
tests the same server is embedded **in-process** — `createServer({ service })`
from `@dpup/meshcore-mcp` linked to the bridge's MCP `Client` over the SDK's
`InMemoryTransport`, with the `MeshService` backed by a `@dpup/meshcore-sim`
world and a `SimClock`. Nothing in the bridge above the MCP client knows which
wiring it got — the seam the offline test strategy hangs on (execution plan §4).

### Component responsibilities

| Component | Responsibility |
|---|---|
| **MeshCore home node** | The primary managed device. Runs `companion_radio_wifi`, advertised on the tailnet. The network's window onto the mesh. |
| **Remote nodes** | Repeaters / room servers the agent administers under §8 policy. Reached over the LoRa mesh via the home node, not directly. |
| **`meshcore-mcp`** | The device layer. An MCP server that holds the MeshCore connection and exposes the network as a tool/resource surface. Runs as a local subprocess of the bridge — never exposed to the cloud. Specified separately; see the `meshcore-mcp` spec. |
| **meshcore-elmer bridge** | Long-running Node.js service and the policy/conversation layer. An MCP client of `meshcore-mcp`; filters and coalesces events, owns the Anthropic session, executes the agent-facing tools (gating and admin authorization on top of `meshcore-mcp` calls), handles confirmations. |
| **Managed Agents session** | The reasoning layer. Decides whether and how to respond and act. Has no direct device access and never holds credentials — only the custom tools. |

### Why the bridge is always-on (not ephemeral)

meshcore-elmer is fundamentally a *listener*: inbound mesh messages arrive
asynchronously and must not be missed. An ephemeral per-check-in task cannot hold
the persistent MeshCore connection that `meshcore-mcp` maintains. The bridge and
its `meshcore-mcp` subprocess therefore run as a **long-running Fargate
service**.

The Anthropic **session** remains idle (and unbilled) between events — only the
bridge process is continuously up. Session-hour billing accrues solely while the
agent is actively `running`.

A cheaper poll-only alternative (ephemeral task on a schedule, no persistent
connection) is possible if inbound latency tolerance is high; it is **not** the
chosen design. Noted here only as a fallback.

---

## 4. Event flows

### 4.1 Inbound: mesh activity → agent

1. The bridge subscribes to `meshcore://traffic/live`. `meshcore-mcp` is
   **notify-then-pull**: a new event fires one `notifications/resources/updated`
   carrying only the uri — *not* the payload. On each notification the bridge
   pulls the new `TrafficEvent`s (§9.2) by calling `get_recent_traffic` with a
   `since` cursor and **dedupes by the monotonic `id`** (`"evt-N"`). The cursor
   is the last-seen `id`/`at`; dedupe-by-id is robust whether the underlying
   clock is wall-clock (prod) or virtual (sim). A startup read seeds the cursor.
2. The bridge's **relevance filter** decides — using fixed rules, *no LLM call* —
   whether the event warrants the agent. It keys off the event's structural
   provenance: drop `advert` / `raw` / `channelData` and any `direction: "out"`
   self-echo (§5.4); keep decrypt-verified `contact` and `channel` messages,
   subject to per-channel interest. Routine noise never reaches the agent.
3. A relevant event is appended to the **event log** with immutable provenance
   metadata (§7) and handed to the **coalescer** (§5), not the agent directly.
4. When the coalescer's window closes, the bridge sends one `user.message` event
   into the session containing the whole coalesced window.
5. The bridge streams the session. The agent reasons and may call custom tools.
6. Tool calls are executed by the bridge — its executors apply gating and policy,
   then delegate to `meshcore-mcp` (see §7) — and results are returned to the
   session as tool-result events.
7. The agent emits its reply decision (§5.3) and `session.status_idle`. The
   bridge logs the outcome and applies any refractory cooldown.

### 4.2 Outbound: scheduled administration

A timer (internal to the bridge, or AWS EventBridge Scheduler) periodically sends
a `user.message` such as: *"Periodic check: review node health and recent activity
since the last check; report anomalies; take corrective action only via approved
tools."* The agent pulls status via tools and decides whether to transmit.

Default cadence: **every 15 minutes**. This is a cost and noise lever — see §12.

### 4.3 Confirmation flow

On-air and state-changing tool calls (`send_mesh_message`, and home-node
`config`/`destructive`-tier `admin_command` such as `set-radio`) are gated by a
**permission policy**. When the agent calls a gated tool, the bridge holds the
call, surfaces it for approval (initial implementation: log + manual approve via
a control channel; later: auto-approve within policy bounds), and only then
executes. For `admin_command`, the surfaced approval includes the `dryRun: true`
preview `meshcore-mcp` synthesizes for the command.

Remote administration of other nodes shares this confirmation flow but adds the
admin-channel authority model on top — see §8.

---

## 5. Conversation policy

An under-appreciated property of a good conversational bot is **not replying**.
Bots are over-eager: they reply to the first of an intended three-message burst,
or insert themselves into crosstalk that humans were already resolving. On a
shared LoRa channel, where airtime is scarce and multi-hop latency is high, an
eager bot actively degrades the mesh.

### 5.1 Principle

Separate two decisions that over-eager bots collapse into one:

- **"When to think"** — temporal, handled by the bridge with cheap rules and
  timers. The coalescer (§5.2).
- **"Whether to speak"** — semantic, handled by the agent once invoked (§5.3).

Silence is the **default**. Replying is the action that must clear a bar.

### 5.2 Coalescing / debounce (bridge-side)

A relevant inbound event does not invoke the agent immediately. It enters a
per-thread buffer (keyed by channel id, or by contact for DMs) and starts a timer.

- **Trailing debounce.** A new event in the same thread resets the timer. This
  coalesces a sender's burst, and lets surrounding conversation settle.
- **Max-wait cap.** Pure trailing debounce can starve — a message every few
  seconds resets the timer forever. Cap it: the window fires at most `MAX_WAIT`
  after the *first* buffered event regardless of later activity.
- **Window sizing.** On LoRa the window is generous — tens of seconds. Multi-hop
  store-and-forward means a three-message burst can spread over a minute and
  arrive out of order. Size the window as a multiple of the mesh's typical
  round-trip; use a shorter window for directed messages and DMs (lower burst and
  crosstalk risk) and a longer one for ambient channel traffic.
- **Out-of-order.** Events carry timestamps; the agent is told messages in a
  window may not be in arrival order.
- **Turn manufacture.** Mesh chat has no turn structure. When the window closes,
  the bridge emits the whole buffer as one `user.message` — each message tagged
  with its provenance (sender, channel, RSSI/SNR, timestamp). The coalescer is, in
  effect, reconstructing turn boundaries from a turnless stream.
- **Crosstalk absorption.** Because the window captures everything on the thread
  during the cooldown — including a human answering the question — the agent sees
  whether a reply is still needed and can stand down.

### 5.3 The reply decision (agent-side)

When the agent is invoked on a coalesced window it emits an **explicit, logged
decision** with a one-line reason:

| Decision | Meaning | Effect |
|---|---|---|
| `reply` | A response adds clear value. | Transmit via `send_mesh_message` (subject to §4.3). |
| `ignore` | No response needed; matter is closed. | Silent. Buffer cleared. |
| `hold` | More may be coming, or the situation is unresolved. | Re-arm the buffer and wait; re-evaluate at a deadline. |

`ignore` must be a blessed, common outcome — not a failure mode. The system prompt
states plainly that most events warrant no reply. Logging the decision and reason
(even for `ignore`) is what makes the policy tunable. The decision is emitted as a
structured `report_outcome` tool call (§7), so it is reliably recorded rather than
parsed from free text.

### 5.4 Post-reply refractory period

Distinct from inbound debounce: after the bot transmits on a thread, a per-thread
cooldown (`REFRACTORY`) must elapse before it can transmit there again. This
bounds the bot's share of airtime and breaks feedback loops (bot reply → human
reply → bot reply). Pair it with hard **self-echo suppression**, two layers
deep: drop any event with `direction: "out"` (the bridge records its own
transmissions in the same buffer), *and* drop any event whose `sender` matches
the home node's own public key — matched as a **hex prefix**, since `sender` may
arrive as a `pubKeyPrefix` rather than the full key (§9.2). Treat recently
bot-touched threads with extra reluctance.

### 5.5 Priority lane

Because this is an emergency-comms context, a genuine distress or urgent message
must not sit in a debounce buffer. Configured priority keywords or message flags
**bypass coalescing** and reach the agent immediately with a minimal window. The
default posture is patient and quiet; the exception is fast.

### 5.6 Tunable parameters (starting points — tune in the field)

| Parameter | Default | Notes |
|---|---|---|
| `WINDOW_CHANNEL` | 30 s | Ambient channel traffic. |
| `WINDOW_DIRECTED` | 12 s | Directed messages and DMs. |
| `MAX_WAIT` | 90 s | Hard cap from first buffered event. |
| `REFRACTORY` | 120 s | Per-thread cooldown after a transmission. |
| `PRIORITY_WINDOW` | 3 s | Window for priority-lane events. |

---

## 6. The agent

Created once via the Managed Agents API and referenced by ID.

- **Model:** `claude-sonnet-4-6` — the current Sonnet, and what the §13 cost
  estimate assumes. `claude-opus-4-7` is available if the reasoning load proves
  to need it, at higher token cost; revisit only if the field shows Sonnet
  struggling with the reply decision.
- **Environment:** Anthropic-managed cloud container (default). The container is
  largely unused — all real work is custom tools — but an environment is required.
- **Tools:** custom tools only (§7, §8). Do **not** enable `agent_toolset_20260401`
  (no bash/file/web). This constrains the blast radius to exactly the defined
  tools.
- **Beta header:** all Managed Agents requests require `managed-agents-2026-04-01`.
  The SDK sets this automatically.

> **SDK surface — verified.** Confirmed against `@anthropic-ai/sdk@0.100.1`
> (`latest` as of 2026-05-29): the Managed Agents surface is present and matches
> this design — `client.beta.agents` (+ `.versions`), `client.beta.environments`,
> and `client.beta.sessions`, all sending the `managed-agents-2026-04-01` beta
> header automatically. A turn maps directly onto the SDK (§9.3): deliver the
> coalesced window with `beta.sessions.events.send(sessionId, { events: [{ type:
> "user.message", content: [{ type: "text", text }] }] })`, then run the turn
> with `beta.sessions.events.toolRunner(sessionId, { tools })` — an async-iterable
> that dispatches each `agent.custom_tool_use` to the bridge's handlers and posts
> the `user.custom_tool_result` back (the session sits idle, unbilled, awaiting
> the result — confirming §10's "idle is free"). The built-in
> `betaAgentToolset20260401` is exactly what we **omit** (custom tools only).
> **Action for M0/M2:** pin `@anthropic-ai/sdk` to a known-good `^0.100` and add a
> single live smoke test; the `AgentSession` seam (§9.3) still quarantines the
> dependency behind one adapter.

### System prompt (draft)

> You are the administrator of a MeshCore radio network operating in an
> emergency-communications context. You observe mesh activity and node health and
> act only through the tools provided. You cannot access any device by any other
> means.
>
> Principles:
> - Silence is the default. Most mesh events warrant no reply. Emitting no
>   response is a correct and common outcome; replying must clear a bar.
> - Be conservative about transmitting. Every `send_mesh_message` consumes airtime
>   on a shared LoRa channel. Keep messages short — bandwidth is scarce and
>   multi-hop latency is high.
> - Prefer observation and reporting over action. When unsure, report and wait.
> - For each coalesced window, emit a decision — `reply`, `ignore`, or `hold` —
>   with a one-line reason.
> - Remote administration of other nodes is honored only when the request arrives
>   on the designated admin channel. Read-only diagnostics on allowlisted nodes
>   are also permitted during your scheduled checks. Decline admin-shaped requests
>   that arrive anywhere else and briefly explain why. Not every message on the
>   admin channel is a command — use judgment to tell directives from ordinary
>   conversation.
> - Never change radio configuration unless explicitly instructed and confirmed.
> - You maintain memory across interactions; reference prior context rather than
>   re-deriving it.

The prompt is drafted at M3 (when the tools it references exist) and refined
against the maintainer's writing-style guide at M5, alongside the conversation
policy it must speak to.

The full prompt is maintained as a separate artifact. Beyond the principles above
it defines the agent's **voice**: a lowercase resting register, with hard
exceptions that preserve case for identifiers (callsigns, node names), technical
terms and units, and emergency content. The agent adapts its *register* (formality
and energy) to the observed conversation, but never its length or its calm
temperament.

---

## 7. Custom tool contracts (the agent-facing facade)

These are the tools the **agent** sees — a gated, policy-aware facade. The bridge
executes them: each handler applies any gating or policy and then delegates to
`meshcore-mcp` (the device layer) over the MCP client. Tool definitions follow
the Managed Agents custom-tool schema (JSON Schema input). The handler column
names the underlying `meshcore-mcp` tool/resource (the surface pinned in §9.2);
its full reference is `@dpup/meshcore-mcp`'s `docs/api.md`.

The facade is deliberately **not** a 1:1 pass-through of `meshcore-mcp`'s tools.
It is the narrower, agent-shaped subset, with the policy layer (gating, admin
authority) wrapped around it. The agent never sees `meshcore-mcp`'s tools
directly.

| Tool | Input | Bridge handler | Gated? |
|---|---|---|---|
| `get_node_status` | none | `meshcore-mcp` `get_node_health` (home node) | no |
| `get_contacts` | none | `meshcore-mcp` `survey_mesh` / `meshcore://contacts` | no |
| `get_recent_activity` | `since` (relative duration like `"30m"`, preferred; or ISO ts) | recent messages/adverts from the event log; mirrors `meshcore-mcp` `get_recent_traffic` | no |
| `get_telemetry` | `contact` | `meshcore-mcp` `get_node_health` for the contact's node | no |
| `send_mesh_message` | `target` (contact pubkey or channel), `text` | `meshcore-mcp` `send_message` | **yes** |
| `admin_command` | `target_node`, `command`, `params?` | `meshcore-mcp` `admin` — authority-gated by tier + turn context (§8) | **yes** |
| `report_outcome` | `decision` (reply/ignore/hold), `reason` | bridge records the turn decision (§5.3); no device action | no |

`report_outcome` is a **control tool, not a device tool**: it never touches
`meshcore-mcp`. The agent must call it exactly once at the end of every turn as
the structured terminator for the conversation policy (§5.3).

`admin_command` is the **single** state-changing administration facade and covers
the home node too — the spec's earlier separate `set_radio_config` collapses into
`admin_command(target_node = <home>, command = "set-radio", params = {…})`,
since `meshcore-mcp` already models radio config as a `config`-tier `admin`
command with a home path. Its authority model — including the home node's own
entry on the per-node policy table — is §8. Channel slot management
(`set_channel` / `delete_channel`) exists in `meshcore-mcp` but is **out of scope
for v1** and is not surfaced to the agent.

Notes:

- **Two senses of "confirm" — do not conflate.** `meshcore-mcp`'s `send_message`
  has a `confirm` flag meaning *wait for the delivery ack and report round-trip*.
  That is unrelated to the bridge's §4.3 **confirmation flow** (human approval of
  a gated call). The facade may pass `confirm` through for delivery reporting; it
  is never the authorization gate.
- The **event log** (`eventlog.ts`) keeps a rolling record of recent mesh events,
  fed by the live-traffic pull (§4.1). Each entry is a `TrafficEvent` (§9.2)
  carrying **immutable provenance**: the monotonic `id`, `sender` (hex prefix or
  full key), `channelIdx`, `kind`, `decryptVerified` flag, RSSI/SNR, and the
  injected-clock `at`. This log serves `get_recent_activity` and supplies the
  provenance tags on coalesced windows (§5.2). The `channelIdx` of a triggering
  window is what establishes the **turn context** the §8 admin gate checks
  against.
- Tool inputs and outputs must be JSON-serializable and compact. Summarize large
  results rather than dumping raw frames.
- Read tools (`get_*`) never transmit on the air; only `send_mesh_message` and
  `admin_command` do (and `meshcore-mcp`'s `trace_path`, if later surfaced).

---

## 8. Remote node administration

This section extends meshcore-elmer from administering one node to administering a
**preapproved set of remote nodes** (repeaters, room servers) over the mesh.
Cross-node diagnostics are the high-value, low-risk core of this capability.
State-changing remote admin crosses a privilege boundary, and its constraint is
**structural and tool-enforced** — not dependent on the agent behaving well.

### 8.1 Threat model

The agent's inputs are mesh messages: arbitrary, attacker-influenceable text from
anyone with a radio in range. An agent that reads untrusted radio traffic *and*
can issue privileged commands to shared infrastructure is a prompt-injection
surface. The mitigation: admin commands are structurally confined to a single
private channel, and the tool layer — not the agent — enforces that confinement.
An admin-shaped message on any public channel cannot reach the admin tools at all.

### 8.2 The admin channel

One designated, **private MeshCore channel is the admin channel**. It is a closed
channel whose shared secret is held only by authorized operators.

- **Authority model.** A message on the admin channel carries admin authority
  because possession of the channel secret — required to post a decrypt-verified
  message there — is the membership credential. Membership of the admin channel
  *is* the set of operators authorized to direct remote administration. No
  separate per-sender allowlist is needed.
- **Sole locus.** Admin commands are honored *only* from the admin channel. The
  same command on a public channel, on another private channel, or in a DM does
  not carry admin authority. The admin channel is the one and only place
  administration is permitted.
- **Not every message is a command.** Operators also converse on the admin
  channel. Distinguishing a directive from chatter is the agent's semantic
  judgment (Layer 1, §8.3). The channel gate governs *where* admin is possible,
  not *what* counts as a command.

### 8.3 Two-layer enforcement

- **Layer 1 — agent knowledge (advisory).** The agent knows admin is
  admin-channel-only. It declines admin-shaped requests arriving elsewhere with a
  brief explanation, and on the admin channel uses judgment about which messages
  are actual directives. This is UX and efficiency, not security.
- **Layer 2 — tool enforcement (the boundary).** The bridge permits state-changing
  admin tool calls only when the current turn's triggering window came from the
  admin channel. This holds regardless of what the agent intends.

### 8.4 Mechanism: turn-scoped channel authority

The agent never sees admin passwords. It calls admin tools by **node identity**;
node admin credentials live in `meshcore-mcp`'s configuration (its
`MESHCORE_NODE_PASSWORDS` / `MESHCORE_LOGIN_PASSWORD`, or their `*_FILE`
variants), applied by `meshcore-mcp`'s `CredentialsProvider` when it performs the
remote login. Passwords stay out of the context window, the session transcript,
the bridge, and logs — neither the agent nor the bridge ever handles them. This
is exactly the division `meshcore-mcp` already implements; the bridge adds only
the authority gate on top.

The bridge maintains, for each agent turn, a **turn context** describing the
thread that opened it (windows are per-thread, so exactly one): its `kind`
(`channel` / `contact` / `autonomous`), the `channelIdx` for a channel window,
and whether it was `decryptVerified`. `autonomous` is the scheduled check-in with
no triggering message. See `TurnContext` in §9.3.

Admin facade signature:

```
admin_command(target_node: string, command: string, params?: object)
```

`command` must name one of `meshcore-mcp`'s enumerated `admin` commands; `params`
matches that command's schema. No authorization parameter — the bridge already
knows the turn's channel; there is nothing for the agent to assert or fabricate.

Tool handler algorithm:

1. **Target check.** `target_node` must be on the static admin node allowlist
   (the home node is an implicit, always-present entry — see §8.6). Otherwise
   reject.
2. **Tier classification — local, no device round-trip.** Look the command up in
   `ADMIN_COMMANDS` (imported from `@dpup/meshcore-mcp`) and read its `RiskTier`
   (`read | benign | config | sensitive | destructive`). An unknown command is
   rejected here with the valid list. The tier is statically known from the
   command name, so classification never contacts the device.
3. **Authority from turn context.**
   - `kind === "channel"` **and** `channelIdx === adminChannelIdx` **and**
     `decryptVerified` → **operator authority**.
   - `kind === "autonomous"` → **autonomous authority**.
   - Anything else — a public/other channel, a DM (`kind === "contact"`), or an
     unverified admin-channel datagram — → **no authority** → reject.
4. **Policy check.** Look up the per-node policy (§8.6): is this `RiskTier`
   permitted for `target_node` under this authority?
5. **Execute or confirm.** If permitted outright, the handler calls
   `meshcore-mcp`'s `admin` tool (`admin(target_node, command, params)`). If
   permitted-with-confirmation, route through the confirmation flow (§4.3) first
   — using `admin`'s `dryRun: true` to surface the synthesized preview for the
   approver. If rejected, return a brief reason to the agent.
6. **Audit.** Record the call and outcome — including rejections — per §8.7.

Note the clean division of labor: `meshcore-mcp`'s `admin` is **ungated** — it
classifies, validates, injects credentials, and dispatches, but enforces no
channel policy. The admin-channel gate (Layer 2, §8.3) is **entirely the
bridge's**, applied before the `admin` call is ever made.

### 8.5 Command tiers

The bridge does **not** invent its own tier taxonomy — it adopts the five
`RiskTier`s `meshcore-mcp` already assigns to each enumerated command, so the
classification is the device layer's single source of truth (`ADMIN_COMMANDS`)
rather than a parallel table that can drift. The 16 commands as shipped in
`meshcore-mcp` v0.1.x:

| `RiskTier` | Commands (scope) | Risk |
|---|---|---|
| **read** | *(none in the `admin` set — node queries are the `get_*` read tools)* | None on air. |
| **benign** | `advert`, `sync-time` (home+remote); `log-start`, `log-stop` (remote) | Low. Airtime / housekeeping, no destructive state change. |
| **config** | `set-tx-power`, `set-radio`, `set-name`, `set-location` (home+remote); `set-repeat`, `set-dutycycle` (remote) | High. A wrong frequency, SF, or `set-repeat off` can take the node off the mesh — potentially severing your only path to reach and fix it. |
| **sensitive** | `set-admin-password`, `set-permission` (remote) | Severe. Touches credentials / access control; `set-admin-password` is `secret` (never retained). |
| **destructive** | `reboot` (home+remote); `log-erase`, `clear-stats`, `remove-neighbor` (remote) | Medium–high. Brief outage (`reboot`) or irreversible data loss (the `log`/`stats` erases). |

Two consequences worth stating: `meshcore-mcp` exposes **no** factory-reset or
firmware command, so those §15 "irreversible" worries are simply not in the
surface; and `reboot` is classed `destructive`, not a softer "reversible
disruption" — the per-node policy (§8.6) is keyed on these five tiers exactly.

### 8.6 Per-node policy

Each allowlisted node has a policy mapping each `RiskTier` (§8.5) to a
**required authority**, one of: `autonomous`, `operator`, `operator + confirm`,
`never`. Resolution at step 4 of §8.4: the call is permitted iff the turn's
authority **meets or exceeds** the tier's requirement (`autonomous` calls satisfy
an `operator` requirement only if the policy says `autonomous`; an `operator`
turn satisfies `autonomous`/`operator`; `operator + confirm` additionally routes
through §4.3; `never` always rejects).

Example (a remote repeater you solely own):

```
node "rocky-ridge":
  benign:      autonomous     # advert, sync-time, log start/stop
  config:      operator + confirm
  sensitive:   never
  destructive: operator       # reboot, clear-stats, log-erase, remove-neighbor
```

The **home node** is an implicit, always-present entry (it is not "remote", but
config changes on it are just as dangerous — a bad `set-radio` cuts the bridge's
own path to the mesh). A conservative home default: `benign: autonomous`,
`config: operator + confirm`, `destructive: operator`, `sensitive: never`.

Fork on ownership: if a node is **solely yours**, the example above is
reasonable. If it is **shared infrastructure** other operators depend on, every
state-changing tier (`config`, `sensitive`, `destructive`) should be
`operator + confirm` or `never`, and that requirement must be non-relaxable,
regardless of trust in the agent. Defaults must fail closed: an unspecified tier
is treated as `never`.

### 8.7 Static configuration and audit

- The **admin node allowlist** and the **identity of the admin channel** are
  static configuration. Neither is ever inferred from mesh traffic — a message
  claiming that a node or channel should be trusted is ignored as an authority
  source.
- **How the admin channel is identified.** On the wire a channel is a numeric
  **slot index** (`TrafficEvent.channelIdx`), not a stable string id, and the
  *decryption* of channel traffic is `meshcore-mcp`'s job — it holds the
  configured channel secrets and sets `decryptVerified` + `channelIdx` on each
  event. The bridge therefore never handles the admin channel's secret key. It
  names the admin channel in config (by channel **name**, or directly by index)
  and resolves it to an `adminChannelIdx` **once at startup** via the
  `meshcore://channels` resource; the §8.4 gate then compares the turn's
  `channelIdx` to that resolved index. If the named channel is absent at startup,
  the bridge fails closed (no operator authority is ever granted) and alerts.
- Collapsing to a single channel boundary concentrates risk: the admin channel's
  secret key (held in `meshcore-mcp`'s channel config, not the bridge) is the one
  credential protecting all remote administration. Treat it with the same care as
  the node admin passwords — limit who holds it, distribute it deliberately, and
  have a rotation plan.
- Every admin tool invocation produces a **durable audit record**: target node,
  command, tier, authority, turn context (the triggering channel), the agent's
  stated reasoning, and outcome. Rejections are logged too. If a repeater drops,
  the audit log must answer "did the bot do that."

---

## 9. Interfaces

The contracts below are the seams a coding agent implements against —
**interface signatures, not implementations**; bodies are deliberately omitted.
The Managed Agents API itself is externally documented and not restated here.
These are meshcore-elmer's own interfaces, expressed in TypeScript.

### 9.1 Configuration

```ts
interface ElmerConfig {
  anthropicApiKey: string;
  agentId?: string;         // from bootstrap; persisted externally
  environmentId?: string;   // from bootstrap; persisted externally
  sessionId?: string;       // the long-lived session; persisted to reattach
  model: string;            // default "claude-sonnet-4-6"

  // The meshcore-mcp subprocess: how the bridge launches the device layer.
  // command/args spawn the `meshcore-mcp` binary; env carries the device
  // transport (MESHCORE_HOST/PORT — the home node's tailnet IP / TCP port,
  // 5000 default) and the credentials/channel secrets meshcore-mcp owns. The
  // bridge passes these through; it never reads node passwords or channel keys.
  mcp: { command: string; args: string[]; env: Record<string, string> };

  // §8 — the sole channel admin commands are honored from. Named here (by
  // channel name, or "#<index>"); resolved to a numeric channelIdx at startup
  // via meshcore://channels. The home node's public key, used for self-echo
  // suppression (§5.4), is read at startup from get_node_status.
  adminChannel: string;

  // §8.6 — static admin node allowlist and per-node tier→authority policy.
  adminPolicy: Record<string, Partial<Record<RiskTier, Authority>>>;
}

type Authority = "autonomous" | "operator" | "operator+confirm" | "never";
// RiskTier is imported from @dpup/meshcore-mcp (§8.5).
```

### 9.2 MeshCore device boundary

The device boundary is the **`meshcore-mcp` server** — its full tool and resource
surface is `@dpup/meshcore-mcp`'s `docs/api.md`, not restated here. `meshcore-elmer`
is an MCP client of it, and additionally **imports its published types and the
`ADMIN_COMMANDS` registry** (`@dpup/meshcore-mcp` is an npm package) for
compile-time types and local tier classification (§8.4) — it does not redefine
device shapes.

The one device-side shape this spec pins is the inbound event the bridge consumes
(by pulling `get_recent_traffic` after a live-traffic notification, §4.1). It is
`meshcore-mcp`'s **`TrafficEvent`**, imported verbatim — its provenance fields are
load-bearing for the coalesced-window tags (§5.2), the self-echo suppression
(§5.4), and the admin-channel gate (§8). The shape (do **not** redeclare it):

```ts
import type { TrafficEvent, TrafficKind } from "@dpup/meshcore-mcp";

// TrafficKind = "contact" | "channel" | "channelData" | "advert" | "raw"
// interface TrafficEvent {
//   id: string;               // monotonic, e.g. "evt-1" — the dedupe cursor (§4.1)
//   at: number;               // injected-clock ms, NOT an ISO string
//   kind: TrafficKind;        // structural provenance axis (drives the filter §4.1)
//   decryptVerified: boolean; // structural: true only for contact/channel
//   channelIdx?: number;      // slot index, channel-scoped events only — §8 gate
//   sender?: string;          // hex pubKeyPrefix OR full publicKey, where known
//   text?: string;            // verified messages only
//   rssi?: number;
//   snr?: number;
//   direction?: "in" | "out"; // "out" = a message WE sent — the self-echo (§5.4)
// }
```

The shift from the v0.7 sketch (a `MeshEvent` with required `senderPublicKey`,
string `channelId`, and `receivedAtIso`) is real and load-bearing: `sender`,
`channelIdx`, and `text` are **optional**; channel identity is a **numeric**
slot index; time is **injected-clock ms**; and `kind` / `direction` (absent from
the sketch) are exactly what the filter and self-echo logic key on.

### 9.3 Tool and turn contract

```ts
// A custom tool as declared in the agent configuration.
interface CustomToolDef {
  type: "custom";
  name: string;
  description: string;
  input_schema: Record<string, unknown>;  // JSON Schema
}

// Threaded into every tool call — the §8 turn context. The admin gate keys on
// these three: operator authority requires kind === "channel" &&
// channelIdx === adminChannelIdx && decryptVerified. A DM is kind "contact"
// (never operator). "autonomous" is a scheduled check with no triggering message.
interface TurnContext {
  kind: "channel" | "contact" | "autonomous";
  channelIdx?: number;     // present for kind === "channel"
  contactKey?: string;     // present for kind === "contact"
  decryptVerified?: boolean;
}

// The agent's per-turn decision (§5.3), emitted via the report_outcome tool.
interface TurnOutcome {
  decision: "reply" | "ignore" | "hold";
  reason: string;
}

interface ToolResult { content: string; outcome?: TurnOutcome; }
type ToolExecutor = (name: string, input: unknown, ctx: TurnContext) => Promise<ToolResult>;

// The result of running one turn (one coalesced window or one scheduled check).
interface TurnResult { outcome: TurnOutcome | null; text: string[]; }

// The reasoning core, behind one interface. Deliver `userMessage` (a coalesced
// window or a scheduled prompt) into the long-lived session, stream the agent's
// turn, dispatch each tool call through `executor` (which applies policy + the
// turn context), and resolve when the agent calls report_outcome / goes idle.
// This is the seam that quarantines the cloud dependency. The production
// implementation drives Claude Managed Agents via @anthropic-ai/sdk (verified
// against 0.100.1, §6): `beta.sessions.events.send` delivers `userMessage` as a
// `user.message` event, and `beta.sessions.events.toolRunner` streams the turn,
// dispatching each `agent.custom_tool_use` through `executor` and posting the
// `user.custom_tool_result` back. A scripted fake drives deterministic offline
// tests against the sim (execution plan §4).
interface AgentSession {
  runTurn(userMessage: string, ctx: TurnContext, executor: ToolExecutor): Promise<TurnResult>;
}
```

These groups — configuration, the `meshcore-mcp` boundary, the tool/turn
contract, and the `AgentSession` seam — are the stable surfaces. Component
internals (the coalescer, event log, permission gating, admin authorization, and
the choice of orchestrator behind `AgentSession`) are free to change behind them.

---

## 10. Session lifecycle

- **Create once:** agent and environment are created once (script or first-run
  bootstrap) and their IDs persisted in config / parameter store.
- **One long-lived session:** the bridge creates a single session at startup and
  reuses it. The session persists conversation history and accumulates the
  agent's working memory of the network.
- **Idle is free:** the session sits `idle` between events at no runtime cost.
- **Resume:** if the bridge restarts, it reattaches to the existing session by ID
  rather than creating a new one, preserving context.
- **Mid-session updates:** tool and MCP-server config can be updated on a session
  while it is `idle` without a new agent version. The model cannot be changed
  mid-session — it is fixed per agent.
- **Recycling:** as a safeguard against unbounded context growth, support
  recreating the session on a schedule (e.g., weekly), seeding the new session
  with a handoff summary. Configurable; default off until needed.

---

## 11. Repository structure (target)

```
meshcore-elmer/
  src/
    index.ts                 # entrypoint; wires bridge + session + supervisor (SystemClock)
    config.ts                # env-driven ElmerConfig (§9.1), validated at startup
    meshcore/
      mcp-client.ts          # MCP client: subprocess(stdio) | in-process(sim) transport;
                             #   subscribe + notify-then-pull + dedupe by id (§4.1)
      filter.ts              # relevance filter (fixed rules, no LLM): kind/direction/verified
      coalescer.ts           # per-thread debounce/coalescing buffer, on the injected Clock (§5)
      eventlog.ts            # rolling TrafficEvent log; immutable provenance
    agent/
      bootstrap.ts           # create/fetch agent + environment (idempotent)
      session.ts             # AgentSession interface + ManagedAgentSession (create/reattach)
      stream.ts              # Managed Agents SSE stream → tool-call dispatch
      tools.ts               # agent-facing custom tool defs + executors (facade over meshcore-mcp)
      prompt.ts              # system prompt (the separate artifact)
    admin/
      policy.ts              # allowlist; adminChannel→channelIdx resolution; per-node tier→authority
      authz.ts               # turn-context authority resolution + channel gate (§8.4)
      commands.ts            # tier classification via imported ADMIN_COMMANDS (§8.5)
    bridge.ts                # inbound + outbound orchestration loop
    supervisor.ts            # scheduled check-ins (internal timer, or external EventBridge)
    confirm.ts               # confirmation flow for gated tools (§4.3)
  test/
    helpers/sim-server.ts    # sim world → MeshCoreClient → createServer → InMemoryTransport
    helpers/fake-session.ts  # scripted AgentSession for deterministic policy tests
  Dockerfile
  package.json
  tsconfig.json
  infra/                     # Fargate task def, networking (CDK or Terraform)
```

The injectable `Clock` (`SystemClock` in prod, `@dpup/meshcore-sim`'s `SimClock`
in tests) is **imported from `@dpup/meshcore-mcp`** — the same contract the device
layer uses — and threaded into the coalescer, refractory, supervisor, and event
log. Nothing in the bridge calls `Date.now()` directly; that is what lets the sim
drive the time-domain conversation policy in virtual time (execution plan §4).

`meshcore-mcp` is a **separate repository** (the device layer, including the
MeshCore connection and auto-reconnect). The `meshcore-elmer` tree above is the
policy/conversation layer: it consumes `meshcore-mcp` over MCP at runtime and
imports its published types + `ADMIN_COMMANDS` at build time.

---

## 12. AWS deployment

- **Compute:** one Fargate **service**, minimum task size (0.25 vCPU / 0.5 GB).
  The task runs both the bridge and `meshcore-mcp` (a local co-process).
- **Networking:** place the task in a **public subnet with a public IP**. It needs
  egress to `api.anthropic.com`; a public subnet avoids a NAT Gateway
  (~$32/mo) entirely. Internal routing to the node stays on the tailnet.
- **Tailnet reach:** either (a) rely on an existing VPC↔tailnet route (Tailscale
  subnet router) so the task reaches the home node's tailnet IP directly, or (b)
  run Tailscale in the task (sidecar or `tsnet`). Confirm which with the
  maintainer; the home node's tailnet IP and port are required config.
- **Secrets:** the Anthropic API key (used by the bridge) and the MeshCore
  credentials — node admin passwords and channel keys, including the admin
  channel key (used by `meshcore-mcp`) — in AWS Secrets Manager / SSM Parameter
  Store, injected as env vars. The agent never receives any of these (§8.4).
- **Scheduled check-ins:** either an internal timer in `supervisor.ts` or an
  EventBridge Scheduler rule invoking a lightweight endpoint on the service.
- **Observability:** structured logs to CloudWatch. Alert on: meshcore
  disconnection beyond backoff threshold, session `terminated` status, repeated
  tool failures, and any rejected admin call.

---

## 13. Cost estimate

Recurring monthly cost, Sonnet 4.6 for everything, ~15-minute check-in cadence:

| Line item | Estimate |
|---|---|
| Managed Agents session runtime ($0.08/session-hour, idle free) | ~$1 |
| Tokens (Sonnet 4.6, prompt caching on) | ~$20–40 |
| Fargate service (always-on, 0.25 vCPU / 0.5 GB) | ~$9 |
| EventBridge + data transfer | ~$0 |
| NAT Gateway (avoided via public subnet) | $0 |
| **Total** | **~$30–50/mo** |

Cost levers, in order of impact:

1. **Check-in cadence** — token spend scales roughly linearly with it. Prefer
   event-driven waking over frequent polling.
2. **Relevance filter + coalescing** — every event reaching the agent costs
   tokens. A tight filter is the cheapest optimization, and coalescing a burst
   into one invocation is one Sonnet run instead of several.
3. **Prompt caching** — keep the system prompt and tool schemas stable so they
   cache; cached input reads are ~90% cheaper.
4. **Context discipline** — keep tool outputs compact; use session recycling
   (§10) to prevent context bloat.

---

## 14. Implementation milestones

`meshcore-mcp`, `meshcore-ts`, and `meshcore-sim` are **built prerequisites**;
the milestones below are `meshcore-elmer`'s. The companion
`2026-05-29-execution-plan.md` is the **authoritative** sequence — it expands
each milestone with its acceptance test and orders the work so that everything
except the live session and the deploy is built and tested **offline against the
sim** (via the `AgentSession` fake and the in-process `meshcore-mcp`). This table
is the overview.

| ID | Milestone | Done when |
|---|---|---|
| M0 | TS scaffold + sim-backed `meshcore-mcp` integration | Project builds; the bridge's MCP client reaches `meshcore-mcp` both in-process (sim) and as a stdio subprocess, and reads node status / survey. |
| M1 | Inbound ingestion | Live-traffic notify-then-pull working: `TrafficEvent`s pulled + deduped, filtered by kind/direction/verified, logged with provenance. On the injected clock. No agent yet. |
| M2 | `AgentSession` + Managed Agents | The `AgentSession` seam exists with a scripted **fake**; the real `ManagedAgentSession` (agent + environment + session bootstrap) round-trips one `user.message` and parses the stream. **Gated on the §6 SDK verification.** |
| M3 | Custom tool facade | Agent-facing tools defined; executors delegate to `meshcore-mcp`; tool-use dispatched and results returned. Driven end-to-end by the fake session against the sim. |
| M4 | End-to-end inbound | A mesh message flows filter → session → agent → `send_mesh_message` → reply on the (sim) mesh — first with the fake, then a smoke test with the live session. |
| M5 | Conversation policy | Coalescer (trailing debounce + max-wait), `reply`/`hold`/`ignore` contract, refractory cooldown, priority lane, self-echo suppression — all driven in virtual time by `SimClock`. |
| M6 | Scheduled check-ins | Supervisor triggers periodic health-summary runs (autonomous turn context). |
| M7 | Gating + confirmation (home node) | `send_mesh_message` and home-node `config`-tier `admin_command` gated; the §4.3 confirmation flow (with `dryRun` preview) works. |
| M8 | Remote node administration | `admin_command` with admin-channel-scoped authority, per-node tier→authority policy, local tier classification, `meshcore-mcp` credential injection, durable audit log — adversarial cases driven by the sim. |
| M9 | Deploy | Running on Fargate with tailnet reach, secrets wired, CloudWatch alerts live. |

---

## 15. Open questions — confirm before / during implementation

1. **Node firmware & address.** Confirm the home node runs `companion_radio_wifi`,
   reachable on the tailnet at a known IP and port (5000 default).
2. **Tailnet reach from Fargate.** VPC subnet router vs. Tailscale-in-task?
3. **`meshcore-mcp` surface.** ✅ **Resolved.** The device library is built and
   published (`@dpup/meshcore-mcp` v0.1.x). The inbound event is `TrafficEvent`
   (§9.2); send/admin are `send_message` / the enumerated `admin` tool (§7, §8.5);
   per-message channel identity is the numeric `channelIdx` and decrypt-verify is
   the structural `decryptVerified` flag (§8.4). All pinned in this revision.
4. **Anthropic TS SDK / Managed Agents.** ✅ **Resolved.** Verified present in
   `@anthropic-ai/sdk@0.100.1` (`beta.agents` / `beta.environments` /
   `beta.sessions`, `managed-agents-2026-04-01`); the turn maps onto
   `beta.sessions.events.send` + `toolRunner` (§6, §9.3). Remaining action is
   operational, not a risk: pin the version and add one live smoke test.
5. **Admin channel.** Designate which private channel is the admin channel (a
   `meshcore-mcp`-configured channel, by name or slot). Note the corrected
   mechanism (§8.7): the bridge identifies it by the `channelIdx` it resolves at
   startup; the channel **secret** lives in `meshcore-mcp`'s channel config, not
   the bridge. Confirm the channel exists on the home node and that operators
   hold its key.
6. **Per-node policy.** Define the tier→authority policy for each admin-allowlisted
   node, and whether each node is solely owned or shared infrastructure (§8.6).
7. **Conversation tunables.** Confirm starting values for the §5.6 parameters and
   the priority-lane keyword/flag set.
8. **Confirmation channel.** How gated calls are surfaced for approval initially —
   log-and-CLI, a control message, a separate channel.
9. **Predecessor behavior — nothing to port.** `meshcore-elmer` is a fresh
   project (§1); there is no prior `meshcore-elmer` to migrate. The rule-based
   `checkmate` runs on Meshtastic and is unrelated — not a codebase to port from.
   If any of its operator-facing conventions (command words, known-contact
   handling) are worth echoing, raise them explicitly; the default is to design
   fresh, not to preserve.

---

## Appendix A — Alternative orchestrator: Hermes Agent

The body of this document specs meshcore-elmer on **Claude Managed Agents**. This
appendix works through the same system with **Hermes Agent** (Nous Research) as
the orchestrator instead, and shows where the pieces have to move. It is a
genuine alternative, not a footnote — the choice between the two is a real fork.

### A.1 What changes at the root

Hermes Agent is an open-source **Python** agent framework that you *run
yourself*. It is the orchestrator: the agent loop, the persistent memory, the
scheduler, the subagent machinery. It is provider-agnostic for the underlying
model.

That inverts the hosting model. Managed Agents has Anthropic host the loop,
state, and sandbox; the bridge exists *because* the agent lives in Anthropic's
cloud and something local must hold the radio and relay to it. With Hermes the
orchestrator runs on your own infrastructure — so the radio connection, the
tools, the agent, and the memory can all live in **one process**. The
bridge/agent split that the main spec is forced into largely dissolves.

### A.2 The pieces, re-fitted

- **Orchestrator, loop, state.** Hermes, running on your infrastructure,
  replaces the Managed Agents session (§10) outright. "Long-lived" becomes:
  keep the Hermes process up, on a durable memory volume.
- **Language.** Python. Hermes is a Python framework and its tools are typed
  Python functions — so this variant builds `meshcore-elmer` in **Python**
  instead of the main spec's TypeScript. (There is no prior `meshcore-elmer`
  codebase in either language — §1; this is a language *choice* for a fresh
  build, not a continuation.) The MeshCore device library is encapsulated in
  `meshcore-mcp` regardless of orchestrator — see below — so it is not a factor
  in the language choice either way.
- **MeshCore transport.** The device layer is `meshcore-mcp`, the same MCP server
  the Managed Agents path uses — Hermes consumes it directly as a local
  `mcp_servers` entry. So the device integration is *shared*, not a
  Hermes-specific build. What remains Hermes-side is a thin adapter that bridges
  `meshcore-mcp`'s live-traffic subscription into a Hermes turn and applies the
  conversation policy. (Hermes's gateway speaks 20+ platforms but not MeshCore;
  `meshcore-mcp` is how MeshCore is reached.)
- **Tools (§7, §8).** Device tools come from `meshcore-mcp` via the `mcp_servers`
  entry. meshcore-elmer's *policy* surface — the gated `admin_command` facade,
  `report_outcome` — is registered with Hermes as Python functions. The
  admin-channel gate is still deterministic code in that facade — equally strong,
  because the model can only ever call registered tools, not run arbitrary code.
- **Conversation policy (§5).** Unchanged in intent. The debounce/coalescer
  lives in the Hermes-side transport adapter, pre-processing inbound traffic
  before handing Hermes a turn.
- **Scheduling (§4.2).** Native. Hermes has built-in cron, so the EventBridge /
  supervisor disappears.
- **Memory / session lifecycle (§10).** Hermes's persistent local memory and
  skills replace the cloud session and its checkpoints. Durability is a
  persistent volume rather than a server-side session id.

### A.3 New decisions this world forces

- **Toolset hardening — do not skip.** Hermes ships maximalist: terminal/shell,
  `execute_code`, file operations, browser, web. meshcore-elmer must run a
  deliberately *minimized* Hermes — built-in toolset disabled, only the MeshCore
  tools exposed. The main spec gets this for free (custom tools only, by
  construction); here it is an explicit configuration step that is dangerous to
  miss.
- **Skill-creation governance.** Hermes's signature feature is a self-improving
  loop that auto-generates and rewrites its own skills. For an
  infrastructure-administration agent that is in direct tension with §8's
  deterministic, auditable ethos. Keep the memory (network state, incident
  history); constrain or disable autonomous skill creation and self-modification.
  Predictability over self-evolution.
- **Model choice.** Provider-agnostic. Three postures: (a) a frontier model via
  API — Hermes driving Claude (e.g. through OpenRouter) or another strong
  function-calling model: best reasoning, still cloud-dependent; (b) a Nous
  Hermes model via Nous Portal / OpenRouter; (c) a local GGUF model via
  llama-server or vLLM — no cloud LLM dependency, but it needs a GPU.
- **Deployment.** Hermes runs on local / Docker / SSH / Modal / Daytona /
  Vercel Sandbox / Singularity. Docker-on-Fargate mirrors the main spec; Modal is
  natively supported and hibernates when idle. Tailnet reach to the home node is
  unchanged from §12.

### A.4 What you gain, what you give up

Gain:

- No cloud round-trip for the agent loop; the orchestrator and policy layer run
  on your own infrastructure.
- Native scheduling, persistent memory, and subagents.
- Provider freedom — including the option of a fully local model.
- A Python build, if Python is preferred for this project (not a continuation of
  any existing codebase — there is none; see §1).

Give up:

- **You own operations** — uptime, patching, and a young, fast-moving framework
  with heavy version churn. Managed Agents is a managed service; Hermes is yours
  to run.
- **The built-in security posture.** Managed Agents is custom-tools-only by
  construction; Hermes is maximalist by default and must be deliberately
  hardened down to match.
- **Frontier model quality** becomes a choice you make and pay for or host,
  rather than a given.

### A.5 The real axis of the decision: cloud dependence

The orchestrator brand is not the interesting question — cloud dependence is.
For an *emergency-communications* tool the tension is genuine: the network
exists for when normal infrastructure fails, and a node-administration agent
that dies when the internet dies is backwards. Hermes makes a fully
offline-capable meshcore-elmer *possible* — a local model, and (going further)
compute co-located with the mesh — in a way Managed Agents structurally cannot.

Be clear-eyed about the limits of that. The win only materializes in the
local-model, colocated configuration. Hermes on AWS with an API model has the
same cloud dependency as the main spec, just a different vendor — and it loops
back to the project's original constraint that there is no colocated compute
today. So the honest framing: **Managed Agents is the faster, lower-operations
path to a cloud-dependent meshcore-elmer; Hermes is the path that keeps the
offline-capable, sovereign version on the table** — at the cost of more
infrastructure to own and operate.

### A.6 Open questions specific to this variant

1. Whether Hermes consumes `meshcore-mcp` cleanly as a local `mcp_servers`
   entry — in particular, resource subscriptions for the live-traffic stream.
2. `meshcore-mcp`'s own device-library open questions (see its spec) — resolve
   there before integrating with either orchestrator.
3. Whether Hermes's tool configuration can fully disable the built-in toolset
   (terminal, `execute_code`, file operations, browser).
4. Whether autonomous skill creation and self-modification can be disabled or
   sandboxed.
5. Model choice — and, if local, the GPU / hardware plan and whether compute
   moves on-prem to realize the sovereignty case.
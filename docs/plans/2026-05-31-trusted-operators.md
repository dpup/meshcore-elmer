# Operator authority by DM — PRD §8.4 extended

**Status:** Phase 1 shipped (operator-DM authority) · Phase 2 shipped (`remote_credential` for the password cache); the tool layout below references pre-refactor names.
**Companion to:** [PRD v0.8 (§8 Remote node administration)](./2026-05-26-initial-prd.md)

> [!IMPORTANT]
> **Tool-name drift.** This document refers to a pre-refactor surface
> (`admin_command`, `join_channel`, `set_node_password`). The shipped
> tools are `home_admin` / `remote_admin` (the admin verb routes through
> these), `home_admin` action `join-channel`, and `remote_credential`
> (the bridge-local password cache). The authority model itself —
> `operator-dm` and `admin-channel` paths converging on the same per-node
> tier policy — is unchanged. See `src/admin/authz.ts` and `src/agent/tools.ts`.

A second path to **operator authority** alongside the §8.4 admin channel. The
admin channel grants authority by *membership* (anyone with the channel secret);
the DM path grants it by *identity* (specific MeshCore companion-node public
keys, statically allowlisted).

Both paths grant the same authority, against the same per-node policy table.
Operator authority gates **every state-changing tool the bridge exposes** —
`admin_command` today and `join_channel` today, with `set_node_password` to
follow in Phase 2. There is *one* notion of operator; the source of authority
just gets recorded in the audit log for accountability.

---

## 1. Threat model

PRD §8.1's original framing carries over: agent inputs are arbitrary
attacker-influenceable mesh text. The DM extension adds three defense layers:

- **Sender authentication via DM decrypt-verify.** `decryptVerified === true`
  on a `kind: "contact"` event means the device decrypted the frame, which
  (per MeshCore's crypto) authenticates the sender as the holder of the
  corresponding identity key. The bridge keys off this verification.
- **Static allowlist.** Operator pubkeys come only from
  `ELMER_OPERATOR_PUBKEYS`; never inferred from traffic. Same posture as
  `ELMER_ADMIN_CHANNEL` (PRD §8.7).
- **Venue rules.** An allowlisted operator posting on a public channel does
  not carry operator authority on *that turn*. Operators speak ops on ops
  venues (admin channel post, or DM); everywhere else is conversation.

Out-of-scope:

- **Stolen operator key.** Revoke by editing config and restarting.
- **Malicious-but-trusted operator.** Audit log is the accountability path.

---

## 2. Unified authority model

A turn resolves to `operator` if **either**:

1. **Admin-channel path** (`AuthoritySource: "admin-channel"`): the turn is a
   decrypt-verified channel post whose `channelIdx === adminChannelIdx`.
2. **Operator-DM path** (`AuthoritySource: "operator-dm"`): the turn is a
   decrypt-verified DM whose `contactKey` prefix-matches an entry in
   `operatorPubkeys`. Match is case-insensitive and bidirectional (either
   side may be the prefix of the other — the device layer emits `sender` as
   a `pubKeyPrefix`, the allowlist may carry full pubkeys).

`autonomous` and `undefined` resolve as before. There is **no extension to
admin/autonomous semantics**.

Implementation: `src/admin/authz.ts::resolveTurnAuthority` returns a
`ResolvedAuthority` struct (`authority` + `source`). The `decide` table is
unchanged.

---

## 3. Configuration

| Env var | Shape | Default | Validation |
|---|---|---|---|
| `ELMER_OPERATOR_PUBKEYS` | JSON array of hex pubkeys (full 64-hex recommended; ≥ 12 hex accepted) | `[]` | Each entry `/^[0-9a-f]{12,}$/i`; rejected with a legible `ConfigError`. Empty array closes the DM path. Entries < 64 hex log a stderr WARNING at load time. |

Loaded once at startup, validated, threaded into `withAdminAuthz` via
`WithAdminAuthzInputs.operatorPubkeys`.

**Recommended config: full 64-hex pubkeys.** The canonical MeshCore
companion-node public key is 32 bytes (64 hex chars). Production deploys
should list the full key for every operator — it's the only configuration
that makes the audit's `matchedPubkey` unambiguous (two operators sharing
a 12-hex prefix would otherwise be conflated in audit attribution, and
the bidirectional prefix matcher could return either one).

**The 12-hex floor is debug / migration only.** It exists for development
ergonomics (paste a few chars from a captured `pubKeyPrefix`) and for
migration scenarios where the full key isn't yet known. It is NOT a
production posture — a 12-hex prefix is forgeable with ~2^16 effort
(48 bits of identity, less the 32-bit accidental-collision floor) and
short prefixes can legitimately collide across operators. The config
loader emits a stderr WARNING for every short entry naming the entry
and the recommendation; the matcher (`matchOperatorPubkey`) returns the
LONGEST matching allowlist entry when multiple match (so the audit
record is at least the most-specific identity available) but cannot
fully disambiguate when only a short prefix was configured. Update to
the full key as soon as it's known.

---

## 4. Phase 1 — `join_channel` (shipped)

Operator DM (or admin-channel post): *"Join the SIERRA channel with secret
7f3a…"* — bot calls `join_channel({ name: "SIERRA", secret: "7f3a…" })`,
`meshcore-mcp.set_channel` writes the slot to the home radio's NVS, the slot
persists across bridge restarts.

### 4.1 Tool surface

```ts
{
  type: "custom",
  name: "join_channel",
  description: "Add a private channel slot to the home radio so the bridge can decrypt traffic on it. (…)",
  input_schema: {
    type: "object",
    properties: {
      name:   { type: "string" },
      secret: { type: "string" },     // 32 hex chars; runtime parser enforces
      index:  { type: "number" },     // optional; next-free if omitted
    },
    required: ["name", "secret"],
  },
}
```

Executor delegates to `MeshcoreMcpClient.setChannel`. The runtime parser
in `src/agent/tools.ts` enforces `/^[0-9a-f]{32}$/i` on `secret` before
the call — malformed input becomes an `error:` `ToolResult`, never a
device call.

### 4.2 Gate

`withAdminAuthz` dispatches each operator-gated tool through its registry
entry in `GATED_TOOL_HANDLERS` (admin_command, join_channel — Phase-2
set_node_password); each handler runs the same shared `runGateDecision`
pipeline (`decide` → optional Confirmer → dispatch → audit). The
`handleJoinChannel` entry:

1. **Resolves turn authority** (`resolveTurnAuthority`).
2. **Pre-decide guard**: rejects any `index === adminChannelIdx` before
   policy lookup so a malformed (or hostile) operator DM cannot overwrite
   the admin channel slot and lock the bridge out of admin authority.
3. **Consults the per-node policy** for `(homeNode, "config")` — the
   same path `admin_command` uses for config-tier home actions. With the
   §8.6 conservative home default (`config: operator+confirm`), an
   operator's `join_channel` request flows through the M7 confirmer
   before any device write, matching what a config-tier `admin_command`
   on the home node would do.
4. **Dispatches** via the shared pipeline. The post-dispatch audit
   distinguishes `outcome: "executed"` (`meshcore-mcp.set_channel`
   returned a non-error reply) from `outcome: "error"` (the M3 facade
   error-shaped a transport failure with an `"error:"` prefix).

Never throws.

### 4.3 Audit shape change

`AdminAuditRecord` gains:

```ts
authoritySource:
  | "admin-channel"
  | "operator-dm"
  | "autonomous"
  | "bootstrap"   // src/index.ts auto-create admin-channel path (§4.7)
  | undefined;
matchedPubkey?: string;  // set on operator-dm only — which allowlist entry matched
outcome:
  | "executed"   // gate allowed, inner returned non-error
  | "error"      // gate allowed, inner returned `"error:"`-shaped ToolResult
  | "rejected"   // gate rejected; inner never ran
  | "denied";    // Confirmer/preview rejected; inner never ran
```

`matchedPubkey` closes the accountability gap a stolen-operator-key
incident response would otherwise hit — the bidirectional prefix match
is one-to-many in principle, and without this field the audit cannot
distinguish operator-Alice from operator-Bob. The `outcome: "error"`
state distinguishes dispatched-and-completed from dispatched-and-failed
so an operator grepping `outcome:"executed"` is not conflating the two.

`authoritySource: undefined` on rejection paths where no authority was
granted. Every existing record path writes it.

### 4.4 Prompt language

The "Remote node administration" section of `src/agent/prompt.ts` now
explains both paths to operator authority, the "operators speak ops on ops
venues" rule, and the new `join_channel` provisioning use case in agent-
voice prose. (The existing untrusted-input warning still applies — config
defines authority, not traffic.)

### 4.5 Tests

- **`test/admin/authz.test.ts`** — extended table over (channel × DM ×
  autonomous) × (admin-channel match × operator-pubkey match × verified).
  Pins the operators-on-public-channel rule.
- **`test/admin/join-channel.test.ts`** — production wiring (sim-backed
  mcp, real `createTools`, real `withAdminAuthz`, no test-side wrap).
  Drives:
  - operator DM → executes, sim sees `set_channel`, audit
    `authoritySource:"operator-dm"`,
  - admin-channel post → executes, audit `authoritySource:"admin-channel"`,
  - non-allowlisted DM → rejected, sim sees nothing, audit
    `authoritySource:undefined`,
  - operator on a non-admin channel → rejected,
  - autonomous turn → rejected.

### 4.6 Composition (production)

```
createTools(...).executor              ← M3 facade (8 tools incl. join_channel)
  → withAdminAuthz({ adminChannelIdx, operatorPubkeys, … })   ← gates via GATED_TOOL_HANDLERS registry
    → createCoalescer({ executor: guarded, … })               ← M5 channel-budget refractory
```

`withAdminAuthz` now dispatches via a `GATED_TOOL_HANDLERS:
Map<ToolName, GatedToolHandler>` rather than a hardcoded if/else over
tool names. Adding a new operator-gated tool means writing one handler
and adding one entry to the registry — `set_node_password` lands the
same way in Phase 2.

### 4.7 Admin-channel bootstrap convergence

The startup auto-create path (`ELMER_AUTO_CREATE_ADMIN_CHANNEL`) and the
runtime `join_channel` tool both write the same device-layer
`meshcore-mcp.set_channel`. Both now emit one
`meshcore-elmer-audit:` record per slot mutation, so observers see
every channel-slot write on the same stream regardless of provenance.
Boot-time writes carry `authoritySource: "bootstrap"` and
`trigger.kind: "bootstrap"` — there is no operator turn behind them.

The runtime path's `index === adminChannelIdx` guard (§4.2 step 2)
means the only way the admin channel slot is ever overwritten is
through the bootstrap path with explicit configuration.

---

## 5. Phase 2 — `set_node_password` / `forget_node_password` (shipped)

Use case: an operator DMs *"Here's the admin password for Eagles Nest: …"*
and the bridge stores the credential meshcore-mcp uses when logging into
that node. Subsequent `admin_command` / remote `get_telemetry` calls log
in with the new value. A complementary *"forget eagles-nest"* lets the
operator drop the cached credential.

**Two credential tiers, one storage shape.** MeshCore nodes accept
either a `guest` password (read-only — telemetry, status, neighbour
tables) or an `admin` password (a superset of guest — also runs
state-changing commands like `reboot` / `set-radio`). `set_credential`
just stores a string; the device decides at login time which tier the
password corresponds to. So an operator may legitimately want to give
the bridge a guest-only credential (for monitoring without write
authority); the bridge cannot tell the two apart and trusts the
operator's intent. The agent prompt explains this so it can tell the
operator "your stored credential is guest-tier; reboot needs admin"
when an `admin_command` login fails.

**Unblocked in `@dpup/meshcore-mcp` v0.1.2** — the library now ships
top-level `set_credential` / `forget_credential` tools, backed by a
persistent `JsonFileCredentialStore` (at `MESHCORE_STATE_DIR/credentials.json`,
`0600`).

### 5.1 Device-layer surface (`meshcore-mcp` v0.1.2)

```
Tool name:   set_credential
Inputs:      node (string), password (string, max 256 chars)
Output:      { node, stored: true }   ← no password echo
Scope:       server-state only (never touches the device)
Persistence: $MESHCORE_STATE_DIR/credentials.json (0600)

Tool name:   forget_credential
Inputs:      node (string)
Output:      { node, removed: boolean }
Scope:       server-state only
```

Both are top-level MCP tools (not part of `admin`), parallel to the
existing `set_channel`. The device layer **already redacts the
password** at every level of its surface — the output schema doesn't
include a `password` field, and `MeshService.setCredential` stores the
value in memory + the credentials file without echoing it back.

### 5.2 Bridge-side (shipped)

1. `TOOL_NAMES.SET_NODE_PASSWORD` / `TOOL_NAMES.FORGET_NODE_PASSWORD` with
   `CustomToolDef`s, runtime parsers, and executor branches in `src/agent/tools.ts`.
2. `MeshcoreMcpClient.setCredential` / `.forgetCredential` wrap the new
   top-level MCP tools.
3. `withAdminAuthz`'s `GATED_TOOL_HANDLERS` registry gets two new
   entries via a small `makeCredentialGate(command)` factory. Both
   tools route through the same `runGateDecision` pipeline as
   `admin_command`:
   - **Tier**: `sensitive`.
   - **Target allowlist**: same as `admin_command` — the node must be on
     the per-node policy table (or be the home node). Unallowlisted ⇒
     reject with audit.
   - **Required authority**: from `policy.required(node, "sensitive")`.
     The §8.6 conservative home default for sensitive tier is `never`,
     so operators must explicitly opt each remote node's `sensitive`
     tier into `operator+confirm` (or `operator`) in
     `ELMER_ADMIN_POLICY`. Example:
     ```json
     {"rocky-ridge": {"sensitive": "operator+confirm"}}
     ```
4. Prompt explains both tools in agent-voice prose, including the
   "**never echo a password back over the mesh**" rule.
5. `test/admin/node-password.test.ts` mirrors `test/admin/join-channel.test.ts`:
   operator DM, admin-channel post, non-allowlisted DM, non-allowlisted
   node, autonomous, forget round-trip + no-op — and an explicit assertion
   that the password never appears in the JSON-serialized audit record.

### 5.3 Audit redaction

The default-deny audit redaction (#6 from the post-Phase-1 review)
covers these tools without an explicit registry entry: `set_node_password`
and `forget_node_password` aren't in `ADMIN_COMMANDS` and aren't on
`KNOWN_NON_SECRET_COMMANDS`, so `createAudit` treats them as
secret-bearing — `params` and `resultSummary` are replaced with the
`[redacted: secret command]` marker before the sink ever sees the
record. The integration test pins this with
`expect(JSON.stringify(auditRecord)).not.toContain(PASSWORD)`.

### 5.4 Operator deployment notes

- `MESHCORE_STATE_DIR` must be writable by the bridge's user. The
  credentials file lands at `${MESHCORE_STATE_DIR}/credentials.json`
  with `0600` permissions. Production deploys should mount it on a
  durable, encrypted-at-rest volume.
- Restoring from backup: the credentials file is the source of truth
  for stored passwords. Backing it up implies backing up node
  credentials; recovery is a file restore, not a per-node re-set.
- A wrong stored password is recovered via `forget_node_password` (or
  by deleting the entry from the credentials file) followed by a fresh
  `set_node_password`.

---

## 6. Decision log

1. **Pubkey allowlist format**: hex prefix ≥ 12 chars. Bidirectional
   prefix-match against `TrafficEvent.sender` (which is itself often a
   `pubKeyPrefix`). Same convention self-echo layer 2 uses.
2. **Audit stream**: piggyback on `meshcore-elmer-audit:` JSON-lines. One
   sink for all structural authority decisions is easier to grep and
   aligns with the M8 audit shape.
3. **Trust ≠ admin authority** — *retired*. The unified model collapses
   them: an operator (via either path) gets `"operator"` authority, full
   stop. Per-tool risk is handled by the per-node policy table for
   `admin_command` and by hardcoded required-authority for `join_channel`
   / `set_node_password`.
4. **One allowlist, no role-based access** for the foreseeable future. If
   we ever need per-tool subsets ("operator-X can join channels but not
   reboot remotes"), it grows from this same `operatorPubkeys` config into
   a small RBAC table — but we haven't hit a real need yet.

---

## 7. Build order

1. **Phase 1 (this repo) — DONE.**
2. **`@dpup/meshcore-mcp` `set_credential` / `forget_credential` tools (v0.1.2) — DONE.**
3. **Phase 2 (this repo) — DONE.** `set_node_password` + `forget_node_password`
   tools, gated by `withAdminAuthz` against per-node `sensitive`-tier policy.

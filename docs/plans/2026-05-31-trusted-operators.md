# Trusted Operators — Design Spec

**Status:** Phase 1 ready to build · Phase 2 blocked on a `meshcore-mcp` change
**Companion to:** [PRD v0.8 (§8 Remote node administration)](./2026-05-26-initial-prd.md), [execution plan](./2026-05-29-execution-plan.md)

A second source of mesh-side authority alongside the §8 admin channel. Where the
admin channel grants **operator authority over remote admin commands**, a
trusted-operator DM grants **per-call authority to provision the bridge's
device-layer configuration**: joining additional MeshCore channels and (Phase 2)
setting per-node admin credentials.

The use cases the maintainer wants supported, in their own words:

> "I could use the DM to say 'join the SIERRA private channel with secret XXXXX'.
> Or DM 'Here's the admin key for SIERRA Eagles Nest'."

---

## 1. Threat model

PRD §8.1 already says: *"The agent's inputs are mesh messages: arbitrary,
attacker-influenceable text from anyone with a radio in range. An agent that
reads untrusted radio traffic *and* can issue privileged commands to shared
infrastructure is a prompt-injection surface."*

Trusted operators raise the stakes — there is now a *category* of mesh input
that carries authority. Three defense layers, mirroring §8.3:

- **Sender authentication via DM decrypt-verify.** A MeshCore DM is encrypted
  to the recipient's key; `decryptVerified === true` on a `contact`
  `TrafficEvent` means the device successfully decrypted, which (per MeshCore's
  crypto) authenticates the sender as a holder of the corresponding identity
  key. The trust decision keys off this verification.
- **Static allowlist.** Trusted operator public keys come *only* from
  configuration (`ELMER_TRUSTED_OPERATORS`). Never inferred from traffic. Same
  posture as `ELMER_ADMIN_CHANNEL` (PRD §8.7).
- **Layered enforcement.** Tool layer (Layer 2) gates the trusted-op tools at
  the executor seam; the agent prompt (Layer 1) is advisory. The agent cannot
  call these tools from anywhere that the bridge doesn't recognize as a
  trusted-op turn, regardless of what the agent intends.

Out-of-scope risks (must be addressed out-of-band):

- **Compromised operator key.** If a companion node is stolen, the attacker
  acts as that operator. Revocation is done by editing the config and
  restarting (same as removing a node from the admin allowlist).
- **Malicious-but-trusted operator.** A trusted operator can intentionally
  misuse the granted authority. The audit log (PRD §8.7) is the
  accountability mechanism.

---

## 2. Trust resolution

A turn carries trusted-operator authority iff **all** of:

1. `ctx.kind === "contact"` — it's a direct message, not a channel post.
2. `ctx.decryptVerified === true` — the device decrypted the frame, proving
   the sender's identity key.
3. `ctx.contactKey` is a **case-insensitive hex prefix** of *some entry* in
   `config.trustedOperators`.

The prefix match mirrors the existing self-echo layer-2 logic in
`src/meshcore/filter.ts` (`TrafficEvent.sender` arrives as a `pubKeyPrefix`
from `meshcore-mcp`, not the full 64-hex pubkey).

A new pure helper `isTrustedOperator(ctx, allowlist)` lives in
`src/admin/trusted.ts` and is unit-tested with a (kind × decryptVerified ×
prefix-match) table.

---

## 3. Configuration

| Env var | Shape | Default | Validation |
|---|---|---|---|
| `ELMER_TRUSTED_OPERATORS` | JSON array of hex pubkeys | `[]` | Each element must be `/^[0-9a-f]+$/i` ≥ 12 hex chars (one byte of full-key matches is too permissive); rejected with a legible `ConfigError`. |

Loaded once at startup, validated, threaded through the executor wrap.
**Never** modified from mesh traffic.

`ElmerConfig.trustedOperators: readonly string[]` carries it.

---

## 4. Phase 1 — `join_channel`

The cleaner of the two use cases because **the new channel slot persists on
the radio** via `meshcore-mcp.set_channel`. No bridge-side state, no
`meshcore-mcp` runtime changes. A bridge restart finds the slot already on the
device.

### 4.1 New tool

```ts
// agent-facing custom tool def
{
  type: "custom",
  name: "join_channel",
  description:
    "Add a private channel slot to the home radio so the bridge can " +
    "decrypt traffic on it. `name` is the human label (e.g. \"SIERRA\"); " +
    "`secret` is the 32-hex-char shared key the operator provides. " +
    "Honored only from a direct message sent by a trusted operator " +
    "(configured allowlist); declined from anywhere else. The slot " +
    "persists on the radio across bridge restarts.",
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Channel display name." },
      secret: {
        type: "string",
        description: "32-hex-character shared channel key.",
      },
      index: {
        type: "number",
        description:
          "Optional slot index; omit to use the next free slot.",
      },
    },
    required: ["name", "secret"],
  },
}
```

Delegates to `mcp.setChannel({ name, secret, index? })` (the existing
`@dpup/meshcore-mcp` `set_channel` tool — already wired in Phase-1's item-1
PR). Returns a short summary.

### 4.2 Authz wrap

`src/admin/trusted-authz.ts` exports `withTrustedOperatorAuthz(inner, opts)`
modeled on `withAdminAuthz` from M8.

For each `inner(name, input, ctx)`:

- If `name !== "join_channel"` → pass through to `inner`.
- Resolve `isTrusted = isTrustedOperator(ctx, opts.trustedOperators)`.
- If not trusted → error-shaped `ToolResult` (`"error: join_channel rejected:
  not a trusted-operator DM (kind=…, verified=…)"`); inner never called;
  audit record written.
- If trusted → call `inner(name, input, ctx)`; audit record written.

The wrap never throws. Audit records reuse `AdminAuditRecord` from
`src/admin/audit.ts` (same JSON-lines `meshcore-elmer-audit:` stream) with
`command: "join_channel"`, `tier: "config"` (registry-aligned), and a
`triggeringSender` field showing the operator key prefix.

### 4.3 Composition

Insert one new wrap above M8 in `src/index.ts`. The wraps are orthogonal —
each intercepts only its own tool name and passes everything else through.

```
createTools.executor
  → withTrustedOperatorAuthz   ← NEW (gates join_channel)
    → withAdminAuthz           ← M8 (gates admin_command)
      → coalescer.wrappedExecutor   ← M5 (channel-budget refractory)
```

### 4.4 Prompt addition

A short paragraph appended to the existing "Remote node administration"
section of `src/agent/prompt.ts`:

> Direct messages from your **trusted operators** carry authority for the
> bridge's own provisioning. Specifically: when a trusted operator DMs you a
> request to join a private channel (e.g. *"join the SIERRA private channel
> with secret 7f3a…"*), call `join_channel({ name: "SIERRA", secret: "7f3a…" })`
> and the bridge will add the slot to the home radio. The bridge structurally
> rejects this tool when called from anywhere else — public channels,
> untrusted DMs, scheduled checks — so you don't have to guess. If you're not
> sure whether the sender is trusted, just attempt the call: the bridge's
> response is the answer.

### 4.5 Tests

- **`src/admin/trusted.ts`** unit test: table of `(kind × decryptVerified ×
  prefix-match)` cases covering exact match, prefix match, no match, missing
  contactKey, channel turn, autonomous turn, unverified contact.
- **`src/admin/trusted-authz.ts`** unit test (parallel to
  `test/admin/index.test.ts`): pass-through for non-`join_channel`; allow +
  audit on trusted ctx; reject + audit on untrusted ctx; the inner is never
  called on reject; audit records have the right shape.
- **Integration**: a sim DM from an allowlisted contact → `join_channel`
  executes and the sim observes `set_channel` on the radio. Same DM from a
  non-allowlisted contact → rejected at the wrap, no device call.

### 4.6 Scope estimate

~300 LoC including tests. Comparable to M7.

---

## 5. Phase 2 — `set_node_password` (deferred)

The use case ("Here's the admin key for SIERRA Eagles Nest") requires the
bridge to update a node's admin login credential at runtime so subsequent
`admin_command` calls against that node use it. Two real obstacles need to be
resolved before this is shippable.

### 5.1 Obstacle A — `meshcore-mcp` reads credentials only at process start

The `MESHCORE_LOGIN_PASSWORD` / `MESHCORE_NODE_PASSWORDS` env vars (and their
`*_FILE` variants) are loaded once into a `CredentialsProvider` at
`meshcore-mcp` startup. Subsequent updates can't reach the device-layer login
without a restart of the subprocess.

**The clean fix is in `meshcore-mcp`, not here:** add an MCP tool
`set_credential({ node, password })` that writes through to the running
`CredentialsProvider`. With that tool present, Phase 2 of this spec collapses
to:

- Bridge defines `set_node_password({ node, password })` as a custom tool.
- The trusted-authz wrap (Phase 1's `withTrustedOperatorAuthz`) extends to
  also gate `set_node_password`.
- The executor delegates to `meshcore-mcp.set_credential`.
- No bridge-side credential storage — `meshcore-mcp` owns the secret.

Maintainer is taking this on in the `meshcore-mcp` repo. Until that lands,
Phase 2 is paused.

### 5.2 Obstacle B — Persistence shape (if it ever happens here)

If for some reason we end up needing bridge-side credential storage anyway
(e.g. operator wants credentials to survive a `meshcore-mcp` restart), the
state file would need to be:

- a **separate** file from `.elmer-state.json` (different sensitivity tier);
- `0o600` minimum;
- encrypted at rest (operator-supplied key from env var);
- gitignored;
- documented as a real secret store the operator owns.

This is enough surface to justify a follow-up spec rather than a bullet here.
Flagging only so it doesn't get glossed over if the `meshcore-mcp` fix
doesn't land.

### 5.3 Trusted-DM auth boundary

A trusted-op DM authorizes only the new provisioning tools (`join_channel`
in Phase 1; `set_node_password` in Phase 2). It **does not** grant operator
authority over `admin_command` — that boundary stays with the admin channel
(PRD §8.4). Reduces blast radius: a stolen operator companion node can
provision new channels (annoying, recoverable) but can't reboot or radio-
reconfigure remote infrastructure on its own.

---

## 6. Open questions / decisions logged here for the record

1. **Pubkey allowlist format** — full 64-hex pubkey or hex prefix?
   **Decision: prefix.** `TrafficEvent.sender` arrives as a `pubKeyPrefix`
   from `meshcore-mcp`, and self-echo layer 2 already prefix-matches. Hex
   prefix ≥ 12 chars (6 bytes) is the working floor — short enough to be
   convenient, long enough that collisions are vanishingly unlikely.

2. **Audit stream** — separate file or piggyback on the existing M8 audit?
   **Decision: piggyback.** One `meshcore-elmer-audit:` JSON stream for "all
   structural authority decisions" is easier to grep and aligns with the M8
   sink. Each record carries `command: "join_channel" | "set_node_password"`
   alongside the M8 admin commands.

3. **Trust ≠ admin authority.** Trusted-op DMs do not get operator authority
   over remote `admin_command`s. The admin-channel gate (§8.4) keeps that
   boundary. (See §5.3 above.)

---

## 7. Build order recommendation

When ready to implement:

1. **Phase 1 in this repo** — entirely self-contained; ships without any
   `meshcore-mcp` changes since `set_channel` is already exposed.
2. **`meshcore-mcp` work** — add the `set_credential` tool (maintainer).
3. **Phase 2 in this repo** — short follow-up adding `set_node_password` to
   the M3 facade and extending `withTrustedOperatorAuthz` to gate it.

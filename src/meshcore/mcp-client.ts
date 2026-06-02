/**
 * The bridge's MCP client of `@dpup/meshcore-mcp` — the device layer (PRD §3,
 * plan §2, §4).
 *
 * meshcore-elmer reaches the mesh **only** through `meshcore-mcp`, as an MCP
 * `Client`. This wrapper holds that client and is **transport-injected** so that
 * nothing above it knows which wiring it got — the load-bearing seam the whole
 * offline test strategy hangs on (plan §4):
 *
 * - **in-process (tests).** The caller (the `test/helpers/sim-server.ts` harness)
 *   builds an `InMemoryTransport` linked pair around a `createServer({ service })`
 *   whose `MeshService` is backed by a `@dpup/meshcore-sim` world + `SimClock`,
 *   and hands this client the client-side transport. Real `meshcore-mcp` server,
 *   no hardware, no sockets, virtual time.
 * - **subprocess (production).** {@link MeshcoreMcpClient.subprocess} spawns the
 *   `meshcore-mcp` binary from `config.mcp.{command,args,env}` and speaks over a
 *   `StdioClientTransport`. The device transport + secrets ride in `mcp.env`
 *   (PRD §8.4); the bridge never reads them.
 *
 * **M0 → M1 → M3 scope.** M0 added {@link connect}, {@link close},
 * {@link surveyMesh}, {@link getNodeHealth}. M1 added inbound ingestion against
 * this same connected client (PRD §4.1, plan §7 "M1"): {@link getRecentTraffic}
 * (the pull half) and {@link subscribeTraffic} (the live-traffic subscription
 * primitive — subscribe + notify-then-pull + dedupe-by-`id`). **M3 adds the
 * action wrappers** (plan §7 "M3"): {@link sendMessage} over `send_message` and
 * {@link admin} over `admin`. Both are structural transports only — gating
 * (M7/M8) wraps in the executor seam (`src/agent/tools.ts`), not here.
 *
 * **The notify-then-pull contract** (PRD §4.1, plan §2 — verified, not assumed).
 * `meshcore://traffic/live` is subscribable but **notify-then-pull**: a new event
 * fires one `notifications/resources/updated` carrying **only the uri**, never the
 * payload. So {@link subscribeTraffic} sets a `ResourceUpdatedNotificationSchema`
 * handler, subscribes the resource, and on each notification pulls the new events
 * via {@link getRecentTraffic} and **dedupes by the monotonic `id`** (`"evt-N"`),
 * emitting only genuinely-new events to the caller's callback. The cursor is the
 * highest `at` seen so far; pulling with `at >= cursor` re-includes same-instant
 * events, and dedupe-by-`id` makes that overlap harmless — robust under either
 * clock (the resource read alone returns only ~100 events, so the tool with a
 * cursor is the reliable incremental path).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  AdminResult,
  MeshSurvey,
  NodeHealth,
  SendMessageResult,
  TrafficEvent,
} from "@dpup/meshcore-mcp";

/**
 * Re-export of `meshcore-mcp`'s {@link SendMessageResult} so callers that only
 * touch this client wrapper need not also depend on `@dpup/meshcore-mcp` for the
 * structured-output type. The shape is verbatim from the device layer (PRD §9.2
 * "do not redeclare device shapes").
 */
export type { SendMessageResult, AdminResult } from "@dpup/meshcore-mcp";

/** The MCP client identity advertised to the `meshcore-mcp` server. */
const CLIENT_NAME = "meshcore-elmer";
/** The MCP client protocol version advertised to the server. */
const CLIENT_VERSION = "0.0.0";

/**
 * The canonical uri of `meshcore-mcp`'s subscribable live-traffic resource (PRD
 * §4.1). Re-declared here as the one wire string this client needs rather than
 * importing the server-side constant — the bridge speaks to the server only over
 * the wire, by uri.
 */
const TRAFFIC_LIVE_URI = "meshcore://traffic/live";

/**
 * Upper bound on the live-traffic dedupe set. FIFO-evicted: when full, the
 * oldest id is dropped before a new one is admitted. Sized at ≥ 10x
 * `meshcore-mcp`'s recent-traffic buffer (~500 events) so the dedup window is
 * generous in practice — every id that could realistically be re-pulled by the
 * cursor-overlap path (§4.1) is still remembered. The cap exists so a
 * long-running bridge does not leak: without it, the set grows monotonically
 * for the process lifetime. A re-arrival of an id that's already been evicted
 * (i.e. an event >5000 events stale) is treated as new — harmless in practice,
 * and genuinely surprising if it ever happens.
 */
const SEEN_TRAFFIC_IDS_CAPACITY = 5_000;

/**
 * The canonical uri of `meshcore-mcp`'s `channels` resource (PRD §8.7; plan
 * §7 "M8"). Read once at startup by the bridge to resolve the configured
 * `adminChannel` name (or `"#<index>"`) to a numeric `channelIdx`. Like
 * {@link TRAFFIC_LIVE_URI} this is re-declared here as the one wire string
 * the bridge needs.
 */
const CHANNELS_URI = "meshcore://channels";

/**
 * One channel slot's shape as returned by `meshcore://channels`. Mirrors
 * `meshcore-mcp`'s `registerChannels` load shape verbatim — the resource's
 * `contents[0].text` is a JSON envelope with this array under `channels`.
 *
 * (We do not re-export this type — it is consumed only by the
 * {@link MeshcoreMcpClient.getChannels} wrapper.)
 */
export interface ChannelSlot {
  /** The numeric slot index — the §8 admin gate keys on this. */
  index: number;
  /** The display name configured on the channel. */
  name: string;
  /**
   * The channel secret (hex). The bridge does not handle this — the field
   * is preserved verbatim because the device layer returns it, but the
   * bridge never reads or routes it.
   */
  secret: string;
}

/**
 * The structured output of `meshcore-mcp`'s `get_recent_traffic` tool: the
 * windowed events plus their count. Shaped to the server's `outputSchema`; the
 * bridge reads `events` and ignores `count` (it has the array).
 */
interface RecentTrafficOutput {
  /** The buffered {@link TrafficEvent}s in the window, oldest→newest. */
  events: TrafficEvent[];
  /** The number of events returned — `events.length`. */
  count: number;
}

/**
 * A callback invoked with each batch of genuinely-new {@link TrafficEvent}s the
 * live subscription pulls (already deduped by `id`, in arrival order). The
 * ingestion coordinator passes one of these to {@link MeshcoreMcpClient.subscribeTraffic};
 * exceptions it throws are surfaced through the {@link TrafficSubscription}'s
 * error hook rather than crashing the notification handler.
 */
export type TrafficListener = (events: TrafficEvent[]) => void | Promise<void>;

/** A live-traffic subscription handle returned by {@link MeshcoreMcpClient.subscribeTraffic}. */
export interface TrafficSubscription {
  /**
   * Unsubscribe and detach the notification handler. Idempotent; safe to call on
   * shutdown. After this resolves the {@link TrafficListener} is never called
   * again.
   */
  close(): Promise<void>;
}

/**
 * The `meshcore-mcp` subprocess launch spec — the structural subset of
 * {@link import("../config.js").ElmerConfig.mcp} the production transport needs.
 */
export interface McpLaunchSpec {
  /** The `meshcore-mcp` binary to spawn (e.g. `"meshcore-mcp"`, `"node"`). */
  command: string;
  /** Argv handed to the binary. */
  args: string[];
  /** Environment for the subprocess — device transport + the secrets it owns. */
  env: Record<string, string>;
}

/**
 * A typed MCP client of `meshcore-mcp`, transport-injected.
 *
 * Construct it with a {@link Transport} directly, or use the
 * {@link MeshcoreMcpClient.subprocess} factory for the production stdio path.
 * Either way, call {@link connect} once before issuing tool calls and
 * {@link close} on shutdown.
 */
export class MeshcoreMcpClient {
  /** The underlying MCP SDK client. */
  private readonly client: Client;
  /** The injected transport this client connects over. */
  private readonly transport: Transport;
  /** Guard against double-connect / use-before-connect. */
  private connected = false;
  /**
   * The live-subscription pull cursor: the highest `at` stamp seen so far. The
   * next pull asks for `at >= cursor` so same-instant events are re-included and
   * the dedupe-by-`id` set drops the overlap (§4.1). `undefined` before the first
   * notification ⇒ the seeding pull windows to "now" with the full buffer.
   */
  private trafficCursor: number | undefined;
  /**
   * Ids already emitted to the live-traffic listener — the dedupe set (§4.1).
   * Implemented as an insertion-ordered {@link Map} so FIFO eviction at
   * {@link SEEN_TRAFFIC_IDS_CAPACITY} is O(1): `keys().next().value` is the
   * oldest id, `delete` removes it. Stores `null` because only the keys carry
   * information — the value slot is unused.
   */
  private readonly seenTrafficIds = new Map<string, null>();
  /**
   * Serializes the notify-driven pulls: notifications can arrive faster than a
   * pull resolves, and overlapping pulls would race the cursor/dedupe state.
   * Each notification chains onto this promise so pulls run one-at-a-time, in
   * order, without dropping a notification.
   */
  private trafficPump: Promise<void> = Promise.resolve();

  /**
   * @param transport - The MCP transport to connect over. Tests pass an
   *   `InMemoryTransport` linked to an in-process `meshcore-mcp` server; the
   *   {@link subprocess} factory passes a `StdioClientTransport`.
   */
  constructor(transport: Transport) {
    this.transport = transport;
    this.client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
  }

  /**
   * Build a client over a **stdio subprocess** — the production path (PRD §3).
   *
   * Spawns the `meshcore-mcp` binary from `spec.{command,args}` with `spec.env`
   * as its environment (the device transport + the credentials/channel secrets
   * `meshcore-mcp` owns; PRD §8.4). The bridge passes `env` through opaquely.
   */
  static subprocess(spec: McpLaunchSpec): MeshcoreMcpClient {
    const transport = new StdioClientTransport({
      command: spec.command,
      args: spec.args,
      env: spec.env,
    });
    return new MeshcoreMcpClient(transport);
  }

  /**
   * Connect to the `meshcore-mcp` server over the injected transport. Idempotent
   * within a single instance: a second call is a no-op.
   */
  async connect(): Promise<void> {
    if (this.connected) return;
    await this.client.connect(this.transport);
    this.connected = true;
  }

  /** Close the client (and, for the stdio path, terminate the subprocess). */
  async close(): Promise<void> {
    if (!this.connected) return;
    await this.client.close();
    this.connected = false;
  }

  /**
   * `survey_mesh` — the home node plus the known contacts (PRD §7, backs
   * `get_contacts`). Returns `meshcore-mcp`'s {@link MeshSurvey} structured
   * output verbatim.
   */
  async surveyMesh(): Promise<MeshSurvey> {
    return this.callStructured<MeshSurvey>("survey_mesh", {});
  }

  /**
   * `get_node_health` — a {@link NodeHealth} snapshot. With no `node` it reads the
   * **home** node (`kind: "home"`); with a `node` (name or key prefix) it reads
   * that remote node (PRD §7, backs `get_node_status` / `get_telemetry`).
   */
  async getNodeHealth(node?: string): Promise<NodeHealth> {
    const args = node === undefined ? {} : { node };
    return this.callStructured<NodeHealth>("get_node_health", args);
  }

  /**
   * `get_recent_traffic` — the **pull** half of live ingestion (PRD §4.1). Drains
   * `meshcore-mcp`'s recent-traffic buffer, optionally windowed by `since`, and
   * returns the {@link TrafficEvent}s from the tool's structured output, in
   * arrival order (oldest→newest).
   *
   * `since` is an injected-clock threshold (PRD §4.1, plan §2). Pass:
   * - a **number** — an absolute clock-ms threshold (`at >= since`); this is the
   *   form the cursor uses, and the form the sim's virtual clock needs (an
   *   absolute wall-clock instant would window out everything under `SimClock`);
   * - a **relative duration** string (`"10m"`, `"1h"`) — "within the last X",
   *   resolved against the server's injected clock; the portable form; or
   * - **omit** for every buffered event.
   */
  async getRecentTraffic(since?: number | string): Promise<TrafficEvent[]> {
    const args = since === undefined ? {} : { since };
    const out = await this.callStructured<RecentTrafficOutput>(
      "get_recent_traffic",
      args,
    );
    return out.events;
  }

  /**
   * `send_message` — transmit `text` to a contact or a channel (PRD §7, backs
   * `send_mesh_message`). `target` is the device layer's resolution string: a
   * contact name / hex-key prefix, or a channel reference (`"#name"`,
   * `"#<index>"`, or a bare numeric index). Returns the structured
   * {@link SendMessageResult} digest verbatim.
   *
   * `opts.confirm` carries `meshcore-mcp`'s **delivery-ack** semantics
   * (round-trip reporting for contact sends) — **not** the bridge's §4.3
   * approval gate (PRD §7 "two senses of 'confirm'"). For a channel/broadcast
   * the device reports `confirmationNotApplicable: true` rather than silently
   * ignoring it. Boundary error handling is uniform: an MCP error result is
   * thrown as an `Error` by {@link callStructured}; the executor seam catches
   * those into an error-shaped `ToolResult` (PRD §9.3).
   */
  async sendMessage(
    target: string,
    text: string,
    opts: { confirm?: boolean } = {},
  ): Promise<SendMessageResult> {
    const args: Record<string, unknown> = { target, text };
    if (opts.confirm !== undefined) args.confirm = opts.confirm;
    return this.callStructured<SendMessageResult>("send_message", args);
  }

  /**
   * `set_channel` — add or overwrite a channel slot on the home radio. The
   * bridge uses this for two paths:
   *
   * - **Admin-channel auto-create at startup.** When the configured admin
   *   channel name isn't already on the device, the entrypoint calls this
   *   with the operator-supplied secret (`ELMER_ADMIN_CHANNEL_SECRET`); if
   *   no secret is configured, `meshcore-mcp` mints a random 16-byte one
   *   and returns it for the bridge to log loudly.
   * - **Trusted-operator `join_channel` tool** (see the trusted-operators
   *   spec in `docs/plans/`). A trusted DM brings a private channel's
   *   secret on the wire; the bridge forwards it here.
   *
   * `secret` must be 32 hex characters (16 bytes) when supplied; omit to
   * have `meshcore-mcp` generate one. `index` picks a specific slot; omit
   * to take the next free one.
   */
  async setChannel(opts: {
    name: string;
    secret?: string;
    index?: number;
  }): Promise<{ index: number; name: string; secret: string }> {
    const args: Record<string, unknown> = { name: opts.name };
    if (opts.secret !== undefined) args.secret = opts.secret;
    if (opts.index !== undefined) args.index = opts.index;
    return this.callStructured<{ index: number; name: string; secret: string }>(
      "set_channel",
      args,
    );
  }

  /**
   * `set_credential` — persist the password the server logs into `node` with
   * for subsequent `admin` / remote `get_node_health` calls. The bridge
   * exposes this to the agent via the `set_node_password` facade tool so
   * an operator can hand over a node's admin password by DM ("the password
   * for rocky-ridge is …") and have it survive a bridge restart.
   *
   * **Server-state-only.** Never touches the device. Separate from the
   * `set-admin-password` admin command, which changes the *node's* own
   * password over the wire. The password is stored on disk at
   * `MESHCORE_STATE_DIR/credentials.json` with `0600` permissions and
   * never echoed in the result.
   *
   * Returns the device-layer's structured output (`{ node, stored: true }`)
   * verbatim. Throws if `node` is unknown to the device (typo'd names are
   * rejected server-side so a credential can't silently land under a key
   * that's never looked up).
   */
  async setCredential(
    node: string,
    password: string,
  ): Promise<{ node: string; stored: true }> {
    return this.callStructured<{ node: string; stored: true }>(
      "set_credential",
      { node, password },
    );
  }

  /**
   * `forget_credential` — remove `node`'s stored login password from the
   * server's persistent credential store. Subsequent `admin` / remote
   * `get_node_health` calls fall back to the env-default credential
   * resolver (the guest password, unless `MESHCORE_LOGIN_PASSWORD` /
   * `MESHCORE_NODE_PASSWORDS` is set).
   *
   * `removed` is `false` when no entry existed — the end state is the
   * same either way.
   */
  async forgetCredential(
    node: string,
  ): Promise<{ node: string; removed: boolean }> {
    return this.callStructured<{ node: string; removed: boolean }>(
      "forget_credential",
      { node },
    );
  }

  /**
   * Read `meshcore://channels` — the connected node's configured channel
   * slots (PRD §8.7). Used **once at startup** by the bridge (M8) to resolve
   * the configured `adminChannel` name (or `"#<index>"`) to the numeric
   * `channelIdx` the §8.4 gate compares against the turn's
   * `ctx.channelIdx`. Fail-closed semantics live in the caller (the
   * entrypoint): the wrapper just surfaces the channel roster verbatim.
   *
   * Returns the parsed `channels` array — `index`, `name`, `secret`. The
   * bridge consumes only `index`/`name`; `secret` is preserved verbatim
   * (the device layer's wire shape) but never used.
   *
   * Throws if the resource read returns no content, no text block, or
   * unparseable JSON — the bridge's caller is expected to log + fall back
   * to "admin channel unresolved" semantics on a throw here.
   */
  async getChannels(): Promise<ChannelSlot[]> {
    if (!this.connected) {
      throw new Error(
        "meshcore-mcp client is not connected — call connect() before getChannels().",
      );
    }
    const result = await this.client.readResource({ uri: CHANNELS_URI });
    const contents = result.contents;
    if (!Array.isArray(contents) || contents.length === 0) {
      throw new Error(
        "meshcore://channels returned no contents",
      );
    }
    const first = contents[0];
    if (
      first === undefined ||
      typeof first !== "object" ||
      first === null ||
      typeof (first as { text?: unknown }).text !== "string"
    ) {
      throw new Error(
        "meshcore://channels returned no text block — the resource shape changed unexpectedly",
      );
    }
    const text = (first as { text: string }).text;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `meshcore://channels returned non-JSON content: ${detail}`,
      );
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      !Array.isArray((parsed as { channels?: unknown }).channels)
    ) {
      throw new Error(
        "meshcore://channels JSON envelope has no `channels` array",
      );
    }
    const raw = (parsed as { channels: unknown[] }).channels;
    const out: ChannelSlot[] = [];
    for (const slot of raw) {
      if (slot === null || typeof slot !== "object") continue;
      const s = slot as Record<string, unknown>;
      if (typeof s.index !== "number" || typeof s.name !== "string") continue;
      out.push({
        index: s.index,
        name: s.name,
        secret: typeof s.secret === "string" ? s.secret : "",
      });
    }
    return out;
  }

  /**
   * `admin` — run one enumerated admin command against a node (PRD §7, backs
   * `admin_command`). Wraps the device layer's single multiplexed tool: `node`
   * is the home node or a remote (name / hex-key prefix); `command` must name
   * one of `meshcore-mcp`'s registered commands (validated server-side);
   * `params` is the per-command param object (validated against the command's
   * own Zod schema). `opts.dryRun` returns the synthesized preview without
   * contacting the device — the same path the §4.3 confirmation flow surfaces
   * to the approver in M7 (PRD §4.3, §8.4 step 5).
   *
   * **No gating here.** The bridge's channel-scoped authority + per-node
   * policy (PRD §8.3 Layer 2, §8.4) is **M8**; per-call confirmation is **M7**.
   * This wrapper is the structural transport only — the executor seam and the
   * later milestones wrap policy around it.
   */
  async admin(
    node: string,
    command: string,
    params?: Record<string, unknown>,
    opts: { dryRun?: boolean } = {},
  ): Promise<AdminResult> {
    const args: Record<string, unknown> = { node, command };
    if (params !== undefined) args.params = params;
    if (opts.dryRun !== undefined) args.dryRun = opts.dryRun;
    return this.callStructured<AdminResult>("admin", args);
  }

  /**
   * `export_contact` — return a contact's advert-packet bytes (hex) so they
   * can be imported by another node. Omit `target` to export the home node's
   * own advert (useful when an operator asks the bridge to share its
   * identity off-mesh).
   *
   * Read-only companion call; no mesh traffic.
   */
  async exportContact(
    target?: string,
  ): Promise<{ name: string; publicKey: string; advertHex: string }> {
    const args: Record<string, unknown> = {};
    if (target !== undefined) args.target = target;
    return this.callStructured<{
      name: string;
      publicKey: string;
      advertHex: string;
    }>("export_contact", args);
  }

  /**
   * `import_contact` — add a contact to the local roster from its advert-
   * packet bytes (typically obtained from another node's `export_contact`).
   * Local-only companion call; no mesh traffic until subsequent sends.
   */
  async importContact(
    advertHex: string,
  ): Promise<{ imported: true; lengthBytes: number }> {
    return this.callStructured<{ imported: true; lengthBytes: number }>(
      "import_contact",
      { advertHex },
    );
  }

  /**
   * `remove_contact` — drop a contact from the local roster. Local-only;
   * the contact may reappear if its advert is heard again under auto-add
   * mode (see {@link setAutoAddContacts}).
   */
  async removeContact(
    target: string,
  ): Promise<{ name: string; publicKey: string }> {
    return this.callStructured<{ name: string; publicKey: string }>(
      "remove_contact",
      { target },
    );
  }

  /**
   * `share_contact` — broadcast a contact's advert across the mesh so other
   * nodes can route to it without having heard its own transmissions.
   * **Sends mesh traffic** — costs airtime.
   */
  async shareContact(
    target: string,
  ): Promise<{ name: string; publicKey: string }> {
    return this.callStructured<{ name: string; publicKey: string }>(
      "share_contact",
      { target },
    );
  }

  /**
   * `reset_path` — clear the local cached forwarding path to a contact so
   * the next direct send re-discovers the route. Local-only state change;
   * no mesh traffic until a subsequent send. Useful when a known path has
   * gone stale (repeater rebooted, topology changed).
   */
  async resetContactPath(
    target: string,
  ): Promise<{ name: string; publicKey: string }> {
    return this.callStructured<{ name: string; publicKey: string }>(
      "reset_path",
      { target },
    );
  }

  /**
   * `set_auto_add_contacts` — toggle whether new contacts heard via
   * adverts are added to the local roster automatically (`autoAdd: true`,
   * the companion default) or only when explicitly imported
   * (`autoAdd: false`). Local-only companion call; no mesh traffic.
   * Pairs with `removeContact` for a curated contact list.
   */
  async setAutoAddContacts(
    autoAdd: boolean,
  ): Promise<{ autoAdd: boolean }> {
    return this.callStructured<{ autoAdd: boolean }>(
      "set_auto_add_contacts",
      { autoAdd },
    );
  }

  /**
   * `set_contact_path` — pin an explicit forwarding path to a contact.
   * Advanced; for static routing when automatic path discovery is wrong
   * or undesirable. `pathHex` is a sequence of repeater path-hash bytes
   * (up to 64 bytes / 128 hex chars). Pass `""` to mark the contact as
   * direct (no repeaters). Local-only companion call; no mesh traffic.
   */
  async setContactPath(
    target: string,
    pathHex: string,
  ): Promise<{ name: string; publicKey: string; pathHex: string }> {
    return this.callStructured<{
      name: string;
      publicKey: string;
      pathHex: string;
    }>("set_contact_path", { target, pathHex });
  }

  /**
   * Fold one pulled batch into the cursor/dedupe state, returning only the
   * genuinely-new events — the shared core of the seeding pull and every
   * notify-driven pull.
   *
   * Always advances {@link trafficCursor} to the highest `at` seen and marks
   * every event's `id` {@link seenTrafficIds}-seen. The returned array is the
   * subset whose `id` was *not* already seen, in arrival order. Whether those
   * fresh events are emitted to the listener is the caller's decision: the seed
   * folds without emitting (suppressing the startup backlog), while the initial
   * and notify-driven pulls emit them.
   *
   * Classification is therefore decided here, exactly once per `id`, and does
   * not depend on the order two concurrent pulls happen to resolve in — the
   * dedupe set is the single arbiter (§4.1).
   */
  private foldTraffic(events: TrafficEvent[]): TrafficEvent[] {
    const fresh: TrafficEvent[] = [];
    for (const evt of events) {
      if (evt.at > (this.trafficCursor ?? -Infinity)) {
        this.trafficCursor = evt.at;
      }
      if (this.seenTrafficIds.has(evt.id)) continue;
      // FIFO-evict the oldest id when the dedupe set is at cap, so the bridge
      // does not leak memory over a long-running process. Map iteration is
      // insertion-ordered, so the first key is the oldest entry.
      if (this.seenTrafficIds.size >= SEEN_TRAFFIC_IDS_CAPACITY) {
        const oldest = this.seenTrafficIds.keys().next().value;
        if (oldest !== undefined) this.seenTrafficIds.delete(oldest);
      }
      this.seenTrafficIds.set(evt.id, null);
      fresh.push(evt);
    }
    return fresh;
  }

  /**
   * Subscribe to `meshcore://traffic/live` and drive **notify-then-pull** ingestion
   * (PRD §4.1, plan §7 "M1"). Sets a `ResourceUpdatedNotificationSchema` handler,
   * subscribes the resource, then on each `notifications/resources/updated` (which
   * carries only the uri) pulls the new events via {@link getRecentTraffic},
   * **dedupes by `id`**, advances the pull cursor, and hands only the
   * genuinely-new events to `listener` — in arrival order.
   *
   * A **seeding pull runs before the resource is subscribed** so the cursor
   * starts from the current buffer tail and pre-existing events are folded in as
   * "seen" but never replayed as "new" (PRD §4.1 "A startup read seeds the
   * cursor"). Ordering the seed first is load-bearing: the server only pushes
   * `resources/updated` *after* a subscription exists (`traffic-live` resource),
   * so before {@link Client.subscribeResource} resolves no notification can fire
   * and the seed cannot race a notify-driven pull. An event pushed in the narrow
   * seed→subscribe gap fires no notification, so right after subscribing we
   * enqueue **one initial pull** onto the pump to capture it; from then on every
   * emit — the initial pull and each notify-driven pull — is serialized on the
   * pump and deduped by `id`, so each event is classified exactly once: backlog
   * suppressed, post-subscribe events emitted once, none lost or doubled.
   *
   * Listener exceptions and pull failures are routed to `onError` (if given) and
   * otherwise swallowed, so one bad pull never tears down the notification
   * handler — the next notification re-pulls and the dedupe set fills any gap.
   *
   * @param listener - Invoked with each batch of new {@link TrafficEvent}s.
   * @param onError - Optional hook for pull/listener failures.
   * @param pull - Internal seam: the function used to fetch the recent-traffic
   *   window (seed and notify-driven pulls alike). Defaults to
   *   {@link getRecentTraffic}; tests inject a controllable pull to exercise the
   *   subscribe-window ordering deterministically. Not part of the public
   *   contract.
   * @returns A {@link TrafficSubscription}; call `close()` to unsubscribe.
   */
  async subscribeTraffic(
    listener: TrafficListener,
    onError?: (err: unknown) => void,
    pull: (since?: number) => Promise<TrafficEvent[]> = (since) =>
      this.getRecentTraffic(since),
  ): Promise<TrafficSubscription> {
    if (!this.connected) {
      throw new Error(
        "meshcore-mcp client is not connected — call connect() before subscribeTraffic().",
      );
    }

    /** Pull, dedupe, advance the cursor, and emit only the new events. */
    const pullAndEmit = async (): Promise<void> => {
      const fresh = this.foldTraffic(await pull(this.trafficCursor));
      if (fresh.length > 0) await listener(fresh);
    };

    /** Chain a pull onto the serializing pump, isolating its failures. */
    const enqueuePull = (): void => {
      this.trafficPump = this.trafficPump
        .then(pullAndEmit)
        .catch((err: unknown) => {
          if (onError !== undefined) onError(err);
        });
    };

    // Seed the cursor from the current buffer tail BEFORE subscribing, so the
    // seed cannot race a notify-driven pull: the server fires no
    // resources/updated until a subscription exists, so no notification (hence
    // no enqueued pull) is possible yet. Folding marks the existing backlog seen
    // and advances the cursor without emitting — the startup backlog is not
    // replayed to the listener.
    try {
      this.foldTraffic(await pull());
    } catch (err) {
      if (onError !== undefined) onError(err);
    }

    // notify-then-pull: the notification carries only the uri; re-pull on each.
    this.client.setNotificationHandler(
      ResourceUpdatedNotificationSchema,
      (notification) => {
        if (notification.params.uri === TRAFFIC_LIVE_URI) enqueuePull();
      },
    );

    await this.client.subscribeResource({ uri: TRAFFIC_LIVE_URI });

    // An event pushed in the seed→subscribe gap fired no notification (nothing
    // was subscribed yet), so enqueue one initial pull to capture it. It runs on
    // the same pump as every notify-driven pull, deduped by `id`, so a backlog
    // event is never re-emitted and a gap/post-subscribe event is emitted once.
    enqueuePull();

    let closed = false;
    return {
      close: async (): Promise<void> => {
        if (closed) return;
        closed = true;
        this.client.removeNotificationHandler(
          ResourceUpdatedNotificationSchema.shape.method.value,
        );
        // Let any in-flight pump settle so the listener is quiescent on return.
        await this.trafficPump.catch(() => undefined);
        if (this.connected) {
          await this.client.unsubscribeResource({ uri: TRAFFIC_LIVE_URI });
        }
      },
    };
  }

  /**
   * Call a `meshcore-mcp` tool and return its **structured** output, typed as
   * `T`. Throws if the call is an MCP error result (`isError`) or carries no
   * structured content — `meshcore-mcp`'s read tools always return a typed
   * `outputSchema` result, so a missing one is a contract violation worth failing
   * loudly on rather than papering over (plan §2).
   */
  private async callStructured<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    if (!this.connected) {
      throw new Error(
        `meshcore-mcp client is not connected — call connect() before "${name}".`,
      );
    }
    const result = await this.client.callTool({ name, arguments: args });
    if (result.isError === true) {
      const text = extractText(result.content) ?? "(no detail)";
      throw new Error(`meshcore-mcp tool "${name}" failed: ${text}`);
    }
    if (result.structuredContent === undefined) {
      throw new Error(
        `meshcore-mcp tool "${name}" returned no structured content.`,
      );
    }
    return result.structuredContent as T;
  }
}

/** Pull the first text block out of an MCP tool result's content array. */
function extractText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
    ) {
      return block.text;
    }
  }
  return undefined;
}

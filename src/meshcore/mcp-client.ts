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
 * **M0 scope.** Only what M0 needs and tests: {@link connect}, {@link close},
 * {@link surveyMesh}, {@link getNodeHealth}. The live-traffic subscribe +
 * notify-then-pull ingestion (M1), `sendMessage` / `admin` (M3+) are deliberately
 * **not** pre-stubbed — they are added in their milestone against this same
 * connected client. The shape below (one injected `Transport`, one `Client`)
 * leaves room for them: M1 adds `setNotificationHandler` + `subscribeResource` +
 * a `getRecentTraffic(since)` pull, M3 adds `sendMessage` / `admin` tool calls.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { MeshSurvey, NodeHealth } from "@dpup/meshcore-mcp";

/** The MCP client identity advertised to the `meshcore-mcp` server. */
const CLIENT_NAME = "meshcore-elmer";
/** The MCP client protocol version advertised to the server. */
const CLIENT_VERSION = "0.0.0";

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

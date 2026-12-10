import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { AGY_MCP_DISPATCH_TOOL, type AntigravityAcpConfig } from "./config.ts";
import type { AcpMcpServerHttp } from "./acp-client.ts";

export const MCP_SERVER_NAME = "pi-tools";
export const MCP_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`;

export interface BridgedToolEntry {
  exposedName: string;
  piToolName: string;
  dispatchViaProxy?: boolean;
  tool: Tool;
}

export interface PiRegisteredToolInfo {
  name: string;
  description?: string;
  parameters?: unknown;
  promptGuidelines?: readonly string[];
  exposure?: string;
  namespace?: {
    name?: string;
    aliases?: readonly string[];
  };
}

export interface CollectedPiMcpServers {
  servers: Map<string, BridgedToolEntry[]>;
  bridgedPiToolNames: Set<string>;
}

function sanitizeServerName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned) return "pi-mcp";
  return cleaned === MCP_SERVER_NAME ? `pi-mcp-${cleaned}` : cleaned;
}

function extractMcpServerAndTool(info: PiRegisteredToolInfo): { server: string; toolName: string } | undefined {
  if (!info.name.startsWith("mcp__")) return undefined;
  const rest = info.name.slice("mcp__".length);
  const sepIdx = rest.indexOf("__");
  if (sepIdx <= 0 || sepIdx >= rest.length - 2) return undefined;

  const parsedServer = rest.slice(0, sepIdx);
  const toolName = rest.slice(sepIdx + 2);
  const alias = info.namespace?.aliases?.find((a) => typeof a === "string" && a.trim().length > 0);
  const nsName =
    typeof info.namespace?.name === "string" && info.namespace.name.startsWith("mcp__")
      ? info.namespace.name.slice("mcp__".length)
      : info.namespace?.name;
  const server = sanitizeServerName(alias || nsName || parsedServer);
  return { server, toolName };
}

/**
 * Groups Pi's registered `mcp__*` tools by MCP server so AGY can index each server
 * natively while routing tool calls back through Pi's authenticated MCP connections.
 */
export function collectPiMcpServers(
  allTools: readonly PiRegisteredToolInfo[],
  activeToolNames: ReadonlySet<string>,
  config: Pick<AntigravityAcpConfig, "excludeTools" | "includeTools" | "bridgeMcpServers">,
  proxyAvailable: boolean,
): CollectedPiMcpServers {
  const servers = new Map<string, BridgedToolEntry[]>();
  const bridgedPiToolNames = new Set<string>();
  if (!config.bridgeMcpServers) {
    return { servers, bridgedPiToolNames };
  }

  const excludeSet = new Set(config.excludeTools);
  const includeSet = config.includeTools ? new Set(config.includeTools) : undefined;
  const seenByServer = new Map<string, Set<string>>();

  for (const info of allTools) {
    if (info.exposure === "hidden") continue;
    const parsed = extractMcpServerAndTool(info);
    if (!parsed) continue;

    const { server, toolName } = parsed;
    const qualified = `${server}/${toolName}`;
    if (includeSet) {
      if (!includeSet.has(info.name) && !includeSet.has(qualified) && !includeSet.has(server)) {
        continue;
      }
    } else if (excludeSet.has(info.name) || excludeSet.has(qualified) || excludeSet.has(server)) {
      continue;
    }

    const isDirectlyActive = activeToolNames.has(info.name);
    // Non-direct (codemode/deferred) MCP tools require the AGY proxy tool to execute in Pi.
    if (!isDirectlyActive && !proxyAvailable) continue;

    let serverSeen = seenByServer.get(server);
    if (!serverSeen) {
      serverSeen = new Set();
      seenByServer.set(server, serverSeen);
    }
    if (serverSeen.has(toolName)) continue;
    serverSeen.add(toolName);

    const tool: Tool = {
      name: info.name,
      description: info.description || toolName,
      parameters: (info.parameters ?? { type: "object", properties: {} }) as Tool["parameters"],
    };
    let list = servers.get(server);
    if (!list) {
      list = [];
      servers.set(server, list);
    }
    list.push({
      exposedName: toolName,
      piToolName: info.name,
      dispatchViaProxy: !isDirectlyActive,
      tool,
    });
    bridgedPiToolNames.add(info.name);
  }

  return { servers, bridgedPiToolNames };
}

export interface AcpToolCallLike {
  name?: string;
  title?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
}

export function extractMcpServerName(toolCall: AcpToolCallLike): string | undefined {
  for (const source of [toolCall.args, toolCall.rawInput]) {
    if (!source || typeof source !== "object") continue;
    for (const key of ["ServerName", "serverName", "server_name", "server"]) {
      const val = source[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return undefined;
}

export interface PendingPiToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

interface DeferredToolCall {
  call: PendingPiToolCall;
  resolve: (result: CallToolResult) => void;
}

function sanitizeInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  // Round-trip through JSON to drop Symbols (TypeBox's Kind symbol) and non-JSON properties.
  const cloned = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  if (cloned.type !== "object") {
    return { type: "object", properties: {}, ...cloned };
  }
  if (!cloned.properties || typeof cloned.properties !== "object") {
    cloned.properties = {};
  }
  return cloned;
}

function stripInjectedToolSummary(
  tool: Tool | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!("toolSummary" in args)) return args;
  const props =
    tool?.parameters && typeof tool.parameters === "object" && "properties" in tool.parameters
      ? (tool.parameters as { properties?: Record<string, unknown> }).properties
      : undefined;
  if (props && "toolSummary" in props) {
    return args;
  }
  const { toolSummary: _ignored, ...rest } = args;
  return rest;
}

function toMcpToolResult(msg: ToolResultMessage): CallToolResult {
  const content: CallToolResult["content"] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      content.push({ type: "image", data: part.data, mimeType: part.mimeType });
    }
  }
  if (content.length === 0) {
    content.push({ type: "text", text: msg.isError ? "Tool execution failed." : "OK" });
  }
  return {
    content,
    ...(msg.isError ? { isError: true } : {}),
  };
}

export class PiMcpToolBridge {
  private server: http.Server | undefined;
  private port = 0;
  private readonly token = randomBytes(24).toString("hex");
  private tools: Tool[] = [];
  private servers = new Map<string, Map<string, BridgedToolEntry>>([[MCP_SERVER_NAME, new Map()]]);
  private allowedProxyTools = new Set<string>();
  private callCounter = 0;

  private readonly inflight = new Map<string, DeferredToolCall>();
  private queuedForDispatch: PendingPiToolCall[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private batchListener: ((batch: PendingPiToolCall[]) => void) | undefined;

  async ensureStarted(): Promise<{ url: string; token: string }> {
    if (this.server && this.port > 0) {
      return { url: `http://127.0.0.1:${this.port}/mcp`, token: this.token };
    }

    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => {
        httpServer.off("error", reject);
        resolve();
      });
    });

    const address = httpServer.address() as AddressInfo | null;
    if (!address) {
      httpServer.close();
      throw new Error("Failed to bind loopback MCP bridge server.");
    }
    this.server = httpServer;
    this.port = address.port;
    return { url: `http://127.0.0.1:${this.port}/mcp`, token: this.token };
  }

  getAcpMcpServerConfig(): AcpMcpServerHttp {
    if (!this.server || this.port <= 0) {
      throw new Error("MCP bridge server is not started.");
    }
    return {
      type: "http",
      name: MCP_SERVER_NAME,
      url: `http://127.0.0.1:${this.port}/mcp`,
      headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
    };
  }

  getAcpMcpServerConfigs(): AcpMcpServerHttp[] {
    const configs: AcpMcpServerHttp[] = [this.getAcpMcpServerConfig()];
    for (const [serverName, entries] of this.servers.entries()) {
      if (serverName === MCP_SERVER_NAME || entries.size === 0) continue;
      configs.push({
        type: "http",
        name: serverName,
        url: `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(serverName)}`,
        headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
      });
    }
    return configs;
  }

  isBridgeToolName(acpToolName: string): boolean {
    if (acpToolName.startsWith(MCP_TOOL_PREFIX)) return true;
    for (const serverName of this.servers.keys()) {
      if (
        acpToolName.startsWith(`mcp_${serverName}_`) ||
        acpToolName.startsWith(`${serverName}/`) ||
        acpToolName.startsWith(`${serverName}:`) ||
        acpToolName.startsWith(`${serverName}__`)
      ) {
        return true;
      }
    }
    return false;
  }

  isBridgeToolCall(toolCall: AcpToolCallLike): boolean {
    if (typeof toolCall.name === "string" && toolCall.name && this.isBridgeToolName(toolCall.name)) {
      return true;
    }
    const serverName = extractMcpServerName(toolCall);
    return Boolean(serverName && this.servers.has(serverName));
  }

  isAllowedProxyTool(piToolName: string): boolean {
    return this.allowedProxyTools.has(piToolName);
  }

  setTools(tools: readonly Tool[]): void {
    const deduped = new Map<string, Tool>();
    const entries = new Map<string, BridgedToolEntry>();
    for (const tool of tools) {
      deduped.set(tool.name, tool);
      entries.set(tool.name, {
        exposedName: tool.name,
        piToolName: tool.name,
        dispatchViaProxy: false,
        tool,
      });
    }
    this.tools = [...deduped.values()];
    this.servers.set(MCP_SERVER_NAME, entries);
  }

  setExtraServers(extraServers: ReadonlyMap<string, readonly BridgedToolEntry[]>): void {
    for (const key of [...this.servers.keys()]) {
      if (key !== MCP_SERVER_NAME) {
        this.servers.delete(key);
      }
    }
    this.allowedProxyTools.clear();
    for (const [serverName, list] of extraServers.entries()) {
      if (serverName === MCP_SERVER_NAME || list.length === 0) continue;
      const map = new Map<string, BridgedToolEntry>();
      for (const entry of list) {
        map.set(entry.exposedName, entry);
        if (entry.dispatchViaProxy) {
          this.allowedProxyTools.add(entry.piToolName);
        }
      }
      this.servers.set(serverName, map);
    }
  }

  getExtraServerNames(): string[] {
    return [...this.servers.keys()].filter((name) => name !== MCP_SERVER_NAME);
  }

  getTools(): readonly Tool[] {
    return this.tools;
  }

  setBatchListener(listener: ((batch: PendingPiToolCall[]) => void) | undefined): void {
    this.batchListener = listener;
    if (!listener) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      return;
    }
    if (this.queuedForDispatch.length > 0 && !this.flushTimer) {
      this.scheduleFlush();
    }
  }

  drainQueuedCalls(): PendingPiToolCall[] {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.queuedForDispatch.length === 0) return [];
    const batch = this.queuedForDispatch;
    this.queuedForDispatch = [];
    return batch;
  }

  requeueCalls(batch: readonly PendingPiToolCall[]): void {
    if (batch.length === 0) return;
    this.queuedForDispatch = [...batch, ...this.queuedForDispatch];
    if (this.batchListener && !this.flushTimer) {
      this.scheduleFlush();
    }
  }

  hasPendingCall(toolCallId: string): boolean {
    return this.inflight.has(toolCallId);
  }

  hasAnyPendingCalls(): boolean {
    return this.inflight.size > 0;
  }

  resolveToolResults(results: readonly ToolResultMessage[]): number {
    let resolvedCount = 0;
    for (const msg of results) {
      const entry = this.inflight.get(msg.toolCallId);
      if (!entry) continue;
      this.inflight.delete(msg.toolCallId);
      entry.resolve(toMcpToolResult(msg));
      resolvedCount++;
    }
    return resolvedCount;
  }

  abortAll(reason: string): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.queuedForDispatch = [];
    for (const [id, entry] of this.inflight.entries()) {
      this.inflight.delete(id);
      entry.resolve({
        isError: true,
        content: [{ type: "text", text: reason }],
      });
    }
  }

  async close(): Promise<void> {
    this.abortAll("Pi MCP bridge closed.");
    const srv = this.server;
    this.server = undefined;
    this.port = 0;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    // Coalesce concurrent parallel MCP tool calls from agy into a single Pi toolUse batch.
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (!this.batchListener || this.queuedForDispatch.length === 0) return;
      const batch = this.queuedForDispatch;
      this.queuedForDispatch = [];
      this.batchListener(batch);
    }, 20);
  }

  private enqueueToolCall(
    serverName: string,
    exposedName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const entry = this.servers.get(serverName)?.get(exposedName);
    if (!entry) {
      return Promise.resolve({
        isError: true,
        content: [{ type: "text", text: `Tool "${exposedName}" is not currently active in Pi.` }],
      });
    }

    const args = stripInjectedToolSummary(entry.tool, rawArgs);
    const toolCallId = `agymcp_${++this.callCounter}_${randomBytes(4).toString("hex")}`;
    const call: PendingPiToolCall = entry.dispatchViaProxy
      ? {
          toolCallId,
          toolName: AGY_MCP_DISPATCH_TOOL,
          args: { tool: entry.piToolName, arguments: args },
        }
      : {
          toolCallId,
          toolName: entry.piToolName,
          args,
        };

    return new Promise<CallToolResult>((resolve) => {
      this.inflight.set(toolCallId, { call, resolve });
      this.queuedForDispatch.push(call);
      if (this.batchListener) {
        this.scheduleFlush();
      }
    });
  }

  private resolveServerForPath(pathname: string): string | undefined {
    if (pathname === "/mcp") return MCP_SERVER_NAME;
    if (!pathname.startsWith("/mcp/")) return undefined;
    const raw = pathname.slice("/mcp/".length);
    if (!raw || raw.includes("/")) return undefined;
    try {
      const decoded = decodeURIComponent(raw);
      return this.servers.has(decoded) ? decoded : undefined;
    } catch {
      return undefined;
    }
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const debug = process.env.PI_ANTIGRAVITY_ACP_DEBUG === "1";
    const pathname = (req.url || "/").split("?")[0];
    const serverName = this.resolveServerForPath(pathname);
    const serverTools = serverName ? this.servers.get(serverName) : undefined;
    if (debug) {
      process.stderr.write(
        `[agy-acp:mcp] ${req.method} ${pathname} server=${serverName ?? "none"} auth=${req.headers.authorization ? "present" : "none"} tools=${serverTools?.size ?? 0}\n`,
      );
    }
    if (!serverName || !serverTools) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }

    if (req.headers.authorization !== `Bearer ${this.token}`) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("Unauthorized");
      return;
    }

    const mcpServer = new Server(
      { name: serverName, version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
      const current = this.servers.get(serverName);
      return {
        tools: [...(current?.values() ?? [])].map((entry) => ({
          name: entry.exposedName,
          description: entry.tool.description || entry.exposedName,
          inputSchema: sanitizeInputSchema(entry.tool.parameters),
        })),
      };
    });

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args =
        request.params.arguments && typeof request.params.arguments === "object"
          ? (request.params.arguments as Record<string, unknown>)
          : {};
      return await this.enqueueToolCall(serverName, name, args);
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
            id: null,
          }),
        );
      }
    }
  }
}

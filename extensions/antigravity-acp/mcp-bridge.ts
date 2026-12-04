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

export const MCP_SERVER_NAME = "pi-tools";
export const MCP_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`;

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
  private toolsByName = new Map<string, Tool>();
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

  getAcpMcpServerConfig(): {
    type: "http";
    name: string;
    url: string;
    headers: Array<{ name: string; value: string }>;
  } {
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

  setTools(tools: readonly Tool[]): void {
    const deduped = new Map<string, Tool>();
    for (const tool of tools) {
      deduped.set(tool.name, tool);
    }
    this.tools = [...deduped.values()];
    this.toolsByName = deduped;
  }

  getTools(): readonly Tool[] {
    return this.tools;
  }

  setBatchListener(listener: ((batch: PendingPiToolCall[]) => void) | undefined): void {
    this.batchListener = listener;
    if (listener && this.queuedForDispatch.length > 0 && !this.flushTimer) {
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

  private enqueueToolCall(toolName: string, rawArgs: Record<string, unknown>): Promise<CallToolResult> {
    const tool = this.toolsByName.get(toolName);
    if (!tool) {
      return Promise.resolve({
        isError: true,
        content: [{ type: "text", text: `Tool "${toolName}" is not currently active in Pi.` }],
      });
    }

    const args = stripInjectedToolSummary(tool, rawArgs);
    const toolCallId = `agymcp_${++this.callCounter}_${randomBytes(4).toString("hex")}`;
    const call: PendingPiToolCall = { toolCallId, toolName, args };

    return new Promise<CallToolResult>((resolve) => {
      this.inflight.set(toolCallId, { call, resolve });
      this.queuedForDispatch.push(call);
      if (this.batchListener) {
        this.scheduleFlush();
      }
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const debug = process.env.PI_ANTIGRAVITY_ACP_DEBUG === "1";
    const pathname = (req.url || "/").split("?")[0];
    if (debug) {
      process.stderr.write(
        `[agy-acp:mcp] ${req.method} ${pathname} auth=${req.headers.authorization ? "present" : "none"} tools=${this.tools.length}\n`,
      );
    }
    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }

    if (req.headers.authorization !== `Bearer ${this.token}`) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("Unauthorized");
      return;
    }

    const mcpServer = new Server(
      { name: MCP_SERVER_NAME, version: "0.1.0" },
      { capabilities: { tools: {} } },
    );

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools.map((tool) => ({
        name: tool.name,
        description: tool.description || tool.name,
        inputSchema: sanitizeInputSchema(tool.parameters),
      })),
    }));

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args =
        request.params.arguments && typeof request.params.arguments === "object"
          ? (request.params.arguments as Record<string, unknown>)
          : {};
      return await this.enqueueToolCall(name, args);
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

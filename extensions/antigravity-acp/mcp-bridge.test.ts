import { describe, expect, test } from "bun:test";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import antigravityAcp from "../antigravity-acp.ts";
import {
  AGY_MCP_DISPATCH_TOOL,
  AGY_NATIVE_TOOL,
  DEFAULT_EXCLUDED_PI_TOOLS,
  filterBridgedTools,
  type AntigravityAcpConfig,
} from "./config.ts";
import { PiMcpToolBridge, collectPiMcpServers } from "./mcp-bridge.ts";

function makeConfig(overrides: Partial<AntigravityAcpConfig> = {}): AntigravityAcpConfig {
  return {
    binary: "agy",
    mode: "auto",
    autoApproveNative: false,
    bridgeMcpServers: true,
    forwardSystemInstructions: true,
    maxSystemInstructionsBytes: 16_000,
    excludeTools: [...DEFAULT_EXCLUDED_PI_TOOLS],
    maxToolSchemaBytes: 60_000,
    ...overrides,
  };
}

async function mcpPost(
  url: string,
  token: string | undefined,
  body: Record<string, unknown>,
): Promise<{ status: number; payload: any }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data: "));
    return { status: res.status, payload: dataLine ? JSON.parse(dataLine.slice(6)) : text };
  }
  try {
    return { status: res.status, payload: JSON.parse(text) };
  } catch {
    return { status: res.status, payload: text };
  }
}

describe("antigravity-acp MCP tool bridge", () => {
  test("sanitizes TypeBox schemas, deduplicates registrations, and enforces exclude/include filters", async () => {
    const prParams = Type.Object({
      repository: Type.String({ description: "owner/repo" }),
      number: Type.Number({ description: "PR number" }),
    });
    const tools: Tool[] = [
      { name: "read", description: "built-in read", parameters: Type.Object({ path: Type.String() }) },
      { name: "pr_subscribe", description: "old description", parameters: prParams },
      { name: "pr_subscribe", description: "Watch a GitHub PR", parameters: prParams },
      { name: "pr_subscriptions", description: "List subscriptions", parameters: Type.Object({}) },
    ];

    const filtered = filterBridgedTools(tools, makeConfig());
    expect(filtered.bridged.map((t) => t.name)).toEqual(["pr_subscribe", "pr_subscriptions"]);
    expect(filtered.skipped).toEqual([{ name: "read", reason: "built-in/excluded" }]);

    const allowlisted = filterBridgedTools(tools, makeConfig({ includeTools: ["pr_subscribe"] }));
    expect(allowlisted.bridged.map((t) => t.name)).toEqual(["pr_subscribe"]);

    const bridge = new PiMcpToolBridge();
    try {
      // Even if duplicates are passed directly to setTools, tools/list must not duplicate them.
      bridge.setTools([...filtered.bridged, filtered.bridged[0]]);
      const { url, token } = await bridge.ensureStarted();

      const { status, payload } = await mcpPost(url, token, { method: "tools/list", params: {} });
      expect(status).toBe(200);
      const listed = payload.result.tools as Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      }>;
      expect(listed.map((t) => t.name)).toEqual(["pr_subscribe", "pr_subscriptions"]);
      expect(listed[0].description).toBe("Watch a GitHub PR");
      expect(listed[0].inputSchema).toMatchObject({
        type: "object",
        properties: {
          repository: { type: "string", description: "owner/repo" },
          number: { type: "number", description: "PR number" },
        },
        required: ["repository", "number"],
      });
    } finally {
      await bridge.close();
    }
  });

  test("handles tool call success, error, cancellation, and strips injected toolSummary", async () => {
    const bridge = new PiMcpToolBridge();
    try {
      bridge.setTools([
        {
          name: "pr_subscribe",
          description: "Watch a PR",
          parameters: Type.Object({ repository: Type.String(), number: Type.Number() }),
        },
      ]);
      const { url, token } = await bridge.ensureStarted();

      // 1. Success + strip injected toolSummary
      const seenCalls: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown> }> = [];
      bridge.setBatchListener((batch) => {
        seenCalls.push(...batch);
        const results: ToolResultMessage[] = batch.map((call) => ({
          role: "toolResult",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          content: [{ type: "text", text: `Subscribed ${call.args.repository}#${call.args.number}` }],
          isError: false,
          timestamp: Date.now(),
        }));
        bridge.resolveToolResults(results);
      });

      const okRes = await mcpPost(url, token, {
        method: "tools/call",
        params: {
          name: "pr_subscribe",
          arguments: { repository: "fixture/repo", number: 42, toolSummary: "Injected by AGY" },
        },
      });
      expect(okRes.status).toBe(200);
      expect(okRes.payload.result.isError).toBeUndefined();
      expect(okRes.payload.result.content).toEqual([
        { type: "text", text: "Subscribed fixture/repo#42" },
      ]);
      expect(seenCalls[0]?.args).toEqual({ repository: "fixture/repo", number: 42 });

      // 2. Error / Pi permission hook denial
      bridge.setBatchListener((batch) => {
        bridge.resolveToolResults(
          batch.map((call) => ({
            role: "toolResult",
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            content: [{ type: "text", text: "Denied by Pi policy hook" }],
            isError: true,
            timestamp: Date.now(),
          })),
        );
      });

      const errRes = await mcpPost(url, token, {
        method: "tools/call",
        params: { name: "pr_subscribe", arguments: { repository: "fixture/repo", number: 42 } },
      });
      expect(errRes.status).toBe(200);
      expect(errRes.payload.result.isError).toBe(true);
      expect(errRes.payload.result.content).toEqual([
        { type: "text", text: "Denied by Pi policy hook" },
      ]);

      // 3. Cancellation / abortAll
      bridge.setBatchListener(() => {
        setTimeout(() => bridge.abortAll("Aborted by user."), 10);
      });
      const cancelRes = await mcpPost(url, token, {
        method: "tools/call",
        params: { name: "pr_subscribe", arguments: { repository: "fixture/repo", number: 42 } },
      });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.payload.result.isError).toBe(true);
      expect(cancelRes.payload.result.content).toEqual([{ type: "text", text: "Aborted by user." }]);
    } finally {
      await bridge.close();
    }
  });

  test("enforces bearer auth and rejects inactive or excluded tools without dispatching to Pi", async () => {
    const bridge = new PiMcpToolBridge();
    let dispatched = false;
    try {
      bridge.setTools([
        { name: "pr_subscriptions", description: "List", parameters: Type.Object({}) },
      ]);
      bridge.setBatchListener(() => {
        dispatched = true;
      });
      const { url, token } = await bridge.ensureStarted();

      const unauth = await mcpPost(url, undefined, { method: "tools/list", params: {} });
      expect(unauth.status).toBe(401);

      const wrongToken = await mcpPost(url, "wrong-token", { method: "tools/list", params: {} });
      expect(wrongToken.status).toBe(401);

      const forbidden = await mcpPost(url, token, {
        method: "tools/call",
        params: { name: "bash", arguments: { command: "echo hi" } },
      });
      expect(forbidden.status).toBe(200);
      expect(forbidden.payload.result.isError).toBe(true);
      expect(dispatched).toBe(false);
    } finally {
      await bridge.close();
    }
  });

  test("bridges Pi MCP servers per-server and routes codemode tools via agy_mcp_dispatch", async () => {
    const allTools = [
      {
        name: "mcp__alpaca_paper__get_account",
        description: "Get paper account info",
        parameters: Type.Object({}),
        exposure: "codemode",
        namespace: { name: "mcp__alpaca_paper", aliases: ["alpaca-paper"] },
      },
      {
        name: "mcp__openobserve__query",
        description: "Run log query",
        parameters: Type.Object({ sql: Type.String() }),
        exposure: "direct",
        namespace: { name: "mcp__openobserve", aliases: ["openobserve"] },
      },
      {
        name: "mcp__secret__hidden_op",
        description: "Hidden tool",
        parameters: Type.Object({}),
        exposure: "hidden",
        namespace: { name: "mcp__secret", aliases: ["secret"] },
      },
    ];

    const activeNames = new Set(["mcp__openobserve__query", AGY_MCP_DISPATCH_TOOL]);
    const collected = collectPiMcpServers(allTools, activeNames, makeConfig(), true);

    expect([...collected.servers.keys()].sort()).toEqual(["alpaca-paper", "openobserve"]);
    expect(collected.bridgedPiToolNames.has("mcp__secret__hidden_op")).toBe(false);

    const bridge = new PiMcpToolBridge();
    try {
      bridge.setTools([]);
      bridge.setExtraServers(collected.servers);
      await bridge.ensureStarted();

      const configs = bridge.getAcpMcpServerConfigs();
      expect(configs.map((c) => c.name)).toEqual(["pi-tools", "alpaca-paper", "openobserve"]);
      expect(bridge.isBridgeToolName("mcp_alpaca-paper_get_account")).toBe(true);
      expect(bridge.isBridgeToolName("mcp_unknown_foo")).toBe(false);
      expect(
        bridge.isBridgeToolCall({
          name: "call_mcp_tool",
          rawInput: { ServerName: "pi-tools", ToolName: "pr_subscribe" },
        }),
      ).toBe(true);
      expect(
        bridge.isBridgeToolCall({
          name: "call_mcp_tool",
          args: { ServerName: "alpaca-paper", ToolName: "get_account" },
        }),
      ).toBe(true);
      expect(
        bridge.isBridgeToolCall({
          name: "call_mcp_tool",
          rawInput: { ServerName: "unbridged-server", ToolName: "foo" },
        }),
      ).toBe(false);
      expect(bridge.isAllowedProxyTool("mcp__alpaca_paper__get_account")).toBe(true);
      expect(bridge.isAllowedProxyTool("mcp__openobserve__query")).toBe(false);
      expect(bridge.isAllowedProxyTool("bash")).toBe(false);

      const alpacaCfg = configs.find((c) => c.name === "alpaca-paper")!;
      const token = alpacaCfg.headers![0].value.replace(/^Bearer /, "");

      const listed = await mcpPost(alpacaCfg.url, token, { method: "tools/list", params: {} });
      expect(listed.status).toBe(200);
      expect(listed.payload.result.tools.map((t: { name: string }) => t.name)).toEqual(["get_account"]);

      const dispatched: Array<{ toolName: string; args: Record<string, unknown> }> = [];
      bridge.setBatchListener((batch) => {
        for (const call of batch) {
          dispatched.push({ toolName: call.toolName, args: call.args });
        }
        bridge.resolveToolResults(
          batch.map((call) => ({
            role: "toolResult",
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            content: [{ type: "text", text: "account-ok" }],
            isError: false,
            timestamp: Date.now(),
          })),
        );
      });

      const callRes = await mcpPost(alpacaCfg.url, token, {
        method: "tools/call",
        params: { name: "get_account", arguments: {} },
      });
      expect(callRes.status).toBe(200);
      expect(callRes.payload.result.content).toEqual([{ type: "text", text: "account-ok" }]);
      expect(dispatched).toEqual([
        {
          toolName: AGY_MCP_DISPATCH_TOOL,
          args: { tool: "mcp__alpaca_paper__get_account", arguments: {} },
        },
      ]);
    } finally {
      await bridge.close();
    }
  });

  test("retains queued tool calls while batch listener is detached or requeued", async () => {
    const bridge = new PiMcpToolBridge();
    try {
      bridge.setTools([
        { name: "pr_subscriptions", description: "List", parameters: Type.Object({}) },
      ]);
      const { url, token } = await bridge.ensureStarted();

      // Call arrives while listener is detached (e.g. Pi is running a native tool).
      const pendingRes = mcpPost(url, token, {
        method: "tools/call",
        params: { name: "pr_subscriptions", arguments: {} },
      });

      await new Promise((r) => setTimeout(r, 40));

      // First listener simulates an unattached stream and requeues; second resolves.
      let requeued = false;
      bridge.setBatchListener((batch) => {
        if (!requeued) {
          requeued = true;
          bridge.setBatchListener(undefined);
          bridge.requeueCalls(batch);
          setTimeout(() => {
            bridge.setBatchListener((retryBatch) => {
              bridge.resolveToolResults(
                retryBatch.map((call) => ({
                  role: "toolResult",
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  content: [{ type: "text", text: "delivered-after-reattach" }],
                  isError: false,
                  timestamp: Date.now(),
                })),
              );
            });
          }, 10);
        }
      });

      const res = await pendingRes;
      expect(res.status).toBe(200);
      expect(res.payload.result.content).toEqual([
        { type: "text", text: "delivered-after-reattach" },
      ]);
    } finally {
      await bridge.close();
    }
  });

  test("registers only the agy provider and keeps agy_mcp_dispatch inactive for non-AGY sessions", () => {
    const providers: string[] = [];
    const registeredTools: Array<{ name: string; defaultActive?: boolean }> = [];
    const commands: string[] = [];

    antigravityAcp({
      registerProvider: (id: string) => providers.push(id),
      registerTool: (tool: { name: string; defaultActive?: boolean }) => registeredTools.push(tool),
      registerCommand: (name: string) => commands.push(name),
      on: () => {},
      appendEntry: () => {},
      getActiveTools: () => [],
      getAllTools: () => [],
    } as never);

    expect(registeredTools.map((t) => ({ name: t.name, defaultActive: t.defaultActive }))).toEqual(
      providers.length > 0
        ? [
            { name: AGY_MCP_DISPATCH_TOOL, defaultActive: false },
            { name: AGY_NATIVE_TOOL, defaultActive: false },
          ]
        : [],
    );
    if (providers.length > 0) {
      expect(providers).toEqual(["agy"]);
      expect(commands).toEqual(["agy"]);
    }
  });
});

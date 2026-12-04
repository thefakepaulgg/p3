import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  buildPiSessionInstructions,
  buildToollessPromptBlocks,
  getContextTools,
  getTrailingUserMessages,
  getTurnContinuation,
  isToollessOneShotContext,
  userMessagesToAcpPrompt,
} from "./messages.ts";

function userMsg(text: string): UserMessage {
  return { role: "user", content: text, timestamp: 1 };
}

function assistantMsg(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "antigravity-acp",
    provider: "agy",
    model: "gemini-4-neon",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function toolResultMsg(id: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "subagent",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  };
}

describe("antigravity-acp message continuation", () => {
  test("collects all trailing queued notifications without replaying prior turns", () => {
    const messages: Message[] = [
      userMsg("earlier prompt"),
      assistantMsg(),
      userMsg("[subagent-a] finished"),
      userMsg("[subagent-b] finished"),
    ];

    const trailing = getTrailingUserMessages(messages);
    expect(trailing.map((m) => m.content)).toEqual([
      "[subagent-a] finished",
      "[subagent-b] finished",
    ]);

    const blocks = userMessagesToAcpPrompt(trailing);
    expect(blocks).toEqual([
      { type: "text", text: "[subagent-a] finished" },
      { type: "text", text: "\n\n" },
      { type: "text", text: "[subagent-b] finished" },
    ]);
  });

  test("preserves tool results when a mid-turn steer notification follows them", () => {
    const messages: Message[] = [
      userMsg("run task"),
      assistantMsg(),
      toolResultMsg("call_1", "tool output"),
      userMsg("[subagent-a] completed while tool ran"),
    ];

    const cont = getTurnContinuation(messages);
    expect(cont.toolResults.map((r) => r.toolCallId)).toEqual(["call_1"]);
    expect(cont.steerMessages.map((m) => m.content)).toEqual([
      "[subagent-a] completed while tool ran",
    ]);
  });

  test("identifies tool-less single-turn utility contexts such as compaction summarization", () => {
    expect(
      isToollessOneShotContext({
        messages: [userMsg("<conversation>...</conversation>")],
      }),
    ).toBe(true);

    expect(
      isToollessOneShotContext({
        tools: [],
        messages: [userMsg("Summarize this")],
      }),
    ).toBe(true);

    expect(
      isToollessOneShotContext({
        tools: [{ name: "subagent", description: "run", parameters: {} as never }],
        messages: [userMsg("normal coding prompt")],
      }),
    ).toBe(false);

    expect(
      isToollessOneShotContext({
        messages: [userMsg("turn 1"), assistantMsg(), userMsg("turn 2")],
      }),
    ).toBe(false);
  });

  test("prepends custom systemPrompt inline for tool-less one-shot prompts", () => {
    const blocks = buildToollessPromptBlocks({
      systemPrompt: "You are a summarization assistant.",
      messages: [userMsg("<conversation>hi</conversation>")],
    });

    expect(blocks).toEqual([
      { type: "text", text: "You are a summarization assistant." },
      { type: "text", text: "\n\n" },
      { type: "text", text: "<conversation>hi</conversation>" },
    ]);
  });

  test("resolves active tools from normalized Pi 1.x system messages and respects removals", () => {
    const prSub = {
      name: "pr_subscribe",
      description: "Subscribe to a PR",
      parameters: { type: "object", properties: { repository: { type: "string" } } } as never,
    };
    const subagent = {
      name: "subagent",
      description: "Launch subagent",
      parameters: { type: "object", properties: {} } as never,
    };

    const messages: Message[] = [
      {
        role: "system",
        content: "You are a coding assistant.",
        toolsAdded: [prSub, subagent],
        timestamp: 1,
      },
      userMsg("watch this PR"),
      {
        role: "system",
        content: "",
        toolsRemoved: [{ name: "subagent" }],
        timestamp: 2,
      },
      userMsg("still watching"),
    ];

    const resolved = getContextTools({ messages });
    expect(resolved.map((t) => t.name)).toEqual(["pr_subscribe"]);
    expect(isToollessOneShotContext({ messages: [messages[0], userMsg("hi")] })).toBe(false);

    const toollessNormalized: Message[] = [
      { role: "system", content: "Summarize the transcript.", timestamp: 1 },
      userMsg("<conversation>hello</conversation>"),
    ];
    expect(getContextTools({ messages: toollessNormalized })).toEqual([]);
    expect(isToollessOneShotContext({ messages: toollessNormalized })).toBe(true);
    expect(buildToollessPromptBlocks({ messages: toollessNormalized })).toEqual([
      { type: "text", text: "Summarize the transcript." },
      { type: "text", text: "\n\n" },
      { type: "text", text: "<conversation>hello</conversation>" },
    ]);
  });

  test("builds compact Pi session instructions delta with guidelines, custom prompts, and truncation", () => {
    expect(buildPiSessionInstructions({})).toBeUndefined();

    const block = buildPiSessionInstructions({
      customPrompt: "Always answer in haiku.",
      appendSystemPrompt: "Use metric units.",
      sections: {
        mcp_servers: "should be omitted when bridged natively",
        memory: "Remember project codename is Orion.",
      },
      toolGuidelines: [
        "End every PR comment with <!-- pi-agent -->.",
        "End every PR comment with <!-- pi-agent -->.",
      ],
      omitMcpServersSection: true,
    });

    expect(block).toContain("<pi_session_instructions>");
    expect(block).toContain("Always answer in haiku.");
    expect(block).toContain("Use metric units.");
    expect(block).toContain("<memory>\nRemember project codename is Orion.\n</memory>");
    expect(block).not.toContain("mcp_servers");
    expect(block?.match(/<!-- pi-agent -->/g)).toHaveLength(1);

    const truncated = buildPiSessionInstructions({
      appendSystemPrompt: "x".repeat(500),
      maxBytes: 100,
    });
    expect(truncated).toContain("...[truncated]");
    expect(Buffer.byteLength(truncated!, "utf8")).toBeLessThan(200);
  });
});

import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  buildToollessPromptBlocks,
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
});

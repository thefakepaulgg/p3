import {
  getCurrentTools,
  getSystemMessageText,
  normalizeContext,
  type Context,
  type Message,
  type Tool,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "./acp-client.ts";

export interface TurnContinuation {
  toolResults: ToolResultMessage[];
  steerMessages: UserMessage[];
}

/**
 * Inspects messages appended after the last assistant message.
 * Preserves tool results even when mid-turn steer notifications (`role: "user"`)
 * arrive after them, so in-flight ACP tool calls can resolve before delivering
 * the queued steer messages.
 */
export function getTurnContinuation(messages: readonly Message[]): TurnContinuation {
  const slice: Message[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") break;
    slice.push(msg);
  }
  slice.reverse();

  const toolResults: ToolResultMessage[] = [];
  const steerMessages: UserMessage[] = [];
  let seenToolResult = false;

  for (const msg of slice) {
    if (msg.role === "toolResult") {
      seenToolResult = true;
      toolResults.push(msg);
    } else if (msg.role === "user" && seenToolResult) {
      steerMessages.push(msg);
    }
  }

  return { toolResults, steerMessages };
}

/**
 * Collects all consecutive user messages at the tail of `messages` (e.g. a user
 * prompt plus queued `nextTurn`/`followUp` subagent completion notifications).
 */
export function getTrailingUserMessages(messages: readonly Message[]): UserMessage[] {
  const result: UserMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "user") {
      result.push(msg);
    } else {
      break;
    }
  }
  return result.reverse();
}

export function userMessagesToAcpPrompt(messages: readonly UserMessage[]): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (i > 0 && blocks.length > 0) {
      blocks.push({ type: "text", text: "\n\n" });
    }
    if (typeof msg.content === "string") {
      blocks.push({ type: "text", text: msg.content });
      continue;
    }
    for (const part of msg.content) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image") {
        blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

/**
 * Resolves the active Pi tool declarations for a `streamSimple` request.
 *
 * Pi 1.x normalizes request contexts before calling providers, moving `context.tools`
 * onto `system` messages (`toolsAdded` / `toolsRemoved`). Using `normalizeContext` +
 * `getCurrentTools` handles both normalized transcripts and legacy `context.tools`
 * callers while still returning `[]` for explicit tool-less requests.
 */
export function getContextTools(
  context: Pick<Context, "tools" | "messages" | "systemPrompt">,
): Tool[] {
  const normalized = normalizeContext({
    messages: context.messages,
    ...(context.tools !== undefined ? { tools: context.tools } : {}),
    ...(context.systemPrompt !== undefined ? { systemPrompt: context.systemPrompt } : {}),
  });
  return getCurrentTools(normalized.messages);
}

/**
 * Returns true for tool-less single-turn utility requests such as Pi compaction
 * or branch summarization, which expect a plain text response with no tool calls
 * and must not reuse or pollute the persistent coding ACP session.
 */
export function isToollessOneShotContext(
  context: Pick<Context, "tools" | "messages" | "systemPrompt">,
): boolean {
  if (getContextTools(context).length > 0) {
    return false;
  }
  const nonSystemMessages = context.messages.filter((msg) => msg.role !== "system");
  return nonSystemMessages.length === 1 && nonSystemMessages[0]?.role === "user";
}

/**
 * Builds ACP prompt blocks for a tool-less one-shot request, preserving any
 * custom `systemPrompt` or leading system message instructions inline.
 */
export function buildToollessPromptBlocks(
  context: Pick<Context, "systemPrompt" | "messages">,
): AcpPromptBlock[] {
  const userBlocks = userMessagesToAcpPrompt(getTrailingUserMessages(context.messages));
  const systemParts: string[] = [];
  if (context.systemPrompt?.trim()) {
    systemParts.push(context.systemPrompt.trim());
  }
  for (const msg of context.messages) {
    if (msg.role !== "system") continue;
    const text = getSystemMessageText(msg).trim();
    if (text) systemParts.push(text);
  }
  const systemPrompt = systemParts.join("\n\n").trim();
  if (!systemPrompt) {
    return userBlocks;
  }
  return [
    { type: "text", text: systemPrompt },
    { type: "text", text: "\n\n" },
    ...userBlocks,
  ];
}

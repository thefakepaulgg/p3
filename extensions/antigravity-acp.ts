import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  AcpClient,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpSessionUpdateEvent,
} from "./antigravity-acp/acp-client.ts";
import {
  NativeToolTracker,
  activityToToolText,
  formatWorkingLabel,
  isActivityError,
  renderNativeToolCall,
  renderNativeToolResult,
  type AgyNativeToolArgs,
  type AgyNativeToolDetails,
} from "./antigravity-acp/activity.ts";
import {
  AGY_MCP_DISPATCH_TOOL,
  AGY_NATIVE_TOOL,
  filterBridgedTools,
  loadConfig,
  type AgyMode,
  type AntigravityAcpConfig,
  type BridgedToolFilterResult,
} from "./antigravity-acp/config.ts";
import {
  PiMcpToolBridge,
  collectPiMcpServers,
  extractMcpServerName,
  type PendingPiToolCall,
  type PiRegisteredToolInfo,
} from "./antigravity-acp/mcp-bridge.ts";
import {
  buildPiSessionInstructions,
  buildToollessPromptBlocks,
  getContextTools,
  getTrailingUserMessages,
  getTurnContinuation,
  isToollessOneShotContext,
  userMessagesToAcpPrompt,
  type PiSystemPromptDeltaInput,
} from "./antigravity-acp/messages.ts";
import { emptyUsage, mapAcpUsage, mergePromptResults } from "./antigravity-acp/usage.ts";
import {
  API_ID,
  PROVIDER_ID,
  discoverModelsFromCli,
  loadCachedModels,
  mapThinkingLevelToAcp,
  modelsFromAcpConfigOptions,
  saveCachedModels,
  type AcpConfigOption,
} from "./antigravity-acp/models.ts";

const SESSION_ENTRY_TYPE = "antigravity-acp-session";
const STATUS_KEY = "antigravity-acp";

interface PersistedSessionEntry {
  acpSessionId: string;
  cwd: string;
}

interface AttachedStream {
  stream: AssistantMessageEventStream;
  partial: AssistantMessage;
  openBlock: { type: "text" | "thinking"; index: number } | undefined;
  abortCleanup: (() => void) | undefined;
  ended: boolean;
}

interface InFlightTurn {
  acpSessionId: string;
  cwd: string;
  model: Model<Api>;
  attached: AttachedStream | undefined;
  bufferedUpdates: AcpSessionUpdateEvent[];
  awaitingToolCallIds: Set<string>;
  bridgedToolCallIds: Set<string>;
  queuedSteerPrompts: AcpPromptBlock[][];
  promptRunning: boolean;
  steeringCancelInFlight: boolean;
  pendingMcpAcksBeforeSteerCancel: number;
  steerCancelTimer: ReturnType<typeof setTimeout> | undefined;
  nativeTools: NativeToolTracker;
  nativeToolAvailable: boolean;
  queuedNativeCalls: PendingPiToolCall[];
  nativeFlushTimer: ReturnType<typeof setTimeout> | undefined;
  contextUsedTokens?: number;
  accumulatedResult?: AcpPromptResult;
  finishedResult?: AcpPromptResult;
  finishedError?: Error;
  aborted: boolean;
}

function createPartialMessage(model: Model<Api>, providerThinkingLevel?: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    ...(providerThinkingLevel ? { providerThinkingLevel } : {}),
    usage: emptyUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBinary(binary: string): string | undefined {
  if (isAbsolute(binary) || binary.includes("/")) {
    return isExecutable(binary) ? binary : undefined;
  }
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  const fallbacks = [
    join(homedir(), ".gemini", "antigravity-cli", "bin"),
    join(homedir(), ".local", "bin"),
  ];
  for (const dir of [...dirs, ...fallbacks]) {
    const candidate = join(dir, binary);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export default function antigravityAcp(pi: ExtensionAPI): void {
  if (process.env.PI_OFFLINE === "1") return;

  let config: AntigravityAcpConfig = loadConfig();
  const resolvedBinary = resolveBinary(config.binary);
  if (!resolvedBinary) return;

  let models: ProviderModelConfig[] = loadCachedModels();
  const acp = new AcpClient(resolvedBinary);
  const mcpBridge = new PiMcpToolBridge();

  let latestCtx: ExtensionContext | undefined;
  let currentCwd = process.cwd();
  let activeAcpSessionId: string | undefined;
  let persistedAcpSessionId: string | undefined;
  let activeMode: AgyMode = config.mode;
  let appliedMode: string | undefined;
  let appliedModel: string | undefined;
  let appliedEffort: string | undefined;
  let activeConfigOptions: AcpConfigOption[] | undefined;
  let lastToolFilter: BridgedToolFilterResult = { bridged: [], skipped: [], totalBytes: 0 };
  let latestSystemPromptOptions: Pick<
    PiSystemPromptDeltaInput,
    "customPrompt" | "forceSystemPrompt" | "appendSystemPrompt" | "sections"
  > | undefined;
  let lastForwardedInstructionsHash: string | undefined;
  let activeTurn: InFlightTurn | undefined;
  const ephemeralTurns = new Map<string, InFlightTurn>();

  function setStatus(text: string | undefined): void {
    if (!latestCtx?.hasUI) return;
    try {
      latestCtx.ui.setStatus(STATUS_KEY, text);
    } catch {
      // ignore UI status errors
    }
  }

  function setWorkingMessage(text: string | undefined): void {
    if (!latestCtx?.hasUI || typeof latestCtx.ui.setWorkingMessage !== "function") return;
    try {
      latestCtx.ui.setWorkingMessage(text);
    } catch {
      // ignore UI working message errors
    }
  }

  function clearActivityUi(): void {
    setStatus(undefined);
    setWorkingMessage(undefined);
  }

  function refreshStatusFromTurn(turn: InFlightTurn): void {
    const active = turn.nativeTools.getActiveItem();
    if (active) {
      const label = formatWorkingLabel(active);
      setStatus(`agy: ${label}`);
      setWorkingMessage(`agy: ${label}`);
    } else {
      clearActivityUi();
    }
  }

  function clearNativeFlushTimer(turn: InFlightTurn): void {
    if (turn.nativeFlushTimer) {
      clearTimeout(turn.nativeFlushTimer);
      turn.nativeFlushTimer = undefined;
    }
  }

  function clearSteerCancelTimer(turn: InFlightTurn): void {
    if (turn.steerCancelTimer) {
      clearTimeout(turn.steerCancelTimer);
      turn.steerCancelTimer = undefined;
    }
  }

  function triggerSteerCancelNow(turn: InFlightTurn): void {
    clearSteerCancelTimer(turn);
    turn.pendingMcpAcksBeforeSteerCancel = 0;
    if (activeTurn !== turn || turn.aborted || !turn.promptRunning) return;
    acp.cancel(turn.acpSessionId);
  }

  function interruptForSteer(turn: InFlightTurn, resolvedMcpCount: number): void {
    clearNativeFlushTimer(turn);
    turn.bufferedUpdates = [];
    turn.queuedNativeCalls = [];
    turn.nativeTools.settleAll(true);
    clearActivityUi();
    mcpBridge.abortAll("Interrupted by user steer.");
    turn.steeringCancelInFlight = true;
    if (resolvedMcpCount > 0) {
      // Let AGY receive and record the just-resolved bridged MCP tool result(s)
      // over loopback HTTP before cancelling the remainder of the in-flight prompt.
      turn.pendingMcpAcksBeforeSteerCancel = resolvedMcpCount;
      clearSteerCancelTimer(turn);
      turn.steerCancelTimer = setTimeout(() => {
        triggerSteerCancelNow(turn);
      }, 250);
    } else {
      triggerSteerCancelNow(turn);
    }
  }

  function flushQueuedNativeCalls(turn: InFlightTurn): void {
    clearNativeFlushTimer(turn);
    if (turn.queuedNativeCalls.length === 0) return;
    if (!turn.attached || turn.attached.ended) return;
    const nativeBatch = turn.queuedNativeCalls.splice(0);
    const mcpBatch = mcpBridge.drainQueuedCalls();
    const combined = mcpBatch.length > 0 ? [...nativeBatch, ...mcpBatch] : nativeBatch;
    yieldToolBatchToPi(turn, combined);
  }

  function scheduleNativeFlush(turn: InFlightTurn): void {
    if (turn.nativeFlushTimer) return;
    turn.nativeFlushTimer = setTimeout(() => {
      turn.nativeFlushTimer = undefined;
      if (activeTurn !== turn || turn.aborted) return;
      flushQueuedNativeCalls(turn);
    }, 20);
  }

  function closeOpenBlock(attached: AttachedStream): void {
    const open = attached.openBlock;
    if (!open) return;
    attached.openBlock = undefined;
    const item = attached.partial.content[open.index];
    if (open.type === "text" && item?.type === "text") {
      attached.stream.push({
        type: "text_end",
        contentIndex: open.index,
        content: item.text,
        partial: attached.partial,
      });
    } else if (open.type === "thinking" && item?.type === "thinking") {
      attached.stream.push({
        type: "thinking_end",
        contentIndex: open.index,
        content: item.thinking,
        partial: attached.partial,
      });
    }
  }

  function appendTextDelta(attached: AttachedStream, delta: string): void {
    if (!delta || attached.ended) return;
    if (attached.openBlock?.type !== "text") {
      closeOpenBlock(attached);
      const index = attached.partial.content.length;
      const block: TextContent = { type: "text", text: "" };
      attached.partial.content.push(block);
      attached.openBlock = { type: "text", index };
      attached.stream.push({
        type: "text_start",
        contentIndex: index,
        partial: attached.partial,
      });
    }
    const index = attached.openBlock.index;
    const block = attached.partial.content[index] as TextContent;
    block.text += delta;
    attached.stream.push({
      type: "text_delta",
      contentIndex: index,
      delta,
      partial: attached.partial,
    });
  }

  function appendThinkingDelta(attached: AttachedStream, delta: string): void {
    if (!delta || attached.ended) return;
    if (attached.openBlock?.type !== "thinking") {
      closeOpenBlock(attached);
      const index = attached.partial.content.length;
      const block: ThinkingContent = { type: "thinking", thinking: "" };
      attached.partial.content.push(block);
      attached.openBlock = { type: "thinking", index };
      attached.stream.push({
        type: "thinking_start",
        contentIndex: index,
        partial: attached.partial,
      });
    }
    const index = attached.openBlock.index;
    const block = attached.partial.content[index] as ThinkingContent;
    block.thinking += delta;
    attached.stream.push({
      type: "thinking_delta",
      contentIndex: index,
      delta,
      partial: attached.partial,
    });
  }

  function finishStreamSuccess(
    attached: AttachedStream,
    result: AcpPromptResult | undefined,
    contextUsedTokens?: number,
  ): void {
    if (attached.ended) return;
    attached.ended = true;
    attached.abortCleanup?.();
    attached.abortCleanup = undefined;
    closeOpenBlock(attached);
    attached.partial.usage = mapAcpUsage(result, contextUsedTokens);
    const reason = result?.stopReason === "max_tokens" ? "length" : "stop";
    attached.partial.stopReason = reason;
    attached.stream.push({
      type: "done",
      reason,
      message: attached.partial,
    });
    attached.stream.end();
    clearActivityUi();
  }

  function finishStreamError(
    attached: AttachedStream,
    reason: "aborted" | "error",
    errorMessage: string,
  ): void {
    if (attached.ended) return;
    attached.ended = true;
    attached.abortCleanup?.();
    attached.abortCleanup = undefined;
    closeOpenBlock(attached);
    attached.partial.stopReason = reason;
    attached.partial.errorMessage = errorMessage;
    attached.stream.push({
      type: "error",
      reason,
      error: attached.partial,
    });
    attached.stream.end();
    clearActivityUi();
  }

  function yieldToolBatchToPi(turn: InFlightTurn, batch: PendingPiToolCall[]): boolean {
    const attached = turn.attached;
    if (!attached || attached.ended) return false;
    attached.ended = true;
    attached.abortCleanup?.();
    attached.abortCleanup = undefined;
    turn.attached = undefined;
    mcpBridge.setBatchListener(undefined);

    closeOpenBlock(attached);
    for (const call of batch) {
      turn.awaitingToolCallIds.add(call.toolCallId);
      const index = attached.partial.content.length;
      const toolCall: ToolCall = {
        type: "toolCall",
        id: call.toolCallId,
        name: call.toolName,
        arguments: call.args as ToolCall["arguments"],
      };
      attached.partial.content.push(toolCall);
      attached.stream.push({
        type: "toolcall_start",
        contentIndex: index,
        partial: attached.partial,
      });
      attached.stream.push({
        type: "toolcall_delta",
        contentIndex: index,
        delta: JSON.stringify(call.args),
        partial: attached.partial,
      });
      attached.stream.push({
        type: "toolcall_end",
        contentIndex: index,
        toolCall,
        partial: attached.partial,
      });
    }

    attached.partial.stopReason = "toolUse";
    attached.stream.push({
      type: "done",
      reason: "toolUse",
      message: attached.partial,
    });
    attached.stream.end();
    return true;
  }

  function isBridgedToolUpdate(
    turn: InFlightTurn,
    u: AcpSessionUpdateEvent["update"],
  ): boolean {
    if (u.toolCallId && turn.bridgedToolCallIds.has(u.toolCallId)) {
      return true;
    }
    if (mcpBridge.isBridgeToolCall(u)) {
      if (u.toolCallId) {
        turn.bridgedToolCallIds.add(u.toolCallId);
      }
      return true;
    }
    return false;
  }

  function applySessionUpdate(
    turn: InFlightTurn,
    event: AcpSessionUpdateEvent,
    isEphemeral = false,
    fromReplay = false,
  ): void {
    const u = event.update;
    if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
      if (!isEphemeral) {
        activeConfigOptions = u.configOptions;
      }
      return;
    }

    if (u.sessionUpdate === "usage_update") {
      if (typeof u.used === "number" && Number.isFinite(u.used) && u.used > 0) {
        turn.contextUsedTokens = u.used;
      }
      return;
    }

    if (turn.steeringCancelInFlight) {
      if (turn.pendingMcpAcksBeforeSteerCancel > 0) {
        const isBridge = isBridgedToolUpdate(turn, u);
        if (
          u.sessionUpdate === "tool_call_update" &&
          isBridge &&
          (u.status === "completed" || u.status === "failed")
        ) {
          turn.pendingMcpAcksBeforeSteerCancel--;
          if (turn.pendingMcpAcksBeforeSteerCancel <= 0) {
            triggerSteerCancelNow(turn);
          }
        } else if (
          u.sessionUpdate === "agent_message_chunk" ||
          u.sessionUpdate === "agent_thought_chunk" ||
          (u.sessionUpdate === "tool_call" && !isBridge)
        ) {
          triggerSteerCancelNow(turn);
        }
      }
      return;
    }

    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      if (isEphemeral) return;
      if (isBridgedToolUpdate(turn, u)) return;
      const name = typeof u.name === "string" ? u.name : "";
      if (name === "call_mcp_tool" && !extractMcpServerName(u)) return;
      if (!name && !u.toolCallId) return;

      const { activity, isNew } = fromReplay
        ? {
            activity: (u.toolCallId ? turn.nativeTools.get(u.toolCallId) : undefined) ?? turn.nativeTools.recordUpdate(u, turn.cwd).activity,
            isNew: true,
          }
        : turn.nativeTools.recordUpdate(u, turn.cwd);
      refreshStatusFromTurn(turn);

      if (!turn.nativeToolAvailable || !isNew) return;

      const call: PendingPiToolCall = {
        toolCallId: activity.id,
        toolName: AGY_NATIVE_TOOL,
        args: {
          label: activity.label,
          ...(activity.target ? { target: activity.target } : {}),
          ...(activity.lineRange ? { lineRange: activity.lineRange } : {}),
          ...(activity.name ? { name: activity.name } : {}),
        },
      };

      if (!turn.attached || turn.attached.ended) {
        turn.bufferedUpdates.push(event);
        return;
      }

      turn.queuedNativeCalls.push(call);
      if (!fromReplay) {
        scheduleNativeFlush(turn);
      }
      return;
    }

    if (turn.queuedNativeCalls.length > 0 && turn.attached && !turn.attached.ended) {
      flushQueuedNativeCalls(turn);
    }

    const attached = turn.attached;
    if (!attached || attached.ended) {
      if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") {
        turn.bufferedUpdates.push(event);
      }
      return;
    }

    if (
      u.sessionUpdate === "agent_message_chunk" &&
      !Array.isArray(u.content) &&
      u.content?.type === "text" &&
      u.content.text
    ) {
      appendTextDelta(attached, u.content.text);
    } else if (
      u.sessionUpdate === "agent_thought_chunk" &&
      !Array.isArray(u.content) &&
      u.content?.type === "text" &&
      u.content.text
    ) {
      appendThinkingDelta(attached, u.content.text);
    }
  }

  acp.onSessionUpdate((event) => {
    if (activeTurn && event.sessionId === activeTurn.acpSessionId) {
      applySessionUpdate(activeTurn, event, false);
      return;
    }
    const ephemeralTurn = ephemeralTurns.get(event.sessionId);
    if (ephemeralTurn) {
      applySessionUpdate(ephemeralTurn, event, true);
    }
  });

  acp.onPermissionRequest(async (req: AcpPermissionRequest) => {
    const toolName = req.toolCall?.name || "";
    const options = req.options ?? [];
    const allowOpt = options.find((o) => o.kind === "allow_once" || o.kind === "allow_always");
    const denyOpt = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");

    // Ephemeral tool-less sessions (e.g. Pi compaction summarization) must never
    // execute tools, even when autoApproveNative is enabled.
    if (req.sessionId && ephemeralTurns.has(req.sessionId)) {
      return denyOpt
        ? { outcome: { outcome: "selected", optionId: denyOpt.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    if (
      activeTurn &&
      (!req.sessionId || req.sessionId === activeTurn.acpSessionId) &&
      activeTurn.steeringCancelInFlight
    ) {
      triggerSteerCancelNow(activeTurn);
      return denyOpt
        ? { outcome: { outcome: "selected", optionId: denyOpt.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    // Always allow our own Pi MCP bridge calls inside ACP because Pi runs its own
    // native tool_call permission hooks when executing the tool.
    if (req.toolCall && mcpBridge.isBridgeToolCall(req.toolCall) && allowOpt) {
      return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
    }

    if (config.autoApproveNative && allowOpt) {
      return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
    }

    if (latestCtx?.hasUI && options.length > 0) {
      const title = req.toolCall?.title || toolName || "Antigravity tool permission";
      const labels = options.map((o) => o.name || o.optionId);
      const chosen = await latestCtx.ui.select(`Antigravity permission: ${title}`, labels);
      if (chosen) {
        const idx = labels.indexOf(chosen);
        if (idx >= 0) {
          return { outcome: { outcome: "selected", optionId: options[idx].optionId } };
        }
      }
      return denyOpt
        ? { outcome: { outcome: "selected", optionId: denyOpt.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }

    return denyOpt
      ? { outcome: { outcome: "selected", optionId: denyOpt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  });

  async function ensureAcpSession(cwd: string): Promise<string> {
    await mcpBridge.ensureStarted();
    const mcpServers = mcpBridge.getAcpMcpServerConfigs();

    if (activeAcpSessionId && acp.isRunning()) {
      return activeAcpSessionId;
    }

    let result;
    if (persistedAcpSessionId) {
      try {
        result = await acp.loadSession(persistedAcpSessionId, cwd, mcpServers);
      } catch {
        persistedAcpSessionId = undefined;
      }
    }

    if (!result) {
      result = await acp.newSession(cwd, mcpServers);
    }

    activeAcpSessionId = result.sessionId;
    appliedMode = result.modes?.currentModeId;
    appliedModel = undefined;
    appliedEffort = undefined;
    if (result.configOptions) {
      activeConfigOptions = result.configOptions;
      const discovered = modelsFromAcpConfigOptions(result.configOptions);
      if (discovered.length > 0) {
        models = discovered;
        saveCachedModels(discovered);
      }
      const modelOpt = result.configOptions.find((o) => o.id === "model");
      const effortOpt = result.configOptions.find((o) => o.id === "thought_level");
      const modeOpt = result.configOptions.find((o) => o.id === "mode");
      appliedModel = modelOpt?.currentValue;
      appliedEffort = effortOpt?.currentValue;
      if (modeOpt?.currentValue) appliedMode = modeOpt.currentValue;
    }

    if (persistedAcpSessionId !== activeAcpSessionId) {
      persistedAcpSessionId = activeAcpSessionId;
      try {
        pi.appendEntry<PersistedSessionEntry>(SESSION_ENTRY_TYPE, {
          acpSessionId: activeAcpSessionId,
          cwd,
        });
      } catch {
        // non-fatal outside an active session
      }
    }

    return activeAcpSessionId;
  }

  async function syncSessionOptions(
    sessionId: string,
    modelId: string,
    effort: string | undefined,
  ): Promise<void> {
    if (appliedMode !== activeMode) {
      const res = await acp.setConfigOption(sessionId, "mode", activeMode);
      appliedMode = activeMode;
      if (res?.configOptions) activeConfigOptions = res.configOptions;
    }
    if (appliedModel !== modelId) {
      const res = await acp.setConfigOption(sessionId, "model", modelId);
      appliedModel = modelId;
      if (res?.configOptions) activeConfigOptions = res.configOptions;
    }
    if (effort && appliedEffort !== effort) {
      try {
        const res = await acp.setConfigOption(sessionId, "thought_level", effort);
        appliedEffort = effort;
        if (res?.configOptions) activeConfigOptions = res.configOptions;
      } catch {
        // model may not support thought_level
      }
    }
  }

  function abortActiveTurn(reason: string): void {
    const turn = activeTurn;
    if (!turn) return;
    turn.aborted = true;
    turn.promptRunning = false;
    turn.steeringCancelInFlight = false;
    turn.pendingMcpAcksBeforeSteerCancel = 0;
    clearSteerCancelTimer(turn);
    activeTurn = undefined;
    clearNativeFlushTimer(turn);
    turn.queuedNativeCalls = [];
    turn.nativeTools.settleAll(true);
    mcpBridge.setBatchListener(undefined);
    mcpBridge.abortAll(reason);
    acp.cancel(turn.acpSessionId);
    if (turn.attached && !turn.attached.ended) {
      finishStreamError(turn.attached, "aborted", reason);
    }
    clearActivityUi();
  }

  function attachStreamToTurn(
    turn: InFlightTurn,
    stream: AssistantMessageEventStream,
    partial: AssistantMessage,
    signal?: AbortSignal,
  ): AttachedStream {
    const attached: AttachedStream = {
      stream,
      partial,
      openBlock: undefined,
      abortCleanup: undefined,
      ended: false,
    };

    if (signal) {
      const onAbort = () => {
        abortActiveTurn("Aborted by user.");
      };
      if (signal.aborted) {
        onAbort();
        finishStreamError(attached, "aborted", "Aborted by user.");
        return attached;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      attached.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }

    turn.attached = attached;
    stream.push({ type: "start", partial });

    while (turn.bufferedUpdates.length > 0 && turn.attached === attached && !attached.ended) {
      const next = turn.bufferedUpdates[0];
      if (
        turn.queuedNativeCalls.length > 0 &&
        next.update.sessionUpdate !== "tool_call" &&
        next.update.sessionUpdate !== "tool_call_update"
      ) {
        flushQueuedNativeCalls(turn);
        break;
      }
      turn.bufferedUpdates.shift();
      applySessionUpdate(turn, next, false, true);
    }

    if (turn.queuedNativeCalls.length > 0 && turn.attached === attached && !attached.ended) {
      flushQueuedNativeCalls(turn);
    }

    if (turn.attached === attached && !attached.ended) {
      mcpBridge.setBatchListener((batch) => {
        if (activeTurn !== turn || turn.aborted) return;
        if (turn.steeringCancelInFlight) {
          triggerSteerCancelNow(turn);
          mcpBridge.abortAll("Interrupted by user steer.");
          return;
        }
        clearNativeFlushTimer(turn);
        const nativeCalls = turn.queuedNativeCalls.splice(0);
        const combined = nativeCalls.length > 0 ? [...nativeCalls, ...batch] : batch;
        if (!yieldToolBatchToPi(turn, combined)) {
          if (nativeCalls.length > 0) {
            turn.queuedNativeCalls.unshift(...nativeCalls);
          }
          mcpBridge.requeueCalls(batch);
        }
      });
    }

    if (turn.attached === attached && !attached.ended) {
      if (turn.finishedError) {
        const err = turn.finishedError;
        activeTurn = undefined;
        mcpBridge.setBatchListener(undefined);
        finishStreamError(attached, turn.aborted ? "aborted" : "error", err.message);
      } else if (turn.finishedResult) {
        const res = turn.finishedResult;
        const contextUsedTokens = turn.contextUsedTokens;
        activeTurn = undefined;
        mcpBridge.setBatchListener(undefined);
        finishStreamSuccess(attached, res, contextUsedTokens);
      }
    }

    return attached;
  }

  async function resetSession(): Promise<void> {
    abortActiveTurn("Antigravity ACP session reset.");
    clearActivityUi();
    const oldSessionId = activeAcpSessionId;
    activeAcpSessionId = undefined;
    persistedAcpSessionId = undefined;
    appliedMode = undefined;
    appliedModel = undefined;
    appliedEffort = undefined;
    lastForwardedInstructionsHash = undefined;
    if (oldSessionId) {
      await acp.closeSession(oldSessionId);
    }
  }

  function safeGetAllTools(): PiRegisteredToolInfo[] {
    try {
      return (pi.getAllTools?.() ?? []) as unknown as PiRegisteredToolInfo[];
    } catch {
      return [];
    }
  }

  function syncProxyToolActivation(providerId: string | undefined): void {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    try {
      const active = pi.getActiveTools();
      let next = active;
      const hasProxy = next.includes(AGY_MCP_DISPATCH_TOOL);
      const shouldEnableProxy = providerId === PROVIDER_ID && loadConfig().bridgeMcpServers;
      if (shouldEnableProxy && !hasProxy) {
        next = [...next, AGY_MCP_DISPATCH_TOOL];
      } else if (!shouldEnableProxy && hasProxy) {
        next = next.filter((name) => name !== AGY_MCP_DISPATCH_TOOL);
      }

      const hasNative = next.includes(AGY_NATIVE_TOOL);
      const shouldEnableNative = providerId === PROVIDER_ID;
      if (shouldEnableNative && !hasNative) {
        next = [...next, AGY_NATIVE_TOOL];
      } else if (!shouldEnableNative && hasNative) {
        next = next.filter((name) => name !== AGY_NATIVE_TOOL);
      }

      if (next !== active) {
        pi.setActiveTools(next);
      }
    } catch {
      // ignore if session tool registry is not ready yet
    }
  }

  function getActivePiTools(context: Context) {
    // Resolve active tools from normalized Pi 1.x transcript system messages (or
    // legacy context.tools), returning [] for explicit tool-less requests.
    return getContextTools(context);
  }

  function runToollessOneShot(
    model: Model<Api>,
    context: Context,
    effort: string | undefined,
    stream: AssistantMessageEventStream,
    partial: AssistantMessage,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const attached: AttachedStream = {
      stream,
      partial,
      openBlock: undefined,
      abortCleanup: undefined,
      ended: false,
    };

    void (async () => {
      let sessionId: string | undefined;
      try {
        const cwd = latestCtx?.cwd || currentCwd || process.cwd();
        const created = await acp.newSession(cwd, []);
        sessionId = created.sessionId;

        await acp.setConfigOption(sessionId, "model", model.id);
        if (effort) {
          try {
            await acp.setConfigOption(sessionId, "thought_level", effort);
          } catch {
            // model may not support thought_level
          }
        }

        let promptBlocks = buildToollessPromptBlocks(context);
        if (options?.onPayload) {
          const replacement = await options.onPayload(
            { sessionId, model: model.id, thought_level: effort, mode: activeMode, prompt: promptBlocks },
            model,
          );
          if (
            replacement &&
            typeof replacement === "object" &&
            Array.isArray((replacement as { prompt?: unknown }).prompt)
          ) {
            promptBlocks = (replacement as { prompt: AcpPromptBlock[] }).prompt;
          }
        }

        if (options?.signal?.aborted) {
          finishStreamError(attached, "aborted", "Aborted by user.");
          return;
        }

        const turn: InFlightTurn = {
          acpSessionId: sessionId,
          cwd,
          model,
          attached,
          bufferedUpdates: [],
          awaitingToolCallIds: new Set(),
          bridgedToolCallIds: new Set(),
          queuedSteerPrompts: [],
          promptRunning: false,
          steeringCancelInFlight: false,
          pendingMcpAcksBeforeSteerCancel: 0,
          steerCancelTimer: undefined,
          nativeTools: new NativeToolTracker(),
          nativeToolAvailable: false,
          queuedNativeCalls: [],
          nativeFlushTimer: undefined,
          aborted: false,
        };
        ephemeralTurns.set(sessionId, turn);

        if (options?.signal) {
          const onAbort = () => {
            turn.aborted = true;
            if (sessionId) acp.cancel(sessionId);
            finishStreamError(attached, "aborted", "Aborted by user.");
          };
          options.signal.addEventListener("abort", onAbort, { once: true });
          attached.abortCleanup = () => options.signal?.removeEventListener("abort", onAbort);
        }

        const result = await acp.prompt(sessionId, promptBlocks);
        if (turn.aborted) return;
        finishStreamSuccess(attached, result, turn.contextUsedTokens);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finishStreamError(
          attached,
          options?.signal?.aborted ? "aborted" : "error",
          message,
        );
      } finally {
        if (sessionId) {
          ephemeralTurns.delete(sessionId);
          void acp.closeSession(sessionId).catch(() => {});
        }
      }
    })();

    return stream;
  }

  function startPromptChain(turn: InFlightTurn, initialBlocks: AcpPromptBlock[]): void {
    if (turn.aborted || activeTurn !== turn) return;
    turn.promptRunning = true;
    turn.finishedResult = undefined;
    turn.finishedError = undefined;

    const run = async () => {
      let nextBlocks: AcpPromptBlock[] | undefined = initialBlocks;
      while (nextBlocks) {
        let result: AcpPromptResult | undefined;
        try {
          result = await acp.prompt(turn.acpSessionId, nextBlocks);
        } catch (err) {
          if (!turn.steeringCancelInFlight || turn.aborted) {
            throw err;
          }
        }
        if (turn.aborted) return;
        clearSteerCancelTimer(turn);
        turn.pendingMcpAcksBeforeSteerCancel = 0;
        turn.steeringCancelInFlight = false;
        if (result) {
          turn.accumulatedResult = mergePromptResults(turn.accumulatedResult, result);
        }
        nextBlocks = turn.queuedSteerPrompts.shift();
        if (nextBlocks && turn.attached && !turn.attached.ended) {
          closeOpenBlock(turn.attached);
        }
      }
      turn.promptRunning = false;
      turn.nativeTools.settleAll();
      turn.finishedResult = turn.accumulatedResult;
      if (turn.queuedNativeCalls.length > 0 && turn.attached && !turn.attached.ended) {
        flushQueuedNativeCalls(turn);
        return;
      }
      if (turn.attached && !turn.attached.ended) {
        const contextUsedTokens = turn.contextUsedTokens;
        activeTurn = undefined;
        mcpBridge.setBatchListener(undefined);
        finishStreamSuccess(turn.attached, turn.finishedResult, contextUsedTokens);
      }
    };

    run().catch((error: unknown) => {
      turn.promptRunning = false;
      clearSteerCancelTimer(turn);
      turn.pendingMcpAcksBeforeSteerCancel = 0;
      turn.steeringCancelInFlight = false;
      if (turn.aborted) return;
      const err = error instanceof Error ? error : new Error(String(error));
      turn.nativeTools.settleAll(true);
      turn.finishedError = err;
      mcpBridge.abortAll(err.message);
      if (turn.attached && !turn.attached.ended) {
        activeTurn = undefined;
        mcpBridge.setBatchListener(undefined);
        finishStreamError(turn.attached, "error", err.message);
      }
    });
  }

  function streamSimple(
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();

    const supportedEfforts = activeConfigOptions
      ?.find((o) => o.id === "thought_level")
      ?.options?.map((o) => o.value);
    const effort = mapThinkingLevelToAcp(options?.reasoning, model.id, supportedEfforts);
    const partial = createPartialMessage(model, effort);

    // Case 1: Pi is returning tool results for an in-flight ACP turn's MCP tool call(s),
    // possibly followed by mid-turn steer notifications (e.g. a completed subagent).
    const continuation = getTurnContinuation(context.messages);
    if (
      activeTurn &&
      continuation.toolResults.length > 0 &&
      continuation.toolResults.some((r) => activeTurn!.awaitingToolCallIds.has(r.toolCallId))
    ) {
      const turn = activeTurn;
      for (const r of continuation.toolResults) {
        turn.awaitingToolCallIds.delete(r.toolCallId);
      }
      const resolvedMcpCount = mcpBridge.resolveToolResults(continuation.toolResults);
      if (continuation.steerMessages.length > 0) {
        const steerBlocks = userMessagesToAcpPrompt(continuation.steerMessages);
        if (turn.promptRunning) {
          turn.queuedSteerPrompts.push(steerBlocks);
          interruptForSteer(turn, resolvedMcpCount);
          attachStreamToTurn(turn, stream, partial, options?.signal);
        } else {
          clearNativeFlushTimer(turn);
          turn.bufferedUpdates = [];
          turn.queuedNativeCalls = [];
          turn.nativeTools.settleAll(true);
          turn.finishedResult = undefined;
          turn.finishedError = undefined;
          attachStreamToTurn(turn, stream, partial, options?.signal);
          startPromptChain(turn, steerBlocks);
        }
        return stream;
      }
      attachStreamToTurn(turn, stream, partial, options?.signal);
      return stream;
    }

    // Case 2: Tool-less one-shot utility calls (e.g. Pi compaction or branch
    // summarization). Run in an isolated ephemeral ACP session with no MCP tools
    // so summarization never emits tool calls or collides with the main session.
    if (isToollessOneShotContext(context)) {
      return runToollessOneShot(model, context, effort, stream, partial, options);
    }

    // Case 3: Brand-new user turn. Strict thin client: send ONLY the new trailing user
    // message(s) (including any queued subagent/notification messages) since the last turn.
    if (activeTurn) {
      abortActiveTurn("Superseded by a new user prompt.");
    }

    const trailingUsers = getTrailingUserMessages(context.messages);
    if (trailingUsers.length === 0) {
      finishStreamError(
        { stream, partial, openBlock: undefined, abortCleanup: undefined, ended: false },
        "error",
        "No user message found in prompt context.",
      );
      return stream;
    }

    void (async () => {
      try {
        config = loadConfig();
        const activePiTools = getActivePiTools(context);
        const activeToolNames = new Set(activePiTools.map((t) => t.name));
        const allPiTools = safeGetAllTools();
        const proxyAvailable = activeToolNames.has(AGY_MCP_DISPATCH_TOOL);
        const collectedMcp = collectPiMcpServers(
          allPiTools,
          activeToolNames,
          config,
          proxyAvailable,
        );
        if (process.env.PI_ANTIGRAVITY_ACP_DEBUG === "1") {
          const mcpToolNames = allPiTools.filter((t) => t.name.startsWith("mcp__")).map((t) => t.name);
          process.stderr.write(
            `[agy-acp:tools] active=${activePiTools.length} all=${allPiTools.length} mcp=${mcpToolNames.length} proxyAvailable=${proxyAvailable} bridgedServers=${collectedMcp.servers.size}\n`,
          );
        }
        const nonMcpTools = activePiTools.filter(
          (t) => !collectedMcp.bridgedPiToolNames.has(t.name),
        );
        lastToolFilter = filterBridgedTools(nonMcpTools, config);
        mcpBridge.setTools(lastToolFilter.bridged);
        mcpBridge.setExtraServers(collectedMcp.servers);

        const cwd = latestCtx?.cwd || currentCwd || process.cwd();
        const sessionId = await ensureAcpSession(cwd);
        await syncSessionOptions(sessionId, model.id, effort);

        let promptBlocks = userMessagesToAcpPrompt(trailingUsers);
        if (config.forwardSystemInstructions) {
          const bridgedNames = new Set(lastToolFilter.bridged.map((t) => t.name));
          const toolGuidelines: string[] = [];
          for (const info of allPiTools) {
            if (!bridgedNames.has(info.name) || !Array.isArray(info.promptGuidelines)) continue;
            for (const g of info.promptGuidelines) {
              if (typeof g === "string" && g.trim()) toolGuidelines.push(g);
            }
          }
          const ctxPromptOpts =
            latestSystemPromptOptions ??
            (
              latestCtx as
                | {
                    getSystemPromptOptions?: () => Pick<
                      PiSystemPromptDeltaInput,
                      "customPrompt" | "forceSystemPrompt" | "appendSystemPrompt" | "sections"
                    >;
                  }
                | undefined
            )?.getSystemPromptOptions?.();
          const instructions = buildPiSessionInstructions({
            ...ctxPromptOpts,
            toolGuidelines,
            omitMcpServersSection: collectedMcp.servers.size > 0,
            maxBytes: config.maxSystemInstructionsBytes,
          });
          if (instructions) {
            const hash = createHash("sha256").update(instructions).digest("hex");
            if (hash !== lastForwardedInstructionsHash) {
              lastForwardedInstructionsHash = hash;
              promptBlocks = [
                { type: "text", text: instructions },
                { type: "text", text: "\n\n" },
                ...promptBlocks,
              ];
            }
          }
        }
        if (options?.onPayload) {
          const replacement = await options.onPayload(
            { sessionId, model: model.id, thought_level: effort, mode: activeMode, prompt: promptBlocks },
            model,
          );
          if (
            replacement &&
            typeof replacement === "object" &&
            Array.isArray((replacement as { prompt?: unknown }).prompt)
          ) {
            promptBlocks = (replacement as { prompt: AcpPromptBlock[] }).prompt;
          }
        }

        if (options?.signal?.aborted) {
          finishStreamError(
            { stream, partial, openBlock: undefined, abortCleanup: undefined, ended: false },
            "aborted",
            "Aborted by user.",
          );
          return;
        }

        const nativeToolAvailable = activeToolNames.has(AGY_NATIVE_TOOL);
        const turn: InFlightTurn = {
          acpSessionId: sessionId,
          cwd,
          model,
          attached: undefined,
          bufferedUpdates: [],
          awaitingToolCallIds: new Set(),
          bridgedToolCallIds: new Set(),
          queuedSteerPrompts: [],
          promptRunning: false,
          steeringCancelInFlight: false,
          pendingMcpAcksBeforeSteerCancel: 0,
          steerCancelTimer: undefined,
          nativeTools: new NativeToolTracker(),
          nativeToolAvailable,
          queuedNativeCalls: [],
          nativeFlushTimer: undefined,
          aborted: false,
        };
        activeTurn = turn;
        attachStreamToTurn(turn, stream, partial, options?.signal);
        startPromptChain(turn, promptBlocks);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finishStreamError(
          { stream, partial, openBlock: undefined, abortCleanup: undefined, ended: false },
          options?.signal?.aborted ? "aborted" : "error",
          message,
        );
      }
    })();

    return stream;
  }

  pi.registerProvider(PROVIDER_ID, {
    name: "Antigravity (ACP)",
    baseUrl: "acp://agy",
    apiKey: "agy-local-session",
    api: API_ID,
    models,
    streamSimple,
    async refreshModels({ allowNetwork, signal }) {
      if (!allowNetwork) return models;
      models = await discoverModelsFromCli(resolvedBinary, signal);
      return models;
    },
  });

  function loadPersistedSessionFromContext(ctx: ExtensionContext): void {
    latestCtx = ctx;
    currentCwd = ctx.cwd;
    persistedAcpSessionId = undefined;
    try {
      const entries = ctx.sessionManager.getEntries();
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.type === "custom" && entry.customType === SESSION_ENTRY_TYPE && entry.data) {
          const data = entry.data as Partial<PersistedSessionEntry>;
          if (typeof data.acpSessionId === "string" && data.cwd === ctx.cwd) {
            persistedAcpSessionId = data.acpSessionId;
            break;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  if (typeof pi.registerTool === "function") {
    const AgyMcpDispatchParams = Type.Object({
      tool: Type.String({ description: "Full Pi MCP tool name to execute" }),
      arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    });
    const dispatchToolDef = {
      name: AGY_MCP_DISPATCH_TOOL,
      label: "Antigravity Pi MCP Dispatch",
      description: "Internal dispatcher used by antigravity-acp to invoke Pi MCP server tools.",
      parameters: AgyMcpDispatchParams,
      defaultActive: false,
      async execute(
        _toolCallId: string,
        params: { tool: string; arguments?: Record<string, unknown> },
        signal: AbortSignal | undefined,
        _onUpdate: unknown,
        ctx: unknown,
      ) {
        if (!mcpBridge.isAllowedProxyTool(params.tool)) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Tool "${params.tool}" is not an allowed bridged Pi MCP tool.`,
              },
            ],
            details: {},
            isError: true,
          };
        }
        const executeTool = (
          ctx as {
            executeTool?: (
              name: string,
              args: unknown,
              options?: { signal?: AbortSignal },
            ) => Promise<{
              result: { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details?: unknown };
              isError: boolean;
            }>;
          }
        )?.executeTool;
        if (typeof executeTool !== "function") {
          return {
            content: [
              {
                type: "text" as const,
                text: "Pi runtime does not support nested tool execution for bridged MCP tools.",
              },
            ],
            details: {},
            isError: true,
          };
        }
        const outcome = await executeTool(params.tool, params.arguments ?? {}, { signal });
        return {
          content: outcome.result.content,
          details: outcome.result.details ?? {},
          ...(outcome.isError ? { isError: true } : {}),
        };
      },
    };
    pi.registerTool(dispatchToolDef as never);

    const AgyNativeToolParams = Type.Object({
      label: Type.String({ description: "Display tool label" }),
      target: Type.Optional(Type.String({ description: "File path, command, or search target" })),
      lineRange: Type.Optional(Type.String({ description: "Optional line range suffix, e.g. :1-50" })),
      name: Type.Optional(Type.String({ description: "Original ACP tool name" })),
    });
    const nativeToolDef = {
      name: AGY_NATIVE_TOOL,
      label: "Antigravity Native Tool",
      description: "Internal display mirror for Antigravity native tool calls.",
      parameters: AgyNativeToolParams,
      defaultActive: false,
      executionMode: "parallel" as const,
      renderCall(args: AgyNativeToolArgs, theme: unknown) {
        return renderNativeToolCall(args, theme as never);
      },
      renderResult(
        result: { details?: AgyNativeToolDetails },
        options: { expanded: boolean; isPartial: boolean },
        theme: unknown,
      ) {
        return renderNativeToolResult(result.details?.activity, options, theme as never);
      },
      async execute(
        toolCallId: string,
        params: AgyNativeToolArgs,
        signal: AbortSignal | undefined,
        onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: AgyNativeToolDetails }) => void) | undefined,
      ) {
        const turn = activeTurn;
        const activity = await turn?.nativeTools.waitForCompletion(toolCallId, signal, (partial) => {
          onUpdate?.({
            content: [{ type: "text", text: activityToToolText(partial) }],
            details: { activity: partial },
          });
        });
        if (signal?.aborted) {
          abortActiveTurn("Aborted by user.");
        }
        const finalActivity = activity ?? {
          id: toolCallId,
          name: params.name || params.label,
          kind: params.label,
          label: params.label,
          target: params.target,
          status: "completed" as const,
          startedAt: Date.now(),
          endedAt: Date.now(),
        };
        return {
          content: [{ type: "text" as const, text: activityToToolText(finalActivity) }],
          details: { activity: finalActivity },
          ...(isActivityError(finalActivity) ? { isError: true } : {}),
        };
      },
    };
    pi.registerTool(nativeToolDef as never);
  }

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    const opts = (
      event as {
        systemPromptOptions?: Pick<
          PiSystemPromptDeltaInput,
          "customPrompt" | "forceSystemPrompt" | "appendSystemPrompt" | "sections"
        >;
      }
    )?.systemPromptOptions;
    if (opts && typeof opts === "object") {
      latestSystemPromptOptions = {
        customPrompt: opts.customPrompt,
        forceSystemPrompt: opts.forceSystemPrompt,
        appendSystemPrompt: opts.appendSystemPrompt,
        sections: opts.sections ? { ...opts.sections } : undefined,
      };
    }
  });

  pi.on("session_start", (_event, ctx) => {
    loadPersistedSessionFromContext(ctx);
    syncProxyToolActivation(ctx.model?.provider);
  });

  pi.on("model_select", (event, ctx) => {
    latestCtx = ctx;
    syncProxyToolActivation(event.model?.provider);
  });

  pi.on("session_before_switch", async () => {
    await resetSession();
  });

  pi.on("session_shutdown", async () => {
    await resetSession();
    await mcpBridge.close();
    acp.dispose();
  });

  pi.registerCommand("agy", {
    description: "Inspect or control the Antigravity ACP provider (status|mode|tools|reset)",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] || "status";

      if (sub === "mode") {
        const next = parts[1] as AgyMode | undefined;
        if (!next || !["default", "accept-edits", "auto", "plan"].includes(next)) {
          ctx.ui.notify("Usage: /agy mode <default|accept-edits|auto|plan>", "warning");
          return;
        }
        activeMode = next;
        if (activeAcpSessionId && acp.isRunning()) {
          try {
            await acp.setConfigOption(activeAcpSessionId, "mode", activeMode);
            appliedMode = activeMode;
          } catch (err) {
            ctx.ui.notify(
              `Saved mode=${activeMode}, live update failed: ${err instanceof Error ? err.message : String(err)}`,
              "warning",
            );
            return;
          }
        }
        ctx.ui.notify(`Antigravity ACP mode set to "${activeMode}".`, "info");
        return;
      }

      if (sub === "reset") {
        await resetSession();
        ctx.ui.notify("Antigravity ACP session reset. Next turn starts a new session.", "info");
        return;
      }

      if (sub === "tools") {
        const cfg = loadConfig();
        const allActive = pi.getActiveTools();
        const activeSet = new Set(allActive);
        const allTools = safeGetAllTools();
        const collectedMcp = collectPiMcpServers(
          allTools,
          activeSet,
          cfg,
          activeSet.has(AGY_MCP_DISPATCH_TOOL),
        );
        const activeToolInfos = pi
          .getAllTools()
          .filter((t) => activeSet.has(t.name) && !collectedMcp.bridgedPiToolNames.has(t.name));
        const preview = filterBridgedTools(
          activeToolInfos.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
          cfg,
        );
        const mcpServerSummary = [...collectedMcp.servers.entries()]
          .map(([name, list]) => `${name} (${list.length})`)
          .join(", ");
        const lines = [
          `Bridged Pi tools (${preview.bridged.length}, ${preview.totalBytes}B): ${preview.bridged.map((t) => t.name).join(", ") || "(none)"}`,
          `Bridged Pi MCP servers (${collectedMcp.servers.size}): ${mcpServerSummary || "(none)"}`,
          `Skipped (${preview.skipped.length}): ${preview.skipped.map((s) => `${s.name} [${s.reason}]`).join(", ") || "(none)"}`,
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      const summary = [
        `binary: ${resolvedBinary}`,
        `running: ${acp.isRunning() ? "yes" : "no"}`,
        `acpSessionId: ${activeAcpSessionId || persistedAcpSessionId || "(none)"}`,
        `mode: ${activeMode}`,
        `bridgedTools: ${lastToolFilter.bridged.length} (${lastToolFilter.totalBytes}B)`,
        `bridgedMcpServers: ${mcpBridge.getExtraServerNames().length}`,
      ].join(" | ");
      ctx.ui.notify(summary, "info");
    },
  });
}

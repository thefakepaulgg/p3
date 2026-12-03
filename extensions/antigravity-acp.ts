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
import {
  AcpClient,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpSessionUpdateEvent,
} from "./antigravity-acp/acp-client.ts";
import {
  filterBridgedTools,
  loadConfig,
  type AgyMode,
  type AntigravityAcpConfig,
  type BridgedToolFilterResult,
} from "./antigravity-acp/config.ts";
import {
  MCP_TOOL_PREFIX,
  PiMcpToolBridge,
  type PendingPiToolCall,
} from "./antigravity-acp/mcp-bridge.ts";
import {
  buildToollessPromptBlocks,
  getTrailingUserMessages,
  getTurnContinuation,
  isToollessOneShotContext,
  userMessagesToAcpPrompt,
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
  model: Model<Api>;
  attached: AttachedStream | undefined;
  bufferedUpdates: AcpSessionUpdateEvent[];
  awaitingToolCallIds: Set<string>;
  queuedSteerPrompts: AcpPromptBlock[][];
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
    setStatus(undefined);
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
    setStatus(undefined);
  }

  function yieldToolBatchToPi(turn: InFlightTurn, batch: PendingPiToolCall[]): void {
    const attached = turn.attached;
    if (!attached || attached.ended) return;
    attached.ended = true;
    attached.abortCleanup?.();
    attached.abortCleanup = undefined;
    turn.attached = undefined;

    closeOpenBlock(attached);
    for (const call of batch) {
      turn.awaitingToolCallIds.add(call.toolCallId);
      const index = attached.partial.content.length;
      const toolCall: ToolCall = {
        type: "toolCall",
        id: call.toolCallId,
        name: call.toolName,
        arguments: call.args,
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
  }

  function applySessionUpdate(
    turn: InFlightTurn,
    event: AcpSessionUpdateEvent,
    isEphemeral = false,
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

    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      if (isEphemeral) return;
      const name = typeof u.name === "string" ? u.name : "";
      if (name && !name.startsWith(MCP_TOOL_PREFIX)) {
        const label = typeof u.title === "string" && u.title ? u.title : name;
        const status = typeof u.status === "string" ? u.status : "";
        if (status === "completed" || status === "failed") {
          setStatus(undefined);
        } else {
          setStatus(`agy: ${label}`);
        }
      }
      return;
    }

    const attached = turn.attached;
    if (!attached || attached.ended) {
      if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") {
        turn.bufferedUpdates.push(event);
      }
      return;
    }

    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && u.content.text) {
      appendTextDelta(attached, u.content.text);
    } else if (
      u.sessionUpdate === "agent_thought_chunk" &&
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

    // Always allow our own Pi MCP bridge calls inside ACP because Pi runs its own
    // native tool_call permission hooks when executing the tool.
    if (toolName.startsWith(MCP_TOOL_PREFIX) && allowOpt) {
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
    const mcpServers = [mcpBridge.getAcpMcpServerConfig()];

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
    activeTurn = undefined;
    mcpBridge.setBatchListener(undefined);
    mcpBridge.abortAll(reason);
    acp.cancel(turn.acpSessionId);
    if (turn.attached && !turn.attached.ended) {
      finishStreamError(turn.attached, "aborted", reason);
    }
    setStatus(undefined);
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
        return attached;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      attached.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }

    turn.attached = attached;
    stream.push({ type: "start", partial });

    if (turn.bufferedUpdates.length > 0) {
      const pendingUpdates = turn.bufferedUpdates.splice(0);
      for (const evt of pendingUpdates) {
        applySessionUpdate(turn, evt);
      }
    }

    mcpBridge.setBatchListener((batch) => {
      if (activeTurn !== turn || turn.aborted) return;
      yieldToolBatchToPi(turn, batch);
    });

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

    return attached;
  }

  async function resetSession(): Promise<void> {
    abortActiveTurn("Antigravity ACP session reset.");
    const oldSessionId = activeAcpSessionId;
    activeAcpSessionId = undefined;
    persistedAcpSessionId = undefined;
    appliedMode = undefined;
    appliedModel = undefined;
    appliedEffort = undefined;
    if (oldSessionId) {
      await acp.closeSession(oldSessionId);
    }
  }

  function getActivePiTools(contextTools?: Context["tools"]) {
    // Respect explicit tool-less requests (undefined or empty array) instead of
    // falling back to all active Pi tools, which would expose MCP tools during
    // Pi compaction/summarization calls.
    return contextTools ?? [];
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
          model,
          attached,
          bufferedUpdates: [],
          awaitingToolCallIds: new Set(),
          queuedSteerPrompts: [],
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
      if (continuation.steerMessages.length > 0) {
        turn.queuedSteerPrompts.push(userMessagesToAcpPrompt(continuation.steerMessages));
      }
      attachStreamToTurn(turn, stream, partial, options?.signal);
      mcpBridge.resolveToolResults(continuation.toolResults);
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
        lastToolFilter = filterBridgedTools(getActivePiTools(context.tools), config);
        mcpBridge.setTools(lastToolFilter.bridged);

        const cwd = latestCtx?.cwd || currentCwd || process.cwd();
        const sessionId = await ensureAcpSession(cwd);
        await syncSessionOptions(sessionId, model.id, effort);

        let promptBlocks = userMessagesToAcpPrompt(trailingUsers);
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

        const turn: InFlightTurn = {
          acpSessionId: sessionId,
          model,
          attached: undefined,
          bufferedUpdates: [],
          awaitingToolCallIds: new Set(),
          queuedSteerPrompts: [],
          aborted: false,
        };
        activeTurn = turn;
        attachStreamToTurn(turn, stream, partial, options?.signal);

        const runPromptChain = async (initialBlocks: AcpPromptBlock[]) => {
          let nextBlocks: AcpPromptBlock[] | undefined = initialBlocks;
          while (nextBlocks) {
            const result = await acp.prompt(sessionId, nextBlocks);
            if (turn.aborted) return;
            turn.accumulatedResult = mergePromptResults(turn.accumulatedResult, result);
            nextBlocks = turn.queuedSteerPrompts.shift();
            if (nextBlocks && turn.attached && !turn.attached.ended) {
              closeOpenBlock(turn.attached);
            }
          }
          turn.finishedResult = turn.accumulatedResult;
          if (turn.attached && !turn.attached.ended) {
            const contextUsedTokens = turn.contextUsedTokens;
            activeTurn = undefined;
            mcpBridge.setBatchListener(undefined);
            finishStreamSuccess(turn.attached, turn.finishedResult, contextUsedTokens);
          }
        };

        runPromptChain(promptBlocks).catch((error: unknown) => {
          if (turn.aborted) return;
          const err = error instanceof Error ? error : new Error(String(error));
          turn.finishedError = err;
          mcpBridge.abortAll(err.message);
          if (turn.attached && !turn.attached.ended) {
            activeTurn = undefined;
            mcpBridge.setBatchListener(undefined);
            finishStreamError(turn.attached, "error", err.message);
          }
        });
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

  pi.on("session_start", (_event, ctx) => {
    loadPersistedSessionFromContext(ctx);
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
        const allActive = pi.getActiveTools();
        const activeSet = new Set(allActive);
        const activeToolInfos = pi.getAllTools().filter((t) => activeSet.has(t.name));
        const preview = filterBridgedTools(
          activeToolInfos.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
          loadConfig(),
        );
        const lines = [
          `Bridged Pi tools (${preview.bridged.length}, ${preview.totalBytes}B): ${preview.bridged.map((t) => t.name).join(", ") || "(none)"}`,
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
      ].join(" | ");
      ctx.ui.notify(summary, "info");
    },
  });
}

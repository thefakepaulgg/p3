import type { Usage } from "@earendil-works/pi-ai";
import type { AcpPromptResult } from "./acp-client.ts";

export function mergePromptResults(
  prev: AcpPromptResult | undefined,
  next: AcpPromptResult,
): AcpPromptResult {
  if (!prev?.usage) return next;
  if (!next.usage) return { ...next, usage: prev.usage };
  const a = prev.usage;
  const b = next.usage;
  return {
    stopReason: next.stopReason ?? prev.stopReason,
    usage: {
      inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
      outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
      cachedReadTokens: (a.cachedReadTokens ?? 0) + (b.cachedReadTokens ?? 0),
      cachedWriteTokens: (a.cachedWriteTokens ?? 0) + (b.cachedWriteTokens ?? 0),
      ...(a.thoughtTokens !== undefined || b.thoughtTokens !== undefined
        ? { thoughtTokens: (a.thoughtTokens ?? 0) + (b.thoughtTokens ?? 0) }
        : {}),
      totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
    },
  };
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function mapAcpUsage(
  result: AcpPromptResult | undefined,
  contextUsedTokens?: number,
): Usage {
  const u = result?.usage;
  const hasContextUsed =
    typeof contextUsedTokens === "number" &&
    Number.isFinite(contextUsedTokens) &&
    contextUsedTokens > 0;
  if (!u) {
    return hasContextUsed
      ? { ...emptyUsage(), totalTokens: contextUsedTokens }
      : emptyUsage();
  }
  let input = u.inputTokens ?? 0;
  const output = u.outputTokens ?? 0;
  let cacheRead = u.cachedReadTokens ?? 0;
  let cacheWrite = u.cachedWriteTokens ?? 0;
  // ACP session/prompt usage sums tokens across all internal tool-call steps in a turn,
  // whereas Pi treats Usage as a single-request snapshot: totalTokens for context window
  // occupancy and input + cacheRead for silent-overflow detection (isContextOverflow).
  // Prefer the latest usage_update.used value when available, and scale cumulative prompt
  // buckets down proportionally so multi-step turns do not exceed contextUsedTokens and
  // trigger false overflow compaction.
  const totalTokens = hasContextUsed
    ? contextUsedTokens
    : (u.totalTokens ?? input + output + cacheRead + cacheWrite);
  const rawPrompt = input + cacheRead + cacheWrite;
  if (hasContextUsed && rawPrompt > contextUsedTokens) {
    const rawInput = input;
    const rawCacheRead = cacheRead;
    const rawCacheWrite = cacheWrite;
    const scale = contextUsedTokens / rawPrompt;
    input = Math.floor(rawInput * scale);
    cacheRead = Math.floor(rawCacheRead * scale);
    cacheWrite = Math.floor(rawCacheWrite * scale);
    const remainder = Math.floor(contextUsedTokens) - (input + cacheRead + cacheWrite);
    if (remainder > 0) {
      if (rawCacheRead >= rawInput && rawCacheRead >= rawCacheWrite) {
        cacheRead += remainder;
      } else if (rawInput >= rawCacheWrite) {
        input += remainder;
      } else {
        cacheWrite += remainder;
      }
    }
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(typeof u.thoughtTokens === "number" ? { reasoning: u.thoughtTokens } : {}),
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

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
  const input = u.inputTokens ?? 0;
  const output = u.outputTokens ?? 0;
  const cacheRead = u.cachedReadTokens ?? 0;
  const cacheWrite = u.cachedWriteTokens ?? 0;
  // ACP session/prompt usage sums tokens across all internal tool-call steps in a turn,
  // whereas Pi uses usage.totalTokens as current single-request context window occupancy.
  // Prefer the latest usage_update.used value when available so multi-step turns do not
  // inflate context percentage above 100% or trigger false compaction.
  const totalTokens = hasContextUsed
    ? contextUsedTokens
    : (u.totalTokens ?? input + output + cacheRead + cacheWrite);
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

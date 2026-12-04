import { describe, expect, test } from "bun:test";
import { mapAcpUsage } from "./usage.ts";

describe("antigravity-acp usage mapping", () => {
  test("scales cumulative multi-step prompt buckets to latest usage_update context occupancy", () => {
    const usage = mapAcpUsage(
      {
        stopReason: "end_turn",
        usage: {
          inputTokens: 60_492,
          outputTokens: 9_282,
          cachedReadTokens: 1_462_669,
          cachedWriteTokens: 0,
          thoughtTokens: 6_026,
          totalTokens: 1_532_443,
        },
      },
      118_400,
    );

    expect(usage.totalTokens).toBe(118_400);
    expect(usage.input + usage.cacheRead + usage.cacheWrite).toBe(118_400);
    expect(usage.input).toBe(4_702);
    expect(usage.cacheRead).toBe(113_698);
    expect(usage.cacheWrite).toBe(0);
    expect(usage.output).toBe(9_282);
    expect((usage as { reasoning?: number }).reasoning).toBe(6_026);
  });

  test("keeps multi-step input + cacheRead below contextWindow when true occupancy is below it", () => {
    const contextWindow = 1_048_576;
    const usage = mapAcpUsage(
      {
        stopReason: "end_turn",
        usage: {
          inputTokens: 67_030,
          outputTokens: 8_500,
          cachedReadTokens: 2_492_462,
          cachedWriteTokens: 0,
          totalTokens: 2_567_992,
        },
      },
      177_191,
    );

    expect(usage.totalTokens).toBe(177_191);
    expect(usage.input + usage.cacheRead).toBe(177_191);
    expect(usage.input + usage.cacheRead).toBeLessThanOrEqual(contextWindow);
    expect(usage.cacheRead / (usage.input + usage.cacheRead)).toBeCloseTo(
      2_492_462 / (67_030 + 2_492_462),
      4,
    );
  });

  test("preserves overflow signal when true occupancy exceeds contextWindow", () => {
    const contextWindow = 1_048_576;
    const usage = mapAcpUsage(
      {
        stopReason: "end_turn",
        usage: {
          inputTokens: 500_000,
          outputTokens: 1_000,
          cachedReadTokens: 1_500_000,
          cachedWriteTokens: 0,
          totalTokens: 2_001_000,
        },
      },
      contextWindow + 1,
    );

    expect(usage.totalTokens).toBe(contextWindow + 1);
    expect(usage.input + usage.cacheRead).toBe(contextWindow + 1);
    expect(usage.input + usage.cacheRead).toBeGreaterThan(contextWindow);
  });

  test("leaves single-step prompt buckets unscaled when within usage_update occupancy", () => {
    const usage = mapAcpUsage(
      {
        stopReason: "end_turn",
        usage: {
          inputTokens: 12_000,
          outputTokens: 2_500,
          cachedReadTokens: 48_000,
          cachedWriteTokens: 1_000,
          totalTokens: 63_500,
        },
      },
      63_500,
    );

    expect(usage.totalTokens).toBe(63_500);
    expect(usage.input).toBe(12_000);
    expect(usage.cacheRead).toBe(48_000);
    expect(usage.cacheWrite).toBe(1_000);
    expect(usage.output).toBe(2_500);
  });

  test("falls back to prompt result totalTokens when usage_update is absent or zero", () => {
    const result = {
      stopReason: "end_turn",
      usage: {
        inputTokens: 11_728,
        outputTokens: 132,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        totalTokens: 11_860,
      },
    };

    expect(mapAcpUsage(result).totalTokens).toBe(11_860);
    expect(mapAcpUsage(result, 0).totalTokens).toBe(11_860);
  });

  test("reports context occupancy even when prompt result omits usage", () => {
    const usage = mapAcpUsage({ stopReason: "end_turn" }, 42_000);
    expect(usage.totalTokens).toBe(42_000);
    expect(usage.input).toBe(0);
  });
});

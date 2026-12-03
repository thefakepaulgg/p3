import { describe, expect, test } from "bun:test";
import { mapAcpUsage } from "./usage.ts";

describe("antigravity-acp usage mapping", () => {
  test("uses latest usage_update context occupancy for totalTokens instead of multi-step cumulative total", () => {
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
    expect(usage.input).toBe(60_492);
    expect(usage.output).toBe(9_282);
    expect(usage.cacheRead).toBe(1_462_669);
    expect(usage.cacheWrite).toBe(0);
    expect((usage as { reasoning?: number }).reasoning).toBe(6_026);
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

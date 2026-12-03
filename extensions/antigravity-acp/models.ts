import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

export const PROVIDER_ID = "agy";
export const API_ID = "antigravity-acp";

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const GEMINI_XHIGH_THINKING: ThinkingLevelMap = {
  off: null,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

const STANDARD_HIGH_THINKING: ThinkingLevelMap = {
  off: null,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
};

export function inferModelSpec(
  id: string,
  displayName?: string,
  effortLevels?: readonly string[],
): ProviderModelConfig {
  const isOrchestrator = id.includes("orchestrator");
  const isClaude = id.startsWith("claude-");
  const hasXHigh = effortLevels
    ? effortLevels.includes("xhigh")
    : !isOrchestrator && !isClaude && (id.includes("neon") || id.includes("hydrogen"));
  const reasoning = effortLevels ? effortLevels.length > 0 : !isOrchestrator;

  let thinkingLevelMap: ThinkingLevelMap | undefined;
  if (reasoning) {
    if (effortLevels && effortLevels.length > 0) {
      const levels = new Set(effortLevels);
      thinkingLevelMap = {
        off: null,
        minimal: levels.has("low") ? "low" : effortLevels[0],
        low: levels.has("low") ? "low" : effortLevels[0],
        medium: levels.has("medium") ? "medium" : levels.has("high") ? "high" : effortLevels[0],
        high: levels.has("high") ? "high" : effortLevels[effortLevels.length - 1],
        xhigh: levels.has("xhigh") ? "xhigh" : levels.has("high") ? "high" : effortLevels[effortLevels.length - 1],
        max: levels.has("max") ? "max" : levels.has("xhigh") ? "xhigh" : levels.has("high") ? "high" : effortLevels[effortLevels.length - 1],
      };
    } else {
      thinkingLevelMap = hasXHigh ? GEMINI_XHIGH_THINKING : STANDARD_HIGH_THINKING;
    }
  }

  return {
    id,
    name: displayName || id,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: isClaude ? 200_000 : 1_048_576,
    maxTokens: 65_536,
  };
}

export const FALLBACK_MODELS: ProviderModelConfig[] = [
  inferModelSpec("gemini-4-neon", "Gemini 4 Neon"),
  inferModelSpec("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"]),
  inferModelSpec("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
  inferModelSpec("gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []),
  inferModelSpec("gemini-pro-orchestrator", "Orchestrator (Carbon)", []),
  inferModelSpec("gemini-pro-orchestrator-argon", "Orchestrator (Argon)", []),
  inferModelSpec("claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"]),
  inferModelSpec("claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"]),
];

export function modelsFromAcpConfigOptions(
  configOptions: readonly AcpConfigOption[] | undefined,
): ProviderModelConfig[] {
  if (!configOptions) return [];
  const modelOpt = configOptions.find((o) => o.id === "model" || o.category === "model");
  if (!modelOpt?.options || modelOpt.options.length === 0) return [];

  const thoughtOpt = configOptions.find(
    (o) => o.id === "thought_level" || o.category === "thought_level",
  );
  const globalEfforts = thoughtOpt?.options?.map((o) => o.value).filter(Boolean);

  return modelOpt.options.map((opt) =>
    inferModelSpec(
      opt.value,
      opt.name || opt.value,
      opt.value.includes("orchestrator") ? [] : globalEfforts,
    ),
  );
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;
const LABEL_EFFORT_RE = /\s+\((Low|Medium|High|XHigh|Max)\)$/;

export function modelsFromAgyModelsOutput(stdout: string): ProviderModelConfig[] {
  const grouped = new Map<string, { name: string; efforts: Set<string> }>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r/g, "").trim();
    if (!line || line.startsWith("Fetching") || line.startsWith("ERROR") || line.startsWith("WARNING")) {
      continue;
    }
    const match = /^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/.exec(line);
    if (!match) continue;
    const rawId = match[1];
    const rawName = match[2].trim();
    const effortMatch = EFFORT_SUFFIX_RE.exec(rawId);
    const baseId = effortMatch ? rawId.slice(0, -effortMatch[0].length) : rawId;
    const baseName = effortMatch ? rawName.replace(LABEL_EFFORT_RE, "") : rawName;

    let entry = grouped.get(baseId);
    if (!entry) {
      entry = { name: baseName, efforts: new Set() };
      grouped.set(baseId, entry);
    }
    if (effortMatch) {
      entry.efforts.add(effortMatch[1]);
    }
  }

  return Array.from(grouped.entries()).map(([id, info]) =>
    inferModelSpec(id, info.name, Array.from(info.efforts)),
  );
}

export function mapThinkingLevelToAcp(
  reasoning: ThinkingLevel | undefined,
  modelId: string,
  supportedEfforts?: readonly string[],
): string | undefined {
  if (!reasoning || modelId.includes("orchestrator")) return undefined;
  const preferred: Record<ThinkingLevel, string[]> = {
    minimal: ["low", "medium"],
    low: ["low", "medium"],
    medium: ["medium", "low", "high"],
    high: ["high", "medium"],
    xhigh: ["xhigh", "high"],
    max: ["max", "xhigh", "high"],
  };
  const candidates = preferred[reasoning] ?? ["high"];
  if (!supportedEfforts || supportedEfforts.length === 0) {
    if (modelId.startsWith("claude-") || modelId.includes("carbon")) {
      return candidates.find((c) => c === "low" || c === "medium" || c === "high") ?? "high";
    }
    return candidates[0];
  }
  const available = new Set(supportedEfforts);
  return candidates.find((c) => available.has(c)) ?? supportedEfforts[0];
}

function getModelCachePath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "antigravity-acp-models.json");
}

export function loadCachedModels(): ProviderModelConfig[] {
  try {
    const parsed = JSON.parse(readFileSync(getModelCachePath(), "utf8"));
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as ProviderModelConfig[];
    }
  } catch {
    // ignore cache miss
  }
  return FALLBACK_MODELS;
}

export function saveCachedModels(models: readonly ProviderModelConfig[]): void {
  if (models.length === 0) return;
  try {
    const cachePath = getModelCachePath();
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(models, null, 2) + "\n", "utf8");
  } catch {
    // non-fatal
  }
}

export async function discoverModelsFromCli(
  binary: string,
  signal?: AbortSignal,
): Promise<ProviderModelConfig[]> {
  try {
    const { stdout } = await execFileAsync(binary, ["models"], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      signal,
    });
    const parsed = modelsFromAgyModelsOutput(stdout);
    if (parsed.length > 0) {
      saveCachedModels(parsed);
      return parsed;
    }
  } catch {
    // fall back to cache
  }
  return loadCachedModels();
}

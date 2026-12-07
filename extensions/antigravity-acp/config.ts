import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@earendil-works/pi-ai";

export type AgyMode = "default" | "accept-edits" | "auto" | "plan";

export const AGY_MCP_DISPATCH_TOOL = "agy_mcp_dispatch";
export const AGY_NATIVE_TOOL = "agy_native_tool";

export interface AntigravityAcpConfig {
  binary: string;
  mode: AgyMode;
  autoApproveNative: boolean;
  bridgeMcpServers: boolean;
  forwardSystemInstructions: boolean;
  maxSystemInstructionsBytes: number;
  excludeTools: string[];
  includeTools?: string[];
  maxToolSchemaBytes: number;
}

export const DEFAULT_EXCLUDED_PI_TOOLS = [
  "read",
  "write",
  "edit",
  "bash",
  "powershell",
  "grep",
  "find",
  "ls",
];

const VALID_MODES = new Set<AgyMode>(["default", "accept-edits", "auto", "plan"]);

export function getConfigPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "antigravity-acp.json");
}

export function loadConfig(): AntigravityAcpConfig {
  const defaults: AntigravityAcpConfig = {
    binary: process.env.PI_ANTIGRAVITY_ACP_BINARY || "agy",
    mode: "auto",
    autoApproveNative: false,
    bridgeMcpServers: true,
    forwardSystemInstructions: true,
    maxSystemInstructionsBytes: 16_000,
    excludeTools: [...DEFAULT_EXCLUDED_PI_TOOLS],
    maxToolSchemaBytes: 60_000,
  };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(getConfigPath(), "utf8"));
  } catch {
    return defaults;
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }

  const obj = raw as Record<string, unknown>;
  const binary =
    typeof process.env.PI_ANTIGRAVITY_ACP_BINARY === "string" && process.env.PI_ANTIGRAVITY_ACP_BINARY.trim()
      ? process.env.PI_ANTIGRAVITY_ACP_BINARY.trim()
      : typeof obj.binary === "string" && obj.binary.trim()
        ? obj.binary.trim()
        : defaults.binary;

  const mode: AgyMode =
    typeof obj.mode === "string" && VALID_MODES.has(obj.mode as AgyMode)
      ? (obj.mode as AgyMode)
      : defaults.mode;

  const autoApproveNative =
    typeof obj.autoApproveNative === "boolean" ? obj.autoApproveNative : defaults.autoApproveNative;

  const bridgeMcpServers =
    typeof obj.bridgeMcpServers === "boolean" ? obj.bridgeMcpServers : defaults.bridgeMcpServers;

  const forwardSystemInstructions =
    typeof obj.forwardSystemInstructions === "boolean"
      ? obj.forwardSystemInstructions
      : defaults.forwardSystemInstructions;

  const maxSystemInstructionsBytes =
    typeof obj.maxSystemInstructionsBytes === "number" &&
    Number.isFinite(obj.maxSystemInstructionsBytes) &&
    obj.maxSystemInstructionsBytes > 0
      ? obj.maxSystemInstructionsBytes
      : defaults.maxSystemInstructionsBytes;

  const excludeTools = Array.isArray(obj.excludeTools)
    ? obj.excludeTools.filter((v): v is string => typeof v === "string" && v.length > 0)
    : defaults.excludeTools;

  const includeTools = Array.isArray(obj.includeTools)
    ? obj.includeTools.filter((v): v is string => typeof v === "string" && v.length > 0)
    : undefined;

  const maxToolSchemaBytes =
    typeof obj.maxToolSchemaBytes === "number" && Number.isFinite(obj.maxToolSchemaBytes) && obj.maxToolSchemaBytes > 0
      ? obj.maxToolSchemaBytes
      : defaults.maxToolSchemaBytes;

  return {
    binary,
    mode,
    autoApproveNative,
    bridgeMcpServers,
    forwardSystemInstructions,
    maxSystemInstructionsBytes,
    excludeTools,
    includeTools,
    maxToolSchemaBytes,
  };
}

export interface BridgedToolFilterResult {
  bridged: Tool[];
  skipped: Array<{ name: string; reason: string }>;
  totalBytes: number;
}

export function filterBridgedTools(
  tools: readonly Tool[] | undefined,
  config: AntigravityAcpConfig,
): BridgedToolFilterResult {
  const bridged: Tool[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  if (!tools || tools.length === 0) {
    return { bridged, skipped, totalBytes: 0 };
  }

  const excludeSet = new Set(config.excludeTools);
  const includeSet = config.includeTools ? new Set(config.includeTools) : undefined;
  const deduped = new Map<string, Tool>();
  for (const tool of tools) {
    deduped.set(tool.name, tool);
  }
  let totalBytes = 0;

  for (const tool of deduped.values()) {
    if (tool.name === AGY_MCP_DISPATCH_TOOL || tool.name === AGY_NATIVE_TOOL) {
      skipped.push({ name: tool.name, reason: "internal bridge tool" });
      continue;
    }
    if (includeSet) {
      if (!includeSet.has(tool.name)) {
        skipped.push({ name: tool.name, reason: "not in includeTools" });
        continue;
      }
    } else if (excludeSet.has(tool.name)) {
      skipped.push({ name: tool.name, reason: "built-in/excluded" });
      continue;
    }

    const size = Buffer.byteLength(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }),
      "utf8",
    );

    if (totalBytes + size > config.maxToolSchemaBytes) {
      skipped.push({ name: tool.name, reason: `exceeds ${config.maxToolSchemaBytes}B schema budget` });
      continue;
    }

    totalBytes += size;
    bridged.push(tool);
  }

  return { bridged, skipped, totalBytes };
}

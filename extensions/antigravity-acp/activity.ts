import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import {
  generateDiffString,
  renderDiff,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import type { AcpSessionUpdateEvent, AcpToolContent, AcpToolContentDiff } from "./acp-client.ts";

const MAX_DIFF_BYTES = 16_000;
const MAX_OUTPUT_BYTES = 8_000;
const MAX_OUTPUT_LINES = 120;
const COLLAPSED_BASH_LINES = 5;
const COLLAPSED_DIFF_LINES = 12;

export type AgyToolStatus = "pending" | "in_progress" | "completed" | "failed";

export interface AgyToolActivity {
  id: string;
  name: string;
  kind: string;
  label: string;
  target?: string;
  lineRange?: string;
  totalLines?: number;
  status: AgyToolStatus;
  diff?: string;
  diffAdded?: number;
  diffRemoved?: number;
  output?: string;
  exitCode?: number;
  startedAt: number;
  endedAt?: number;
}

export interface AgyNativeToolArgs {
  label: string;
  target?: string;
  lineRange?: string;
  name?: string;
}

export interface AgyNativeToolDetails {
  activity: AgyToolActivity;
}

interface NativeToolEntry {
  activity: AgyToolActivity;
  settled: boolean;
  promise: Promise<AgyToolActivity>;
  resolve: (activity: AgyToolActivity) => void;
  onUpdate?: (activity: AgyToolActivity) => void;
}

const TOOL_LABEL_MAP: Record<string, string> = {
  read_file: "read",
  view_file: "read",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  write_file: "write",
  write_to_file: "write",
  run_command: "bash",
  grep_search: "grep",
  find_by_name: "find",
  list_dir: "ls",
  search_web: "search",
};

function normalizeLabel(name: string, kind: string): string {
  if (name && TOOL_LABEL_MAP[name]) return TOOL_LABEL_MAP[name];
  if (kind === "execute") return "bash";
  if (kind === "edit") return "edit";
  if (kind === "read") return "read";
  if (kind === "search") return "search";
  return name || kind || "tool";
}

function normalizeStatus(raw: string | undefined, fallback: AgyToolStatus): AgyToolStatus {
  if (raw === "pending" || raw === "in_progress" || raw === "completed" || raw === "failed") {
    return raw;
  }
  return fallback;
}

export function formatDisplayPath(rawPath: string, cwd: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;
  const abs = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
  const rel = relative(cwd, abs);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel;
  }
  const home = homedir();
  if (home && (abs === home || abs.startsWith(`${home}/`))) {
    return `~${abs.slice(home.length)}`;
  }
  return abs;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function toPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function extractLineRangeFromArgs(
  update: AcpSessionUpdateEvent["update"],
): string | undefined {
  const args = update.args ?? update.rawInput;
  const rawInput = update.rawInput;
  const start =
    toPositiveInt(args?.StartLine) ??
    toPositiveInt(args?.startLine) ??
    toPositiveInt(args?.offset) ??
    toPositiveInt(rawInput?.StartLine) ??
    toPositiveInt(rawInput?.startLine) ??
    toPositiveInt(rawInput?.offset);
  const end =
    toPositiveInt(args?.EndLine) ??
    toPositiveInt(args?.endLine) ??
    toPositiveInt(rawInput?.EndLine) ??
    toPositiveInt(rawInput?.endLine);
  const limit = toPositiveInt(args?.limit) ?? toPositiveInt(rawInput?.limit);

  if (start === undefined && end === undefined && limit === undefined) return undefined;
  const s = start ?? 1;
  const e = end ?? (limit !== undefined ? s + limit - 1 : undefined);
  return e !== undefined ? `:${s}-${e}` : `:${s}`;
}

function parseShowingLinesHeader(
  text: string,
): { lineRange: string; totalLines: number } | undefined {
  const match = /^Showing lines (\d+)-(\d+) of (\d+)/.exec(text.trimStart());
  if (!match) return undefined;
  return {
    lineRange: `:${match[1]}-${match[2]}`,
    totalLines: Number.parseInt(match[3], 10),
  };
}

function extractTarget(
  update: AcpSessionUpdateEvent["update"],
  label: string,
  cwd: string,
): string | undefined {
  const args = update.args ?? update.rawInput;
  const rawInput = update.rawInput;

  if (label === "bash") {
    return firstString(args?.CommandLine, args?.command, rawInput?.CommandLine, rawInput?.command, update.title);
  }

  const locPath = update.locations?.find((l) => typeof l?.path === "string" && l.path)?.path;
  const argPath = firstString(
    args?.Path,
    args?.path,
    args?.TargetFile,
    args?.DirectoryPath,
    args?.SearchPath,
    rawInput?.Path,
    rawInput?.path,
  );

  if (label === "grep" || label === "find" || label === "search") {
    const query = firstString(args?.Query, args?.Pattern, args?.query, args?.pattern, rawInput?.Query, rawInput?.query);
    if (query && argPath) return `${query} (${formatDisplayPath(argPath, cwd)})`;
    if (query) return query;
  }

  const filePath = locPath || argPath;
  if (filePath) {
    const line = update.locations?.[0]?.line;
    const display = formatDisplayPath(filePath, cwd);
    return typeof line === "number" && line > 0 ? `${display}:${line}` : display;
  }

  if (typeof update.title === "string" && update.title.trim()) {
    const t = update.title.trim();
    if (!t.includes("../..")) return t;
  }

  return undefined;
}

function capUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n… (truncated)";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const sliced = Buffer.from(text, "utf8").subarray(0, budget).toString("utf8").replace(/\uFFFD+$/, "");
  return `${sliced.trimEnd()}${suffix}`;
}

function capOutput(raw: string): string {
  const cleaned = raw.replace(/\r\n?/g, "\n").trimEnd();
  if (!cleaned) return "";
  const lines = cleaned.split("\n");
  const bounded =
    lines.length > MAX_OUTPUT_LINES
      ? [...lines.slice(0, MAX_OUTPUT_LINES), `… (${lines.length - MAX_OUTPUT_LINES} more lines truncated)`].join("\n")
      : cleaned;
  return capUtf8(bounded, MAX_OUTPUT_BYTES);
}

function countDiffChanges(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

function extractDiffFromContent(content: AcpToolContent[] | undefined): AcpToolContentDiff | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.find(
    (item): item is AcpToolContentDiff =>
      Boolean(item) && item.type === "diff" && (typeof item.newText === "string" || typeof item.oldText === "string"),
  );
}

function extractTextFromContent(content: AcpToolContent[] | undefined): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (item && item.type === "content" && "content" in item) {
      const inner = (item as { content?: { type?: string; text?: string } }).content;
      if (inner?.type === "text" && typeof inner.text === "string" && inner.text.length > 0) {
        parts.push(inner.text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function stripAgyCommandEnvelope(text: string): { output: string; exitCode?: number } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const match = /^Command exited with code (-?\d+)\.\n*(?:Command output:\n)?([\s\S]*)$/.exec(normalized);
  if (!match) return { output: normalized };
  return {
    exitCode: Number.parseInt(match[1], 10),
    output: match[2],
  };
}

export function activityToToolText(activity: AgyToolActivity): string {
  if (activity.diff) return activity.diff;
  if (activity.output) return activity.output;
  const target = activity.target ? ` ${activity.target}` : "";
  return `${activity.label}${target} (${activity.status})`;
}

export function isActivityError(activity: AgyToolActivity): boolean {
  return activity.status === "failed" || (activity.exitCode !== undefined && activity.exitCode !== 0);
}

export class NativeToolTracker {
  private readonly entries = new Map<string, NativeToolEntry>();
  private readonly order: string[] = [];
  private syntheticCounter = 0;

  recordUpdate(
    update: AcpSessionUpdateEvent["update"],
    cwd: string,
  ): { activity: AgyToolActivity; isNew: boolean } {
    const id =
      typeof update.toolCallId === "string" && update.toolCallId
        ? update.toolCallId
        : `agy_native_${++this.syntheticCounter}`;

    let entry = this.entries.get(id);
    const isNew = !entry;
    const now = Date.now();
    const name = typeof update.name === "string" && update.name ? update.name : entry?.activity.name ?? "";
    const kind = typeof update.kind === "string" && update.kind ? update.kind : entry?.activity.kind ?? "";
    const label = normalizeLabel(name, kind);
    const status = normalizeStatus(update.status, entry?.activity.status ?? "in_progress");
    const target = extractTarget(update, label, cwd) ?? entry?.activity.target;
    const argLineRange = label === "read" ? extractLineRangeFromArgs(update) : undefined;

    if (!entry) {
      let resolveFn!: (activity: AgyToolActivity) => void;
      const promise = new Promise<AgyToolActivity>((resolve) => {
        resolveFn = resolve;
      });
      entry = {
        activity: {
          id,
          name,
          kind,
          label,
          target,
          ...(argLineRange ? { lineRange: argLineRange } : {}),
          status,
          startedAt: now,
        },
        settled: false,
        promise,
        resolve: resolveFn,
      };
      this.entries.set(id, entry);
      this.order.push(id);
    }

    const item = entry.activity;
    item.name = name;
    item.kind = kind;
    item.label = label;
    if (target) item.target = target;
    if (argLineRange) item.lineRange = argLineRange;
    item.status = status;

    if ((status === "completed" || status === "failed") && item.endedAt === undefined) {
      item.endedAt = now;
    }

    const contentList = Array.isArray(update.content) ? update.content : undefined;
    const diffBlock = extractDiffFromContent(contentList);
    if (diffBlock) {
      if (diffBlock.path && !item.target) {
        item.target = formatDisplayPath(diffBlock.path, cwd);
      }
      const { diff } = generateDiffString(diffBlock.oldText ?? "", diffBlock.newText ?? "");
      if (diff) {
        const counts = countDiffChanges(diff);
        item.diffAdded = counts.added;
        item.diffRemoved = counts.removed;
        item.diff = capUtf8(diff, MAX_DIFF_BYTES);
      }
    }

    const rawOutput = update.rawOutput;
    if (rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
      const ro = rawOutput as Record<string, unknown>;
      if (typeof ro.exit_code === "number" && Number.isFinite(ro.exit_code)) {
        item.exitCode = ro.exit_code;
        if (ro.exit_code !== 0 && item.status === "completed") {
          item.status = "failed";
        }
      }
    }

    const contentText = extractTextFromContent(contentList);
    const fallbackRawText =
      typeof rawOutput === "string"
        ? rawOutput
        : rawOutput && typeof rawOutput === "object" && typeof (rawOutput as { output?: unknown }).output === "string"
          ? (rawOutput as { output: string }).output
          : undefined;
    const rawText = contentText ?? fallbackRawText;
    if (rawText !== undefined) {
      if (label === "bash") {
        const parsed = stripAgyCommandEnvelope(rawText);
        if (parsed.exitCode !== undefined && item.exitCode === undefined) {
          item.exitCode = parsed.exitCode;
          if (parsed.exitCode !== 0 && item.status === "completed") {
            item.status = "failed";
          }
        }
        const capped = capOutput(parsed.output);
        if (capped) item.output = capped;
      } else {
        if (label === "read") {
          const parsedLines = parseShowingLinesHeader(rawText);
          if (parsedLines) {
            if (!item.lineRange) item.lineRange = parsedLines.lineRange;
            item.totalLines = parsedLines.totalLines;
          }
        }
        const capped = capOutput(rawText);
        if (capped) item.output = capped;
      }
    }

    const snapshot: AgyToolActivity = { ...item };
    if (!entry.settled) {
      if (item.status === "completed" || item.status === "failed") {
        entry.settled = true;
        entry.onUpdate = undefined;
        entry.resolve(snapshot);
      } else {
        entry.onUpdate?.(snapshot);
      }
    }

    return { activity: snapshot, isNew };
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  get(id: string): AgyToolActivity | undefined {
    const entry = this.entries.get(id);
    return entry ? { ...entry.activity } : undefined;
  }

  getActiveItem(): AgyToolActivity | undefined {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const entry = this.entries.get(this.order[i]);
      if (entry && !entry.settled) return { ...entry.activity };
    }
    return undefined;
  }

  async waitForCompletion(
    id: string,
    signal: AbortSignal | undefined,
    onUpdate?: (activity: AgyToolActivity) => void,
  ): Promise<AgyToolActivity | undefined> {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.settled) return { ...entry.activity };

    if (onUpdate) {
      entry.onUpdate = onUpdate;
      onUpdate({ ...entry.activity });
    }

    if (!signal) {
      return await entry.promise;
    }
    if (signal.aborted) {
      entry.onUpdate = undefined;
      return { ...entry.activity, status: "failed" };
    }

    return await new Promise<AgyToolActivity>((resolve) => {
      const onAbort = () => {
        entry.onUpdate = undefined;
        resolve({ ...entry.activity, status: "failed" });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then((activity) => {
        signal.removeEventListener("abort", onAbort);
        resolve(activity);
      });
    });
  }

  settleAll(failed?: boolean): void {
    for (const entry of this.entries.values()) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.onUpdate = undefined;
      if (failed) {
        entry.activity.status = "failed";
      } else if (entry.activity.status === "in_progress" || entry.activity.status === "pending") {
        entry.activity.status = "completed";
      }
      if (entry.activity.endedAt === undefined) {
        entry.activity.endedAt = Date.now();
      }
      entry.resolve({ ...entry.activity });
    }
  }
}

export function formatWorkingLabel(item: AgyToolActivity): string {
  const target = item.target ? ` ${item.target}` : "";
  const clipped = target.length > 64 ? `${target.slice(0, 61)}…` : target;
  const suffix = item.status === "pending" ? " (permission)" : "";
  if (item.label === "bash") return `$${clipped}${suffix}`;
  return `${item.label}${clipped}${suffix}`;
}

export function renderNativeToolCall(args: AgyNativeToolArgs | undefined, theme: Theme): Component {
  const label = args?.label || "tool";
  const target = args?.target;
  if (label === "bash") {
    return new Text(theme.fg("toolTitle", theme.bold(`$ ${target || "..."}`)), 0, 0);
  }
  const head = theme.fg("toolTitle", theme.bold(label));
  const range = args?.lineRange ? theme.fg("warning", args.lineRange) : "";
  return new Text(target ? `${head} ${theme.fg("accent", target)}${range}` : head, 0, 0);
}

function formatDuration(item: AgyToolActivity): string | undefined {
  if (item.endedAt === undefined) return undefined;
  const ms = item.endedAt - item.startedAt;
  if (ms < 1000) return undefined;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function renderNativeToolResult(
  activity: AgyToolActivity | undefined,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
): Component {
  if (!activity) return new Container();

  if (options.isPartial && activity.status === "pending") {
    return new Text(theme.fg("warning", "Waiting for permission…"), 0, 0);
  }

  const linesOut: string[] = [];

  if (activity.diff) {
    const rendered = renderDiff(activity.diff, { filePath: activity.target });
    const diffLines = rendered.split("\n");
    if (options.expanded || diffLines.length <= COLLAPSED_DIFF_LINES) {
      linesOut.push(rendered);
    } else {
      const hidden = diffLines.length - COLLAPSED_DIFF_LINES;
      linesOut.push(diffLines.slice(0, COLLAPSED_DIFF_LINES).join("\n"));
      linesOut.push(theme.fg("muted", `… (${hidden} more lines, ctrl+o to expand)`));
    }
  } else if (activity.label === "bash" && activity.output) {
    const outputLines = activity.output.split("\n");
    const color = isActivityError(activity) ? "error" : "toolOutput";
    if (options.expanded || outputLines.length <= COLLAPSED_BASH_LINES) {
      linesOut.push(outputLines.map((l) => theme.fg(color, l)).join("\n"));
    } else {
      const hidden = outputLines.length - COLLAPSED_BASH_LINES;
      linesOut.push(theme.fg("muted", `… (${hidden} earlier lines, ctrl+o to expand)`));
      linesOut.push(outputLines.slice(-COLLAPSED_BASH_LINES).map((l) => theme.fg(color, l)).join("\n"));
    }
  } else if (activity.output && (options.expanded || isActivityError(activity))) {
    const color = isActivityError(activity) ? "error" : "toolOutput";
    const outputLines = activity.output.split("\n");
    const limit = options.expanded ? outputLines.length : 8;
    linesOut.push(outputLines.slice(0, limit).map((l) => theme.fg(color, l)).join("\n"));
    if (outputLines.length > limit) {
      linesOut.push(theme.fg("muted", `… (${outputLines.length - limit} more lines, ctrl+o to expand)`));
    }
  }

  const meta: string[] = [];
  if (activity.label === "read" && !options.expanded && activity.totalLines !== undefined) {
    meta.push(theme.fg("muted", `${activity.totalLines} lines`));
  }
  if (activity.exitCode !== undefined && activity.exitCode !== 0) {
    meta.push(theme.fg("error", `exit ${activity.exitCode}`));
  }
  const dur = formatDuration(activity);
  if (dur) meta.push(theme.fg("muted", dur));
  if (meta.length > 0) {
    linesOut.push(meta.join(" · "));
  }

  if (linesOut.length === 0) return new Container();
  return new Text(linesOut.join("\n"), 0, 0);
}

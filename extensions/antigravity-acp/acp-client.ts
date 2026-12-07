import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AcpConfigOption } from "./models.ts";

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpPromptBlockText {
  type: "text";
  text: string;
}

export interface AcpPromptBlockImage {
  type: "image";
  data: string;
  mimeType: string;
}

export type AcpPromptBlock = AcpPromptBlockText | AcpPromptBlockImage;

export interface AcpSessionResult {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  models?: {
    availableModels?: Array<{ modelId: string; name?: string }>;
    currentModelId?: string;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
  };
}

export interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: AcpPromptUsage;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpToolLocation {
  path: string;
  line?: number;
}

export interface AcpToolContentDiff {
  type: "diff";
  path?: string;
  oldText?: string | null;
  newText?: string;
}

export interface AcpToolContentBlock {
  type: "content";
  content?: { type?: string; text?: string };
}

export type AcpToolContent =
  | AcpToolContentDiff
  | AcpToolContentBlock
  | { type: string; [key: string]: unknown };

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    title?: string;
    kind?: string;
    args?: Record<string, unknown>;
    rawInput?: Record<string, unknown>;
    locations?: AcpToolLocation[];
    content?: AcpToolContent[];
  };
  options?: AcpPermissionOption[];
}

export interface AcpSessionUpdateEvent {
  sessionId: string;
  update: {
    sessionUpdate: string;
    content?: { type?: string; text?: string } | AcpToolContent[];
    toolCallId?: string;
    name?: string;
    title?: string;
    status?: string;
    kind?: string;
    args?: Record<string, unknown>;
    locations?: AcpToolLocation[];
    rawInput?: Record<string, unknown>;
    rawOutput?: unknown;
    configOptions?: AcpConfigOption[];
    used?: number;
    size?: number;
    [key: string]: unknown;
  };
}

export type AcpPermissionHandler = (
  request: AcpPermissionRequest,
) => Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }>;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class AcpClient {
  private readonly binary: string;
  private proc: ChildProcessWithoutNullStreams | undefined;
  private initPromise: Promise<void> | undefined;
  private nextId = 1;
  private stdoutBuf = "";
  private stderrTail = "";
  private readonly pending = new Map<string | number, PendingRequest>();
  private updateListener: ((event: AcpSessionUpdateEvent) => void) | undefined;
  private permissionHandler: AcpPermissionHandler | undefined;

  constructor(binary: string) {
    this.binary = binary;
  }

  onSessionUpdate(listener: ((event: AcpSessionUpdateEvent) => void) | undefined): void {
    this.updateListener = listener;
  }

  onPermissionRequest(handler: AcpPermissionHandler | undefined): void {
    this.permissionHandler = handler;
  }

  isRunning(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  async ensureStarted(): Promise<void> {
    if (this.isRunning() && this.initPromise) {
      return await this.initPromise;
    }

    this.dispose();
    this.stderrTail = "";
    this.stdoutBuf = "";

    const proc = spawn(this.binary, ["acp", "--stdio", "--process-per-session"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.handleStdout(chunk);
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });

    proc.on("error", (err) => {
      this.failAllPending(new Error(`Failed to spawn ${this.binary} acp: ${err.message}`));
    });

    proc.on("exit", (code, signal) => {
      if (this.proc === proc) {
        this.proc = undefined;
        this.initPromise = undefined;
      }
      const detail = this.stderrTail.trim();
      const suffix = detail ? `: ${detail.split("\n").slice(-3).join(" | ")}` : "";
      this.failAllPending(
        new Error(
          `${this.binary} acp exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})${suffix}`,
        ),
      );
    });

    this.initPromise = this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "pi-p3-antigravity-acp", version: "0.1.0" },
    }).then(() => undefined);

    try {
      await this.initPromise;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  async newSession(cwd: string, mcpServers: AcpMcpServerHttp[]): Promise<AcpSessionResult> {
    await this.ensureStarted();
    return (await this.request("session/new", { cwd, mcpServers })) as AcpSessionResult;
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpMcpServerHttp[],
  ): Promise<AcpSessionResult> {
    await this.ensureStarted();
    const res = (await this.request("session/load", {
      sessionId,
      cwd,
      mcpServers,
    })) as Partial<AcpSessionResult> | undefined;
    return {
      sessionId: res?.sessionId || sessionId,
      configOptions: res?.configOptions,
      models: res?.models,
      modes: res?.modes,
    };
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<{ configOptions?: AcpConfigOption[] }> {
    return (await this.request("session/set_config_option", {
      sessionId,
      configId,
      value,
    })) as { configOptions?: AcpConfigOption[] };
  }

  async prompt(sessionId: string, prompt: AcpPromptBlock[]): Promise<AcpPromptResult> {
    return (await this.request("session/prompt", {
      sessionId,
      prompt,
    })) as AcpPromptResult;
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.isRunning()) return;
    try {
      await this.request("session/close", { sessionId });
    } catch {
      // non-fatal during cleanup
    }
  }

  dispose(): void {
    const proc = this.proc;
    this.proc = undefined;
    this.initPromise = undefined;
    this.failAllPending(new Error("Antigravity ACP client disposed."));
    if (proc && !proc.killed) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const proc = this.proc;
    if (!proc || proc.killed || proc.exitCode !== null) {
      return Promise.reject(new Error(`${this.binary} acp process is not running.`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    const proc = this.proc;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {
      // ignore write errors during shutdown/cancel
    }
  }

  private reply(id: string | number, result: unknown): void {
    const proc = this.proc;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    } catch {
      // ignore
    }
  }

  private replyError(id: string | number, code: number, message: string): void {
    const proc = this.proc;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
    } catch {
      // ignore
    }
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    const lines = this.stdoutBuf.split("\n");
    this.stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Incoming server -> client JSON-RPC request
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "session/request_permission") {
        void this.handlePermissionRequest(msg.id, (msg.params ?? {}) as AcpPermissionRequest);
      } else {
        this.replyError(msg.id, -32601, `Method not supported by client: ${msg.method}`);
      }
      return;
    }

    // Response to an outbound request
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const message = msg.error.message || `ACP error ${msg.error.code ?? "unknown"}`;
        entry.reject(new Error(message));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Notification
    if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
      this.updateListener?.(msg.params as AcpSessionUpdateEvent);
    }
  }

  private async handlePermissionRequest(
    id: string | number,
    req: AcpPermissionRequest,
  ): Promise<void> {
    if (!this.permissionHandler) {
      const deny = req.options?.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
      this.reply(
        id,
        deny
          ? { outcome: { outcome: "selected", optionId: deny.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
      return;
    }
    try {
      const response = await this.permissionHandler(req);
      this.reply(id, response);
    } catch {
      this.reply(id, { outcome: { outcome: "cancelled" } });
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

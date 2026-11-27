import {
  createAgentSession,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { resolvePiSessionDir } from "../util/paths.js";
import { asErrorMessage, newId, nowMs, previewText } from "../util/ids.js";
import { log } from "../util/log.js";
import { ConversationProjection } from "../projection/conversation.js";
import type { StoredSession } from "../store/sessionStore.js";

export interface PiWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
}

export interface PendingUserInput {
  text: string;
  sourceCommandId: string;
  clientId: string;
  inputOrigin?: "desktop" | "mobile";
}

export type InputDelivery = "startNow" | "queue" | "guide";

export interface SendTextResult {
  delivery: InputDelivery;
  inputId: string;
}

export interface PiSessionOptions {
  record: StoredSession;
  workspace: PiWorkspaceTarget;
  onChanged: (record: StoredSession) => void;
}

const READ_ONLY_TOOLS = new Set(["read", "ls", "grep", "find", "glob", "web_search"]);

type StructuralMessage = {
  role?: string;
  content?: unknown;
  timestamp?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  provider?: string;
  model?: string;
  responseId?: string;
  stopReason?: string;
  errorMessage?: string;
};

type StructuralToolCallBlock = {
  type?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
};

export class PiSession {
  readonly record: StoredSession;
  readonly projection: ConversationProjection;
  private readonly workspace: PiWorkspaceTarget;
  private readonly onChanged: (record: StoredSession) => void;
  private session: AgentSession | null = null;
  private initPromise: Promise<AgentSession | null> | null = null;
  private hydrated = false;
  private unsubscribe: (() => void) | null = null;
  private assistantResponseId: string | null = null;
  private turnSettled = true;
  private pendingInputs: PendingUserInput[] = [];
  private permissionResolvers = new Map<string, (optionId: string) => void>();
  private alwaysAllowedTools = new Set<string>();
  private disposed = false;

  constructor(options: PiSessionOptions) {
    this.record = options.record;
    this.workspace = options.workspace;
    this.onChanged = options.onChanged;
    this.projection = new ConversationProjection({
      sessionId: options.record.sessionId,
      logEpoch: newId("epoch"),
    });
    this.projection.setTitle(this.record.title, this.record.titleSource);
  }

  static createRecord(input: {
    sessionId: string;
    workspace: PiWorkspaceTarget;
    title?: string;
  }): StoredSession {
    const now = nowMs();
    return {
      sessionId: input.sessionId,
      workspacePath: input.workspace.workspacePath,
      ...(input.workspace.workspaceIdentity
        ? { workspaceIdentity: input.workspace.workspaceIdentity }
        : {}),
      workspaceKey: input.workspace.workspaceKey,
      title: input.title ?? "",
      titleSource: "default",
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      phase: "draft",
    };
  }

  get snapshotSeq(): number {
    return this.projection.currentSeq;
  }

  getSnapshot() {
    return this.projection.getSnapshot();
  }

  /** Lazily create the pi runtime. Subscription/list never require provider credentials. */
  async ensureAgentSession(): Promise<AgentSession | null> {
    if (this.session) return this.session;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.createAgentSession();
    const session = await this.initPromise;
    this.initPromise = null;
    return session;
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      const session = await this.ensureAgentSession();
      if (!session) return;
      this.hydrateFromPiMessages(session);
      this.syncModel(session);
      this.syncUsage(session);
    } catch (error) {
      log.warn("failed to hydrate pi session", {
        sessionId: this.record.sessionId,
        error: asErrorMessage(error),
      });
    }
  }

  sendText(input: PendingUserInput, requestedDelivery?: InputDelivery): SendTextResult {
    const busy = !this.turnSettled || this.pendingInputs.length > 0;
    if (busy) {
      this.pendingInputs.push(input);
      this.updateRecord({ phase: "running" });
      return { delivery: "queue", inputId: newId("input") };
    }
    const inputId = newId("input");
    void this.runTurn(input);
    return {
      delivery: requestedDelivery === "guide" ? "queue" : "startNow",
      inputId,
    };
  }

  async stop(): Promise<void> {
    if (this.turnSettled) return;
    try {
      await this.session?.abort();
    } catch (error) {
      log.warn("pi abort failed", { error: asErrorMessage(error) });
    }
    if (!this.turnSettled) {
      this.turnSettled = true;
      this.projection.finishTurn({ outcome: "completedInterrupted" });
      this.updateRecord({ phase: "completedInterrupted", lastOutcome: "interrupted" });
    }
  }

  async compact(): Promise<void> {
    const session = await this.ensureAgentSession();
    if (!session) return;
    try {
      await session.compact();
      this.syncUsage(session);
    } catch (error) {
      log.warn("pi compaction failed", { error: asErrorMessage(error) });
      throw error;
    }
  }

  async setThoughtLevel(level: string): Promise<void> {
    const session = await this.ensureAgentSession();
    if (!session) {
      this.projection.setThought(level);
      return;
    }
    try {
      session.setThinkingLevel(level as never);
    } catch (error) {
      log.warn("pi setThinkingLevel failed", { level, error: asErrorMessage(error) });
    }
    this.projection.setThought(level);
  }

  async switchModel(provider: string, model: string, thought?: string): Promise<boolean> {
    const session = await this.ensureAgentSession();
    if (!session) return false;
    const found =
      session.modelRuntime.getModel(provider, model) ??
      session.modelRuntime.getModels().find((candidate) => candidate.id === model);
    if (!found) {
      log.warn("requested model not found in pi registry", { provider, model });
      return false;
    }
    try {
      await session.setModel(found);
      if (thought) {
        try {
          session.setThinkingLevel(thought as never);
        } catch {
          /* model may not support this level; keep the projected value */
        }
        // pi 会把不支持的档位 clamp 到最近可用值（例：medium → high）。
        // 投影必须记录生效值，否则 UI 标签与真实推理档位不一致。
        this.projection.setThought(session.thinkingLevel ?? thought);
      }
      this.syncModel(session);
      // The UI may have missed an earlier state frame (for example after a
      // process restart); make the authoritative model explicit on every ACK.
      this.projection.emitConfig();
      return true;
    } catch (error) {
      log.warn("pi setModel failed", { error: asErrorMessage(error) });
      return false;
    }
  }

  async rename(title: string): Promise<void> {
    this.projection.setTitle(title, "custom");
    this.updateRecord({ title, titleSource: "custom" });
  }

  resolvePermission(interactionId: string, optionId: string): boolean {
    const resolver = this.permissionResolvers.get(interactionId);
    if (!resolver) return false;
    this.permissionResolvers.delete(interactionId);
    this.projection.removePermissionRequest(interactionId);
    resolver(optionId);
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const resolver of this.permissionResolvers.values()) resolver("deny");
    this.permissionResolvers.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    try {
      this.session?.dispose();
    } catch (error) {
      log.warn("pi session dispose failed", { error: asErrorMessage(error) });
    }
    this.session = null;
  }

  private async createAgentSession(): Promise<AgentSession | null> {
    const cwd = this.record.workspacePath;
    const sessionDir = resolvePiSessionDir();
    try {
      let manager: SessionManager;
      if (this.record.sessionFile) {
        try {
          manager = SessionManager.open(this.record.sessionFile);
        } catch {
          manager = SessionManager.create(cwd, sessionDir, { id: this.record.sessionId });
        }
      } else {
        manager = SessionManager.create(cwd, sessionDir, { id: this.record.sessionId });
      }
      const result = await createAgentSession({ cwd, sessionManager: manager });
      const session = result.session;
      this.session = session;
      if (result.modelFallbackMessage) {
        log.info("pi model fallback", { message: result.modelFallbackMessage });
      }
      this.bindSession(session);
      this.updateRecord({ sessionFile: session.sessionFile });
      this.syncModel(session);
      this.syncUsage(session);
      return session;
    } catch (error) {
      log.error("failed to create pi session", {
        sessionId: this.record.sessionId,
        error: asErrorMessage(error),
      });
      return null;
    }
  }

  private bindSession(session: AgentSession): void {
    this.unsubscribe?.();
    this.unsubscribe = session.subscribe((event) => this.handleEvent(event));
    // ZCode's permission surface is authoritative. pi's built-in tools run through
    // beforeToolCall, so we can pause a call until the UI resolves the interaction.
    session.agent.beforeToolCall = async (context) => {
      const toolName = context.toolCall.name;
      if (process.env.PI_AGENT_PERMISSION_MODE !== "ask") return undefined;
      if (READ_ONLY_TOOLS.has(toolName) || this.alwaysAllowedTools.has(toolName)) {
        return undefined;
      }
      const interactionId = newId("permission");
      this.projection.addPermissionRequest({
        interactionId,
        toolCallId: context.toolCall.id,
        toolName,
        summary: `Allow ${toolName}?`,
        input: context.args,
      });
      const optionId = await new Promise<string>((resolve) => {
        this.permissionResolvers.set(interactionId, resolve);
      });
      if (optionId === "allow-always") {
        this.alwaysAllowedTools.add(toolName);
        return undefined;
      }
      if (optionId === "allow") return undefined;
      return { block: true, reason: "Permission denied by user" };
    };
  }

  private async runTurn(input: PendingUserInput): Promise<void> {
    this.turnSettled = false;
    this.assistantResponseId = null;
    try {
      this.projection.beginTurn({
        text: input.text,
        sourceCommandId: input.sourceCommandId,
        clientId: input.clientId,
        inputOrigin: input.inputOrigin,
      });
      const isFirstTurn = !this.record.lastAssistantPreview;
      this.updateRecord({
        phase: "running",
        lastActivityAt: nowMs(),
        updatedAt: nowMs(),
        ...(isFirstTurn
          ? {
              title:
                this.record.titleSource === "custom" ? this.record.title : buildTitle(input.text),
              titleSource: this.record.titleSource === "custom" ? "custom" : "generated",
            }
          : {}),
      });
      const session = await this.ensureAgentSession();
      if (!session) {
        throw new Error(
          "pi runtime is unavailable. Configure pi credentials/model (~/.pi) or set PI_AGENT_PERMISSION_MODE.",
        );
      }
      if (!this.hydrated) {
        this.hydrated = true;
        this.hydrateFromPiMessages(session);
      }
      this.syncModel(session);
      await session.prompt(input.text, { source: "rpc" });
      if (!this.turnSettled) {
        this.turnSettled = true;
        this.syncUsage(session);
        this.projection.finishTurn({
          outcome: "completedSuccess",
          outputTokens: session.getSessionStats().tokens.output,
        });
        this.updateRecord({
          phase: "completedSuccess",
          lastOutcome: "completed",
          lastAssistantPreview: previewText(session.getLastAssistantText() ?? ""),
        });
        this.drainQueue();
      }
    } catch (error) {
      if (!this.turnSettled) {
        this.turnSettled = true;
        const message = asErrorMessage(error);
        this.projection.finishTurn({
          outcome: "error",
          error: { code: "pi.prompt_failed", message },
        });
        this.updateRecord({ phase: "error", lastOutcome: "error" });
        this.drainQueue();
      }
    }
  }

  private drainQueue(): void {
    if (this.pendingInputs.length === 0) return;
    const next = this.pendingInputs.shift();
    if (!next) return;
    void this.runTurn(next);
  }

  private handleEvent(event: AgentSessionEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "message_start": {
        const message = event.message as StructuralMessage;
        if (message.role === "assistant") {
          this.assistantResponseId = message.responseId ?? newId("assistant");
        }
        break;
      }
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta") {
          this.projection.appendAssistantText(update.delta, this.assistantResponseId ?? undefined);
        } else if (update.type === "thinking_delta") {
          this.projection.appendReasoning(update.delta, this.assistantResponseId ?? undefined);
        } else if (update.type === "error") {
          const failed = update.error as StructuralMessage;
          this.failTurn(failed.errorMessage ?? "pi model request failed");
        }
        break;
      }
      case "message_end": {
        const message = event.message as StructuralMessage;
        if (message.role === "assistant") {
          const text = extractAssistantText(message.content);
          this.projection.finishAssistantMessage(text, this.assistantResponseId ?? undefined);
          if (message.provider && message.model) {
            this.projection.setModel(message.provider, message.model);
          }
          if (this.session) this.syncUsage(this.session);
        }
        break;
      }
      case "tool_execution_start":
        try {
          this.projection.closeAssistantSegment();
          this.projection.startToolCall(event.toolCallId, event.toolName, event.args);
        } catch (error) {
          log.warn("failed to project tool start", { error: asErrorMessage(error) });
        }
        break;
      case "tool_execution_update":
        this.projection.updateToolCallProgress(
          event.toolCallId,
          extractToolProgressText(event.partialResult),
        );
        break;
      case "tool_execution_end":
        this.projection.endToolCall(event.toolCallId, {
          isError: event.isError,
          result: event.result,
          durationMs: event.durationMs,
        });
        break;
      case "agent_settled": {
        if (this.turnSettled) break;
        this.turnSettled = true;
        const aborted = event.aborted === true;
        if (this.session) this.syncUsage(this.session);
        this.projection.finishTurn({
          outcome: aborted ? "completedInterrupted" : "completedSuccess",
        });
        this.updateRecord({
          phase: aborted ? "completedInterrupted" : "completedSuccess",
          lastOutcome: aborted ? "interrupted" : "completed",
          lastAssistantPreview: previewText(this.session?.getLastAssistantText() ?? ""),
        });
        this.drainQueue();
        break;
      }
      case "session_info_changed": {
        if (event.name) {
          this.projection.setTitle(event.name, "generated");
          this.updateRecord({ title: event.name, titleSource: "generated" });
        }
        break;
      }
      case "thinking_level_changed": {
        this.projection.setThought(event.level);
        break;
      }
      case "auto_retry_start":
        log.info("pi auto retry", { attempt: event.attempt, maxAttempts: event.maxAttempts });
        break;
      case "auto_retry_end":
        if (!event.success) log.warn("pi auto retry exhausted", { error: event.finalError });
        break;
      default:
        break;
    }
  }

  private failTurn(message: string): void {
    if (this.turnSettled) return;
    this.turnSettled = true;
    this.projection.finishTurn({
      outcome: "error",
      error: { code: "pi.turn_failed", message },
    });
    this.updateRecord({ phase: "error", lastOutcome: "error" });
    this.drainQueue();
  }

  private hydrateFromPiMessages(session: AgentSession): void {
    // setTitle in the constructor already advances seq; guard on rows instead.
    if (this.projection.hasRows) return;
    const messages = session.messages as unknown as StructuralMessage[];
    const turns: Array<{
      userText: string;
      assistantText: string;
      startedAt: number;
      endedAt: number;
    }> = [];
    let current: (typeof turns)[number] | null = null;
    for (const message of messages) {
      if (message.role === "user") {
        if (current) turns.push(current);
        current = {
          userText: extractText(message.content),
          assistantText: "",
          startedAt: message.timestamp ?? nowMs(),
          endedAt: message.timestamp ?? nowMs(),
        };
      } else if (message.role === "assistant" && current) {
        current.assistantText += extractAssistantText(message.content);
        current.endedAt = (message.timestamp ?? nowMs()) + (message.usage ? 1 : 0);
      }
    }
    if (current) turns.push(current);
    if (turns.length === 0) return;
    this.projection.hydrateTurns(turns);
    const lastAssistant = turns[turns.length - 1]?.assistantText ?? "";
    this.updateRecord({ lastAssistantPreview: previewText(lastAssistant) });
  }

  private syncModel(session: AgentSession): void {
    const model = session.model;
    if (!model) return;
    this.projection.setModel(String(model.provider), String(model.id), session.thinkingLevel);
  }

  private syncUsage(session: AgentSession): void {
    const stats = session.getSessionStats();
    const context = session.getContextUsage();
    this.projection.setUsage({
      contextWindow: context
        ? {
            usedTokens: context.tokens ?? 0,
            maxTokens: context.contextWindow,
            autoCompactThresholdTokens: null,
          }
        : null,
      cumulative: {
        inputTokens: stats.tokens.input,
        outputTokens: stats.tokens.output,
        cacheReadTokens: stats.tokens.cacheRead,
        cacheWriteTokens: stats.tokens.cacheWrite,
      },
    });
  }

  private updateRecord(patch: Partial<StoredSession>): void {
    Object.assign(this.record, patch, { updatedAt: nowMs() });
    this.onChanged(this.record);
  }
}

function buildTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "New session";
  const normalized = firstLine.replace(/\s+/gu, " ");
  return normalized.length > 80 ? `${normalized.slice(0, 79)}…` : normalized;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part && typeof part === "object" && "text" in part) {
        return String((part as { text?: unknown }).text ?? "");
      }
      return "";
    })
    .join("");
}

function extractAssistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const block = part as StructuralToolCallBlock & { text?: unknown; thinking?: unknown };
      if (block.type === "text") return String(block.text ?? "");
      return "";
    })
    .join("");
}

function extractToolProgressText(partialResult: unknown): string {
  if (!partialResult || typeof partialResult !== "object") return "";
  const record = partialResult as { content?: unknown };
  return extractText(record.content);
}

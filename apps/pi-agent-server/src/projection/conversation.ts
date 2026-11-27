import {
  conversationSnapshotSchema,
  type AssistantTextRow,
  type ConversationDelta,
  type ConversationRow,
  type ConversationSnapshot,
  type InputRouting,
  type PendingInteraction,
  type ReasoningRow,
  type RuntimeModelOption,
  type SessionActionAvailability,
  type SessionConfigState,
  type SessionControl,
  type SessionErrorInfo,
  type SessionMetaState,
  type SessionUsageState,
  type ToolCallRow,
  type TurnHeaderRow,
  type UserInputRow,
} from "@zcode/shared/zcode-protocol-v4";
import { newId, nowMs } from "../util/ids.js";
import { log } from "../util/log.js";

export type ProjectionPhase =
  | "draft"
  | "running"
  | "completedSuccess"
  | "completedInterrupted"
  | "error";

export interface ProjectionLogEntry {
  seq: number;
  deltas: ConversationDelta[];
}

export interface ProjectionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

const ROW_WINDOW = 200;
const LOG_RETENTION = 2000;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function emptyUsage(): SessionUsageState {
  return {
    contextWindow: null,
    cumulative: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  };
}

function emptyConfig(provider = "pi", model = "unknown", thought = "off"): SessionConfigState {
  return {
    provider,
    model,
    thought,
    thoughtLevels: [],
    followupMode: "queue",
    mode: "build",
    planEnabled: false,
    // pi owns model selection; hide ZCode's provider model picker.
    runtimeModelSelection: false,
  };
}

export interface ConversationProjectionOptions {
  sessionId: string;
  logEpoch?: string;
}

/**
 * Minimal, schema-valid V4 conversation projection used by the pi adapter.
 *
 * The ZCode renderer owns no conversation state: it consumes snapshots/deltas.
 * This projection is the pi adapter's authoritative state for one session.
 */
export class ConversationProjection {
  readonly sessionId: string;
  readonly logEpoch: string;

  private rows: ConversationRow[] = [];
  private nextRowId = 1;
  private seq = 0;
  private revision = 0;
  private logEntries: ProjectionLogEntry[] = [];

  private phase: ProjectionPhase = "draft";
  private activeTurnId: string | null = null;
  private activeTurnStartedAt: number | null = null;
  private activeTurnRowId: number | null = null;
  private activeTurnTextRowId: number | null = null;
  private activeReasoningRowId: number | null = null;
  private toolRowIdByCallId = new Map<string, number>();
  private lastError: SessionErrorInfo | null = null;
  private meta: SessionMetaState = { title: "", titleSource: "default" };
  private config: SessionConfigState = emptyConfig();
  private usage: SessionUsageState = emptyUsage();
  private pendingInteractions: PendingInteraction[] = [];
  private listeners = new Set<() => void>();

  constructor(options: ConversationProjectionOptions) {
    this.sessionId = options.sessionId;
    this.logEpoch = options.logEpoch ?? newId("epoch");
  }

  get currentPhase(): ProjectionPhase {
    return this.phase;
  }

  get currentRevision(): number {
    return this.revision;
  }

  get currentSeq(): number {
    return this.seq;
  }

  get hasRows(): boolean {
    return this.rows.length > 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setTitle(title: string, titleSource: SessionMetaState["titleSource"] = "generated"): void {
    if (!title.trim() || (this.meta.title === title && this.meta.titleSource === titleSource))
      return;
    this.meta = { title, titleSource };
    this.emit([{ op: "state.updated", patch: { meta: this.meta } }]);
  }

  setModel(provider: string, model: string, thought = this.config.thought): void {
    if (
      this.config.provider === provider &&
      this.config.model === model &&
      this.config.thought === thought
    ) {
      return;
    }
    // Deliberately no `modelSelection`: pi owns execution selection. The
    // composer keeps its workspace default (valid in ZCode's registry) so the
    // send gate passes; the adapter ignores it and lets pi resolve its model.
    this.config = {
      ...this.config,
      provider,
      model,
      thought,
    };
    this.emit([{ op: "state.updated", patch: { config: this.config } }]);
  }

  setUsage(usage: SessionUsageState): void {
    this.usage = usage;
    this.emit([{ op: "state.updated", patch: { usage } }]);
  }

  /** Force a config frame even when values did not change (command re-ACK). */
  emitConfig(): void {
    this.emit([{ op: "state.updated", patch: { config: this.config } }]);
  }

  setRuntimeModels(models: readonly RuntimeModelOption[]): void {
    const next = models.length > 0 ? [...models] : undefined;
    if (JSON.stringify(this.config.runtimeModels) === JSON.stringify(next)) return;
    this.config = { ...this.config, runtimeModels: next };
    this.emit([{ op: "state.updated", patch: { config: this.config } }]);
  }

  setThought(thought: string): void {
    if (this.config.thought === thought) return;
    this.config = { ...this.config, thought };
    this.emit([{ op: "state.updated", patch: { config: this.config } }]);
  }

  setMode(mode: string): void {
    if (this.config.mode === mode) return;
    this.config = { ...this.config, mode };
    this.emit([{ op: "state.updated", patch: { config: this.config } }]);
  }

  setFollowupMode(mode: "queue" | "guide"): void {
    if (this.config.followupMode === mode) return;
    this.config = { ...this.config, followupMode: mode };
    this.emit([{ op: "state.updated", patch: { config: this.config } }]);
  }

  addPermissionRequest(input: {
    interactionId: string;
    toolCallId: string;
    toolName: string;
    summary: string;
    input: unknown;
  }): void {
    const interaction: PendingInteraction = {
      interactionId: input.interactionId,
      kind: "permission",
      anchorRowId: this.activeTurnRowId,
      createdAt: nowMs(),
      payload: {
        kind: "permission",
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        summary: input.summary,
        detail: input.input,
        options: [
          { optionId: "allow", label: "Allow once", kind: "allowOnce" },
          { optionId: "allow-always", label: "Allow for this session", kind: "allowAlways" },
          { optionId: "deny", label: "Deny", kind: "deny" },
        ],
      },
    };
    this.pendingInteractions = [...this.pendingInteractions, interaction];
    this.emit([
      { op: "state.updated", patch: { pendingInteractions: clone(this.pendingInteractions) } },
    ]);
  }

  removePermissionRequest(interactionId: string): void {
    const next = this.pendingInteractions.filter((item) => item.interactionId !== interactionId);
    if (next.length === this.pendingInteractions.length) return;
    this.pendingInteractions = next;
    this.emit([
      { op: "state.updated", patch: { pendingInteractions: clone(this.pendingInteractions) } },
    ]);
  }

  /**
   * Cold-resume hydration: append already-finished turns without producing live
   * deltas. The first subscriber receives them through the snapshot.
   */
  hydrateTurns(
    turns: ReadonlyArray<{
      userText: string;
      assistantText: string;
      startedAt: number;
      endedAt: number;
    }>,
  ): void {
    if (turns.length === 0) return;
    for (const turn of turns) {
      const turnId = newId("turn");
      const headerBase = this.createRowBase(turnId, turn.startedAt, this.seq + 1);
      const headerRow: TurnHeaderRow = {
        ...headerBase,
        kind: "turnHeader",
        origin: "userInput",
        executionKind: "agent",
        state: "completedSuccess",
        startedAt: turn.startedAt,
        endedAt: turn.endedAt,
        activeMs: Math.max(0, turn.endedAt - turn.startedAt),
        outputTokens: 0,
      };
      this.rows.push(headerRow);

      const userBase = this.createRowBase(turnId, turn.startedAt, this.seq + 1);
      const userRow: UserInputRow = {
        ...userBase,
        kind: "userInput",
        origin: "realUser",
        text: turn.userText,
      };
      this.rows.push(userRow);

      if (turn.assistantText.trim()) {
        const assistantBase = this.createRowBase(turnId, turn.endedAt, this.seq + 1);
        const assistantRow: AssistantTextRow = {
          ...assistantBase,
          kind: "assistantText",
          text: turn.assistantText,
          state: "complete",
        };
        this.rows.push(assistantRow);
      }
    }
    this.seq += 1;
    this.revision += 1;
    this.phase = "completedSuccess";
    for (const listener of this.listeners) listener();
  }

  addUsage(delta: Partial<ProjectionUsageTotals>): void {
    const cumulative = this.usage.cumulative;
    this.usage = {
      ...this.usage,
      cumulative: {
        inputTokens: cumulative.inputTokens + (delta.inputTokens ?? 0),
        outputTokens: cumulative.outputTokens + (delta.outputTokens ?? 0),
        cacheReadTokens: cumulative.cacheReadTokens + (delta.cacheReadTokens ?? 0),
        cacheWriteTokens: cumulative.cacheWriteTokens + (delta.cacheWriteTokens ?? 0),
      },
    };
    this.emit([{ op: "state.updated", patch: { usage: this.usage } }]);
  }

  beginTurn(input: {
    text: string;
    sourceCommandId: string;
    clientId: string;
    inputOrigin?: "desktop" | "mobile";
  }): { turnId: string; rowId: number } {
    if (this.activeTurnId) {
      throw new Error("cannot begin a turn while another turn is running");
    }
    const startedAt = nowMs();
    const turnId = newId("turn");
    this.phase = "running";
    this.activeTurnId = turnId;
    this.activeTurnStartedAt = startedAt;
    this.activeTurnTextRowId = null;
    this.activeReasoningRowId = null;
    this.lastError = null;

    const header = this.createRowBase(turnId, startedAt, this.seq + 1);
    const headerRow: TurnHeaderRow = {
      ...header,
      kind: "turnHeader",
      origin: "userInput",
      executionKind: "agent",
      sourceCommandId: input.sourceCommandId,
      state: "running",
      startedAt,
      activeMs: 0,
      outputTokens: 0,
    };
    this.activeTurnRowId = headerRow.rowId;
    this.rows.push(headerRow);

    const userBase = this.createRowBase(turnId, startedAt, this.seq + 1);
    const userRow: UserInputRow = {
      ...userBase,
      kind: "userInput",
      origin: "realUser",
      inputOrigin: input.inputOrigin,
      text: input.text,
      sourceCommandId: input.sourceCommandId,
      clientId: input.clientId,
    };
    this.rows.push(userRow);

    this.emit([
      { op: "row.appended", row: clone(headerRow) },
      { op: "row.appended", row: clone(userRow) },
      { op: "state.updated", patch: this.controlPatch() },
    ]);
    return { turnId, rowId: headerRow.rowId };
  }

  appendAssistantText(delta: string, assistantResponseId?: string): void {
    if (!delta) return;
    if (!this.activeTurnId) return;
    let row = this.activeTurnTextRowId
      ? this.findRow<AssistantTextRow>(this.activeTurnTextRowId)
      : undefined;
    if (!row) {
      const created = this.createRowBase(this.activeTurnId, nowMs(), this.seq + 1);
      row = {
        ...created,
        kind: "assistantText",
        assistantResponseId,
        text: "",
        state: "streaming",
      };
      this.activeTurnTextRowId = row.rowId;
      this.rows.push(row);
      this.emit([{ op: "row.appended", row: clone(row) }]);
    }
    row.text += delta;
    this.emit([{ op: "row.delta", rowId: row.rowId, path: "text", append: delta }]);
  }

  appendReasoning(delta: string, assistantResponseId?: string): void {
    if (!delta) return;
    if (!this.activeTurnId) return;
    let row = this.activeReasoningRowId
      ? this.findRow<ReasoningRow>(this.activeReasoningRowId)
      : undefined;
    if (!row) {
      const created = this.createRowBase(this.activeTurnId, nowMs(), this.seq + 1);
      row = {
        ...created,
        kind: "reasoning",
        assistantResponseId,
        text: "",
        state: "streaming",
      };
      this.activeReasoningRowId = row.rowId;
      this.rows.push(row);
      this.emit([{ op: "row.appended", row: clone(row) }]);
    }
    row.text += delta;
    this.emit([{ op: "row.delta", rowId: row.rowId, path: "text", append: delta }]);
  }

  finishAssistantMessage(fullText: string, assistantResponseId?: string): void {
    if (!this.activeTurnId) return;
    let row = this.activeTurnTextRowId
      ? this.findRow<AssistantTextRow>(this.activeTurnTextRowId)
      : undefined;
    if (!row) {
      if (!fullText) return;
      const created = this.createRowBase(this.activeTurnId, nowMs(), this.seq + 1);
      row = {
        ...created,
        kind: "assistantText",
        assistantResponseId,
        text: fullText,
        state: "complete",
      };
      this.activeTurnTextRowId = row.rowId;
      this.rows.push(row);
    } else {
      if (fullText.length > row.text.length) row.text = fullText;
      row.state = "complete";
    }
    this.emit([{ op: "row.upserted", row: clone(row) }]);
  }

  finishReasoning(): void {
    if (!this.activeReasoningRowId) return;
    const row = this.findRow<ReasoningRow>(this.activeReasoningRowId);
    if (!row || row.state !== "streaming") return;
    row.state = "complete";
    this.emit([{ op: "row.upserted", row: clone(row) }]);
  }

  /**
   * A tool call ends the current assistant text/reasoning segment. The next
   * model response must create new rows instead of appending across the tool
   * boundary (turn_header -> text -> tool -> text -> tool -> text).
   */
  closeAssistantSegment(): void {
    if (this.activeTurnTextRowId) {
      const row = this.findRow<AssistantTextRow>(this.activeTurnTextRowId);
      if (row && row.state === "streaming") {
        row.state = "complete";
        this.emit([{ op: "row.upserted", row: clone(row) }]);
      }
      this.activeTurnTextRowId = null;
    }
    if (this.activeReasoningRowId) {
      const row = this.findRow<ReasoningRow>(this.activeReasoningRowId);
      if (row && row.state === "streaming") {
        row.state = "complete";
        this.emit([{ op: "row.upserted", row: clone(row) }]);
      }
      this.activeReasoningRowId = null;
    }
  }

  startToolCall(toolCallId: string, toolName: string, args: unknown): number {
    if (!this.activeTurnId) {
      throw new Error("cannot start a tool call outside a turn");
    }
    const startedAt = nowMs();
    const base = this.createRowBase(this.activeTurnId, startedAt, this.seq + 1);
    const row: ToolCallRow = {
      ...base,
      kind: "toolCall",
      toolCallId,
      toolName,
      status: "running",
      inputText: stringifyInput(args),
      input: args,
      startedAt,
    };
    this.rows.push(row);
    this.toolRowIdByCallId.set(toolCallId, row.rowId);
    this.emit([{ op: "row.appended", row: clone(row) }]);
    return row.rowId;
  }

  updateToolCallProgress(toolCallId: string, message: string): void {
    const row = this.toolRow(toolCallId);
    if (!row) return;
    row.progress = {
      message: message.slice(0, 200),
      updatedAt: nowMs(),
    };
    this.emit([{ op: "row.upserted", row: clone(row) }]);
  }

  endToolCall(
    toolCallId: string,
    options: {
      isError: boolean;
      result: unknown;
      durationMs?: number;
    },
  ): void {
    const row = this.toolRow(toolCallId);
    if (!row) return;
    row.status = options.isError ? "error" : "success";
    row.endedAt = nowMs();
    const text = toolResultText(options.result);
    row.output = { text };
    if (options.isError) {
      row.error = { code: "tool_error", message: text || "Tool execution failed" };
    } else {
      delete row.error;
    }
    delete row.progress;
    this.emit([{ op: "row.upserted", row: clone(row) }]);
  }

  finishTurn(options: {
    outcome: "completedSuccess" | "completedInterrupted" | "error";
    error?: { code: string; message: string };
    outputTokens?: number;
  }): void {
    if (!this.activeTurnId) {
      this.phase = options.outcome === "error" ? "error" : options.outcome;
      return;
    }
    const header = this.activeTurnRowId
      ? this.findRow<TurnHeaderRow>(this.activeTurnRowId)
      : undefined;
    const endedAt = nowMs();

    if (header) {
      header.state =
        options.outcome === "completedSuccess"
          ? "completedSuccess"
          : options.outcome === "completedInterrupted"
            ? "completedInterrupted"
            : "failed";
      header.endedAt = endedAt;
      header.activeMs = Math.max(0, endedAt - header.startedAt);
      header.outputTokens = options.outputTokens ?? header.outputTokens ?? 0;
    }

    if (this.activeTurnTextRowId) {
      const textRow = this.findRow<AssistantTextRow>(this.activeTurnTextRowId);
      if (textRow && textRow.state === "streaming") {
        textRow.state = options.outcome === "error" ? "failed" : "complete";
        this.emit([{ op: "row.upserted", row: clone(textRow) }]);
      }
    }
    if (this.activeReasoningRowId) {
      this.finishReasoning();
    }

    if (options.outcome === "error") {
      const error = options.error ?? { code: "pi.turn_failed", message: "Turn failed" };
      this.lastError = {
        code: error.code,
        message: error.message,
        recoverable: false,
        at: endedAt,
        source: "runtime",
      };
    }

    this.phase = options.outcome;
    this.activeTurnId = null;
    this.activeTurnStartedAt = null;
    this.activeTurnRowId = null;
    this.activeTurnTextRowId = null;
    this.activeReasoningRowId = null;

    const deltas: ConversationDelta[] = [];
    if (header) deltas.push({ op: "row.upserted", row: clone(header) });
    deltas.push({ op: "state.updated", patch: this.controlPatch() });
    this.emit(deltas);
  }

  getSnapshot(): ConversationSnapshot {
    const control = this.control();
    const availability = this.availability();
    const inputRouting = this.inputRouting();
    const window = this.rows.slice(-ROW_WINDOW).map((row) => clone(row));
    const snapshot: ConversationSnapshot = {
      protocolVersion: 1,
      sessionId: this.sessionId,
      logEpoch: this.logEpoch,
      seq: this.seq,
      revision: this.revision,
      control,
      availability,
      inputRouting,
      meta: this.meta,
      config: this.config,
      modelTransition: null,
      usage: this.usage,
      queue: { items: [], autoDrain: true },
      pendingInteractions: clone(this.pendingInteractions),
      pendingCommands: [],
      backgroundWorks: [],
      completedActivityCount: 0,
      goal: null,
      plan: null,
      workspaceHookAdmission: null,
      rows: {
        window,
        totalCount: this.rows.length,
        firstRowId: this.rows[0]?.rowId ?? null,
      },
    };
    if (process.env.PI_AGENT_STRICT === "1") {
      const parsed = conversationSnapshotSchema.safeParse(snapshot);
      if (!parsed.success) {
        log.error("conversation snapshot failed schema validation", {
          issues: parsed.error.issues.slice(0, 12),
        });
        throw new Error("conversation snapshot failed schema validation");
      }
    }
    return snapshot;
  }

  getLogEntryAfter(seq: number): ProjectionLogEntry[] {
    return this.logEntries.filter((entry) => entry.seq > seq).map((entry) => clone(entry));
  }

  getOldestLogSeq(): number {
    return this.logEntries[0]?.seq ?? this.seq;
  }

  getRowsRange(
    beforeRowId: number | undefined,
    limit: number,
  ): {
    rows: ConversationRow[];
    hasMore: boolean;
  } {
    const eligible = beforeRowId ? this.rows.filter((row) => row.rowId < beforeRowId) : this.rows;
    const start = Math.max(0, eligible.length - limit);
    const rows = eligible.slice(start).map((row) => clone(row));
    return { rows, hasMore: start > 0 };
  }

  private toolRow(toolCallId: string): ToolCallRow | undefined {
    const rowId = this.toolRowIdByCallId.get(toolCallId);
    return rowId ? this.findRow<ToolCallRow>(rowId) : undefined;
  }

  private findRow<T extends ConversationRow>(rowId: number): T | undefined {
    return this.rows.find((row) => row.rowId === rowId) as T | undefined;
  }

  private createRowBase(turnId: string, createdAt: number, createdAtSeq: number) {
    const rowId = this.nextRowId++;
    return {
      rowId,
      turnId,
      entityId: `pi:${turnId}:${rowId}`,
      productTurnId: turnId,
      visibility: "visible" as const,
      createdAt,
      createdAtSeq,
    };
  }

  private emit(deltas: ConversationDelta[]): void {
    if (deltas.length === 0) return;
    this.seq += 1;
    this.revision += 1;
    this.logEntries.push({ seq: this.seq, deltas: clone(deltas) });
    while (this.logEntries.length > LOG_RETENTION) this.logEntries.shift();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        log.warn("projection listener failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private control(): SessionControl {
    const running = this.phase === "running";
    return {
      phase: this.phase,
      sessionEnded: this.phase === "completedSuccess" || this.phase === "completedInterrupted",
      canStop: running,
      stopState: running ? "stoppable" : "idle",
      stopTargetKind: running ? "assistant" : "unknown",
      activeWorks:
        running && this.activeTurnStartedAt !== null
          ? [{ kind: "primaryTurn", startedAt: this.activeTurnStartedAt }]
          : [],
      lastError: this.lastError,
      apiRetry: null,
    };
  }

  private availability(): SessionActionAvailability {
    const allow = { allowed: true as const };
    const deny = (reasonCode: string) => ({ allowed: false as const, reasonCode });
    return {
      fork: deny("pi.unsupported.fork"),
      compact: allow,
      switchModelConfig: allow,
      setFollowupMode: allow,
      queueEdit: allow,
      sendQueuedNow: deny("pi.unsupported.queue"),
      pauseGoal: deny("pi.unsupported.goal"),
      resumeGoal: deny("pi.unsupported.goal"),
      rewindFiles: deny("pi.unsupported.rewind"),
    };
  }

  private inputRouting(): InputRouting {
    if (this.phase === "running") return { mode: "enqueue" };
    if (this.phase === "error") return { mode: "startNow" };
    return { mode: "startNow" };
  }

  private controlPatch(): {
    control: SessionControl;
    availability: SessionActionAvailability;
    inputRouting: InputRouting;
  } {
    return {
      control: this.control(),
      availability: this.availability(),
      inputRouting: this.inputRouting(),
    };
  }
}

function stringifyInput(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toolResultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    const record = result as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      const texts = content
        .map((part) => {
          if (part && typeof part === "object" && "text" in part) {
            return String((part as { text?: unknown }).text ?? "");
          }
          return "";
        })
        .filter(Boolean);
      if (texts.length > 0) return texts.join("\n");
    }
    if (typeof record.text === "string") return record.text;
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

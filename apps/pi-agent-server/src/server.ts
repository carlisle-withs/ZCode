import type { Readable, Writable } from "node:stream";
import {
  sessionLifecycleResultSchema,
  sessionLifecycleSnapshotSchema,
  zcodeMcpListResultSchema,
  zcodePluginsListResultSchema,
  zcodePluginsOverviewResultSchema,
  zcodeProcessChildProcessesResultSchema,
  zcodeProtocolMethods,
  zcodeProviderRefreshRegistryResultSchema,
  zcodeProviderUpdateAccountConfigResultSchema,
  zcodeRuntimeCapabilitiesSchema,
  zcodeSessionCloseResultSchema,
  zcodeSessionCompactResultSchema,
  zcodeSessionCreateParamsSchema,
  zcodeSessionEventsResultSchema,
  zcodeSessionListParamsSchema,
  zcodeSessionListResultSchema,
  zcodeSessionMessagesResultSchema,
  zcodeSessionReadParamsSchema,
  zcodeSessionResumeParamsSchema,
  zcodeSessionSetModeParamsSchema,
  zcodeSessionReadReplyLanguageResultSchema,
  zcodeSessionSetModelParamsSchema,
  zcodeSessionSetThoughtLevelParamsSchema,
  zcodeSessionSubagentsResultSchema,
  zcodeSessionSubscribeParamsSchema,
  zcodeSessionSubscribeResultSchema,
  zcodeSkillsReferenceCatalogResultSchema,
  zcodeWorkspacePresentationSchema,
} from "@zcode/shared";
import {
  V4_METHODS,
  sessionsIndexReconcileResultSchema,
  v4ConnectionFlowResultSchema,
  v4ConversationPlansResultSchema,
  v4ConversationRowsRangeResultSchema,
  v4ConversationUsageResultSchema,
  v4UsageStatsResultSchema,
  type CommandAck,
  type WorkspaceConfigState,
} from "@zcode/shared/zcode-protocol-v4";
import { NdjsonConnection, type JsonRpcId, type JsonRpcOutgoing } from "./protocol/connection.js";
import { PiRuntimeManager, workspaceTarget, type WorkspaceInput } from "./runtime/manager.js";
import type { PiSession } from "./runtime/piSession.js";
import { ConversationTopic } from "./v4/conversationTopic.js";
import { SessionsIndexBroker } from "./v4/sessionsIndex.js";
import {
  asBase,
  asRecord,
  asString,
  asWorkspace,
  emptyUsageStats,
  legacySnapshot,
  sessionInfo,
  workspaceRef,
} from "./server/legacy.js";
import { handleV4Command } from "./server/commands.js";
import {
  buildWorkspaceConfigState,
  loadPiModels,
  resolveDefaultThinkingLevel,
  resolveSupportedThinkingLevels,
  type CurrentModelConfig,
} from "./server/modelCatalog.js";
import { OutboundFrames } from "./server/outbound.js";
import { newId } from "./util/ids.js";
import { log } from "./util/log.js";

interface JsonRpcLikeMessage {
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

interface RequestContext {
  id: JsonRpcId;
  method: string;
  params: unknown;
}

class MethodError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "MethodError";
  }
}

export class PiZCodeServer {
  private readonly manager = new PiRuntimeManager();
  private readonly indexBroker = new SessionsIndexBroker((frame) => this.outbound.index(frame));
  private readonly topics = new Map<string, ConversationTopic>();
  private readonly commandAcks = new Map<string, CommandAck>();
  private readonly outbound = new OutboundFrames((message) => this.send(message));
  private connection: NdjsonConnection | null = null;
  private closed = false;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
  ) {
    this.manager.setIndexBroker(this.indexBroker);
  }

  async start(): Promise<void> {
    await this.manager.initialize();
    this.connection = new NdjsonConnection(this.input, this.output, {
      onMessage: (message) => this.onMessage(message),
      onClose: () => this.dispose(),
    });
    // The Host's ZCodeStorageStartupGate waits for the first startup/storageState
    // frame when the command declares supportsStorageStartup. pi has no SQLite
    // session database, so report a ready state immediately after opening the
    // transport (the Host's separate --prepare-storage handshake already ran).
    this.outbound.storageStartup();
    log.info("pi agent server ready", { pid: process.pid });
  }

  private onMessage(message: JsonRpcLikeMessage): void {
    if (message.id === undefined || message.id === null) {
      // Notifications are fire-and-forget for this adapter.
      return;
    }
    void this.handleRequest({
      id: message.id,
      method: message.method,
      params: message.params,
    });
  }

  private async handleRequest(request: RequestContext): Promise<void> {
    try {
      const result = await this.dispatch(request);
      this.send({ id: request.id, result: result ?? {} });
    } catch (error) {
      if (error instanceof MethodError) {
        this.send({
          id: request.id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data === undefined ? {} : { data: error.data }),
          },
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      log.error("request failed", { method: request.method, error: message });
      this.send({ id: request.id, error: { code: -32603, message } });
    }
  }

  private async dispatch(request: RequestContext): Promise<unknown> {
    const { method } = request;
    if (method === zcodeProtocolMethods.runtimeCapabilities) {
      return zcodeRuntimeCapabilitiesSchema.parse({
        // The adapter intentionally advertises only what it can honor. Turning
        // unsupported capabilities off keeps the desktop from exposing UI entries
        // whose fields this adapter would silently drop.
        worktreeCwd: false,
        extensionInputSource: false,
        conversationQuoteComment: false,
        sessionDirectorySource: false,
        sessionWorkspaceRouting: true,
        sessionLifecycleWorkspace: true,
        residentRowsRange: true,
        historyFirst: false,
        independentPlanState: false,
        genUiContext: false,
        pluginDiscoveryUi: false,
      });
    }

    if (method === zcodeProtocolMethods.sessionLifecycleGetState) {
      const params = asRecord(request.params);
      const sessionId = asString(params.sessionId);
      const session = this.manager.getRecord(sessionId);
      return sessionLifecycleSnapshotSchema.parse({
        sessionId,
        state: session ? "ready" : "unloaded",
        generation: 0,
        revision: this.manager.getSession(sessionId)?.projection.currentRevision ?? 0,
        lastError: null,
      });
    }
    if (method === zcodeProtocolMethods.sessionLifecycleEnsureReady) {
      const params = asRecord(request.params);
      const sessionId = asString(params.sessionId);
      const workspace = asWorkspace(params.workspace) ?? this.defaultWorkspace();
      this.ensureSession(sessionId, workspace);
      return sessionLifecycleResultSchema.parse({ completed: true });
    }
    if (method === zcodeProtocolMethods.sessionLifecycleStop) {
      const session = this.manager.getSession(asString(asRecord(request.params).sessionId));
      if (session) {
        this.disposeConversationTopic(session.record.sessionId);
        this.manager.closeRuntime(session.record.sessionId);
      }
      return sessionLifecycleResultSchema.parse({ completed: true });
    }
    if (method === zcodeProtocolMethods.sessionLifecycleRestart) {
      const params = asRecord(request.params);
      const sessionId = asString(params.sessionId);
      const record = this.manager.getRecord(sessionId);
      this.disposeConversationTopic(sessionId);
      this.manager.closeRuntime(sessionId);
      if (record) {
        this.manager.resumeSession({
          sessionId,
          ...(params.workspace ? { workspace: asWorkspace(params.workspace) } : {}),
        });
      }
      return sessionLifecycleResultSchema.parse({ completed: true });
    }

    if (method === zcodeProtocolMethods.sessionList) {
      const params = zcodeSessionListParamsSchema.parse(request.params ?? {});
      const requestedWorkspace = params.workspace ? asWorkspace(params.workspace) : undefined;
      const workspaceKey = requestedWorkspace
        ? workspaceTarget(requestedWorkspace).workspaceKey
        : undefined;
      const sessions = this.manager.list(workspaceKey);
      const filtered = params.sessionIds
        ? sessions.filter((session) => params.sessionIds?.includes(session.sessionId))
        : sessions;
      // 远端 Host 用自己注入的 workspace ref 校验会话归属；adapter 的会话记录可能来自
      // cwd/identity 的等价但不同写法，这里以请求方的 workspace 为准回填，避免
      // project.session-lineage-invalid 把可打开的会话误判成不属于项目。
      const requestedRef = requestedWorkspace ? workspaceRef(requestedWorkspace) : undefined;
      return zcodeSessionListResultSchema.parse({
        sessions: filtered
          .slice(0, params.limit ?? 100)
          .map((session) =>
            requestedRef
              ? { ...sessionInfo(session), workspace: requestedRef }
              : sessionInfo(session),
          ),
      });
    }

    if (method === zcodeProtocolMethods.sessionCreate) {
      const params = zcodeSessionCreateParamsSchema.parse(request.params);
      const workspace = asWorkspace(params.workspace);
      if (!workspace) throw new MethodError(-32602, "workspace is required");
      const existing = params.sessionId ? this.manager.getRecord(params.sessionId) : undefined;
      const session =
        existing && params.sessionId
          ? this.ensureSession(params.sessionId, workspace)
          : this.manager.createSession({
              ...(params.sessionId ? { sessionId: params.sessionId } : {}),
              workspace,
            });
      return legacySnapshot(session);
    }

    if (method === zcodeProtocolMethods.sessionResume) {
      const params = zcodeSessionResumeParamsSchema.parse(request.params);
      const workspace = asWorkspace(params.workspace) ?? this.defaultWorkspace();
      const session = this.ensureSession(params.sessionId, workspace);
      await session.ensureHydrated();
      return legacySnapshot(session);
    }

    if (method === zcodeProtocolMethods.sessionRead) {
      const params = zcodeSessionReadParamsSchema.parse(request.params);
      const workspace =
        asWorkspace((request.params as { workspace?: unknown }).workspace) ??
        this.defaultWorkspace();
      const session = this.ensureSession(params.sessionId, workspace);
      return legacySnapshot(session);
    }

    if (method === zcodeProtocolMethods.sessionMessages) {
      return zcodeSessionMessagesResultSchema.parse({ messages: [] });
    }

    if (method === zcodeProtocolMethods.sessionEvents) {
      return zcodeSessionEventsResultSchema.parse({ events: [] });
    }

    if (method === zcodeProtocolMethods.sessionSubscribe) {
      const params = zcodeSessionSubscribeParamsSchema.parse(request.params);
      const session = this.manager.getRecord(params.sessionId)
        ? this.manager.getSession(params.sessionId)
        : undefined;
      return zcodeSessionSubscribeResultSchema.parse({
        sessionId: params.sessionId,
        eventSeq: session?.projection.currentSeq ?? 0,
        events: [],
      });
    }

    if (method === zcodeProtocolMethods.sessionSubagents) {
      const params = asRecord(request.params);
      const sessionId = asString(params.sessionId);
      return zcodeSessionSubagentsResultSchema.parse({
        revision: this.manager.getSession(sessionId)?.projection.currentRevision ?? 0,
        childSessionIds: [],
        running: [],
        ended: { total: 0, items: [] },
      });
    }

    if (method === zcodeProtocolMethods.sessionReadReplyLanguage) {
      return zcodeSessionReadReplyLanguageResultSchema.parse({ language: null });
    }

    if (method === zcodeProtocolMethods.skillsReferenceCatalog) {
      const params = asRecord(request.params);
      return zcodeSkillsReferenceCatalogResultSchema.parse({
        authority: params.sessionId ? "session" : "workspace",
        skills: [],
      });
    }

    if (method === zcodeProtocolMethods.sessionSetModel) {
      const params = zcodeSessionSetModelParamsSchema.parse(request.params);
      const session = this.requireSession(params.sessionId);
      await session.switchModel(
        params.model.providerId,
        params.model.modelId,
        params.model.options?.reasoningLevel,
      );
      return legacySnapshot(session);
    }

    if (method === zcodeProtocolMethods.sessionSetThoughtLevel) {
      const params = zcodeSessionSetThoughtLevelParamsSchema.parse(request.params);
      const session = this.requireSession(params.sessionId);
      await session.setThoughtLevel(params.thoughtLevel ?? "off");
      return legacySnapshot(session);
    }

    if (method === zcodeProtocolMethods.sessionSetMode) {
      const params = zcodeSessionSetModeParamsSchema.parse(request.params);
      const session = this.requireSession(params.sessionId);
      session.projection.setMode(params.mode);
      return legacySnapshot(session);
    }

    if (method === zcodeProtocolMethods.sessionClose) {
      const params = asRecord(request.params);
      const sessionId = asString(params.sessionId);
      this.disposeConversationTopic(sessionId);
      this.manager.closeRuntime(sessionId);
      return zcodeSessionCloseResultSchema.parse({ closed: true });
    }

    if (method === zcodeProtocolMethods.sessionCompact) {
      const params = asRecord(request.params);
      const session = this.requireSession(asString(params.sessionId));
      await session.compact();
      return zcodeSessionCompactResultSchema.parse({
        response: "",
        snapshot: legacySnapshot(session),
        compact: { state: "accepted" },
      });
    }

    if (method === zcodeProtocolMethods.workspaceReadPresentation) {
      const params = asRecord(request.params);
      const workspace = asWorkspace(params.workspace);
      if (!workspace) throw new MethodError(-32602, "workspace is required");
      return zcodeWorkspacePresentationSchema.parse({
        workspace: workspaceRef(workspace),
        mode: "build",
        slashCommands: [],
      });
    }

    if (method === zcodeProtocolMethods.workspaceUpdateInteractionPreferences) {
      const workspace = asWorkspace(asRecord(request.params).workspace);
      if (!workspace) throw new MethodError(-32602, "workspace is required");
      return {
        workspace: workspaceRef(workspace),
        askUserQuestionAutoResolutionEnabled: true,
        snoozedInteractionCount: 0,
      };
    }
    if (method === zcodeProtocolMethods.workspaceUpdateModelIoPreferences) {
      const params = asRecord(request.params);
      const workspace = asWorkspace(params.workspace);
      if (!workspace) throw new MethodError(-32602, "workspace is required");
      return {
        workspace: workspaceRef(workspace),
        fullRetentionEnabled: true,
        updatedSessionCount: 0,
      };
    }
    if (method === zcodeProtocolMethods.workspaceUpdateOffPeakToolPolicy) {
      const params = asRecord(request.params);
      const workspace = asWorkspace(params.workspace);
      if (!workspace) throw new MethodError(-32602, "workspace is required");
      return { workspace: workspaceRef(workspace), enabled: Boolean(params.enabled) };
    }
    if (method === zcodeProtocolMethods.workspaceUpdateDynamicWorkflowPolicy) {
      const params = asRecord(request.params);
      const workspace = asWorkspace(params.workspace);
      if (!workspace) throw new MethodError(-32602, "workspace is required");
      return {
        workspace: workspaceRef(workspace),
        enabled: Boolean(params.enabled),
        mode: params.mode ?? "alwaysOn",
      };
    }

    if (method === zcodeProtocolMethods.providerRefreshRegistry) {
      return zcodeProviderRefreshRegistryResultSchema.parse({ refreshed: true });
    }
    if (method === zcodeProtocolMethods.providerUpdateAccountConfig) {
      const params = asRecord(request.params);
      return zcodeProviderUpdateAccountConfigResultSchema.parse({
        receivedRevision: String(params.revision ?? "0"),
        providerCount: 0,
        status: "unchanged",
      });
    }

    if (method === zcodeProtocolMethods.mcpList) {
      return zcodeMcpListResultSchema.parse({ statuses: {} });
    }
    if (method === zcodeProtocolMethods.pluginsList) {
      return zcodePluginsListResultSchema.parse({ plugins: [], diagnostics: [] });
    }
    if (method === zcodeProtocolMethods.pluginsOverview) {
      return zcodePluginsOverviewResultSchema.parse({
        marketplaces: [],
        availablePlugins: [],
        installedPlugins: [],
        restorableBuiltins: [],
        diagnostics: [],
        capability: { supported: false, reason: "pi adapter does not host ZCode plugins" },
      });
    }
    if (method === zcodeProtocolMethods.processChildProcesses) {
      return zcodeProcessChildProcessesResultSchema.parse({ processes: [] });
    }

    // ── V4 ──
    if (method === V4_METHODS.connectionFlow) {
      return v4ConnectionFlowResultSchema.parse({});
    }
    if (method === V4_METHODS.conversationSubscribe) {
      return this.handleConversationSubscribe(request.params);
    }
    if (method === V4_METHODS.conversationResync) {
      return this.handleConversationResync(request.params);
    }
    if (method === V4_METHODS.conversationUnsubscribe) {
      this.handleConversationUnsubscribe(request.params);
      return {};
    }
    if (method === V4_METHODS.conversationRowsRange) {
      return this.handleRowsRange(request.params);
    }
    if (method === V4_METHODS.conversationPlans) {
      const session = this.requireSession(asString(asRecord(request.params).sessionId));
      const snapshot = session.getSnapshot();
      return v4ConversationPlansResultSchema.parse({
        plans: [],
        atSeq: snapshot.seq,
        atLogEpoch: snapshot.logEpoch,
      });
    }
    if (method === V4_METHODS.conversationFileChanges) {
      return { files: 0, additions: 0, deletions: 0, items: [] };
    }
    if (method === V4_METHODS.conversationUsage) {
      const session = this.requireSession(asString(asRecord(request.params).sessionId));
      const usage = session.getSnapshot().usage.cumulative;
      const total = usage.inputTokens + usage.outputTokens;
      return v4ConversationUsageResultSchema.parse({
        sessionId: session.record.sessionId,
        totalTokens: total,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: 0,
        cacheCreationTokens: usage.cacheWriteTokens,
        cacheReadTokens: usage.cacheReadTokens,
        modelRequestCount: 0,
        modelErrorCount: 0,
        inputBaselineBySource: {},
      });
    }
    if (method === V4_METHODS.usageStats) {
      const params = asRecord(request.params);
      return v4UsageStatsResultSchema.parse(emptyUsageStats(String(params.range ?? "all")));
    }
    if (method === V4_METHODS.commandsQuery) {
      return this.handleCommandsQuery(request.params);
    }
    if (method === V4_METHODS.command) {
      return handleV4Command({ manager: this.manager, acks: this.commandAcks }, request.params);
    }
    if (method === V4_METHODS.sessionsIndexReconcile) {
      return this.handleSessionsIndexReconcile(request.params);
    }

    throw new MethodError(-32601, `Method not found: ${method}`);
  }

  // ── V4 conversation ──

  private async handleConversationSubscribe(raw: unknown): Promise<unknown> {
    const params = asRecord(raw);
    const topic = asString(params.topic);
    if (topic.startsWith("sessions-index/")) {
      const workspaceKey = topic.slice("sessions-index/".length);
      this.indexBroker.replaceWorkspaceSessions(workspaceKey, this.manager.list(workspaceKey));
      const { ack, initialFrame } = this.indexBroker.subscribe(workspaceKey, {
        connectionId: asString(params.connectionId),
        ...(asBase(params.base) ? { base: asBase(params.base) } : {}),
      });
      if (initialFrame) this.outbound.index(initialFrame);
      return { ack };
    }
    if (topic.startsWith("workspace-config/")) {
      const workspaceId = topic.slice("workspace-config/".length);
      const logEpoch = newId("config-epoch");
      const subscriptionId = newId("config-sub");
      // Hydrate the most recent session so currentValue reflects the model the
      // session actually uses instead of defaulting to the first catalog entry.
      const latest = this.manager.list(workspaceId)[0];
      if (latest) {
        const session = this.manager.getSession(latest.sessionId);
        if (session) await session.ensureHydrated();
      }
      const config = await this.workspaceConfigState();
      this.outbound.workspaceConfig({
        topic,
        subscriptionId,
        fromSeq: 0,
        toSeq: 1,
        sentAt: Date.now(),
        payload: {
          kind: "snapshot",
          snapshot: {
            protocolVersion: 1,
            workspaceId,
            logEpoch,
            config,
          },
        },
      });
      return { ack: { subscriptionId, mode: "snapshot", logEpoch } };
    }
    if (!topic.startsWith("conversation/")) {
      throw new MethodError(-32602, `unsupported topic: ${topic}`);
    }
    const sessionId = topic.slice("conversation/".length);
    const workspace = asWorkspace(params.workspace) ?? this.defaultWorkspace();
    const session = this.ensureSession(sessionId, workspace);
    await session.ensureHydrated();
    const models = await loadPiModels();
    session.projection.setRuntimeModels(
      models.map((model) => {
        const levels = resolveSupportedThinkingLevels(model);
        return {
          providerId: String(model.provider),
          modelId: String(model.id),
          name: model.name || String(model.id),
          ...(levels.length > 0
            ? { levels, defaultLevel: resolveDefaultThinkingLevel(levels) }
            : {}),
        };
      }),
    );
    const conversation = this.conversationTopic(session);
    const { ack } = conversation.subscribe({
      connectionId: asString(params.connectionId),
      ...(asBase(params.base) ? { base: asBase(params.base) } : {}),
      deliveryProfile: params.clientMode === "desktop-continuous" ? "continuous" : "replayable",
    });
    return { ack };
  }

  private handleConversationResync(raw: unknown): unknown {
    const params = asRecord(raw);
    const topic = asString(params.topic);
    const subscriptionId = asString(params.subscriptionId);
    if (topic.startsWith("sessions-index/")) {
      return {
        ack: {
          subscriptionId,
          mode: "snapshot",
          logEpoch: newId("index-epoch"),
        },
      };
    }
    const sessionId = topic.startsWith("conversation/") ? topic.slice("conversation/".length) : "";
    const session = this.requireSession(sessionId);
    const conversation = this.conversationTopic(session);
    const ack = conversation.resync(
      subscriptionId,
      asBase(params.base) ?? null,
      Boolean(params.forceSnapshot),
    );
    if (!ack) throw new MethodError(-32602, "subscription not found");
    return { ack };
  }

  private handleConversationUnsubscribe(raw: unknown): void {
    const params = asRecord(raw);
    const topic = asString(params.topic);
    const subscriptionId = asString(params.subscriptionId);
    if (topic.startsWith("sessions-index/")) {
      const workspaceKey = topic.slice("sessions-index/".length);
      this.indexBroker.unsubscribe(workspaceKey, subscriptionId);
      return;
    }
    if (topic.startsWith("conversation/")) {
      const sessionId = topic.slice("conversation/".length);
      this.topics.get(sessionId)?.unsubscribe(subscriptionId, asString(params.connectionId));
    }
  }

  private handleRowsRange(raw: unknown): unknown {
    const params = asRecord(raw);
    const session = this.requireSession(asString(params.sessionId));
    const snapshot = session.getSnapshot();
    const limit = Math.max(1, Math.min(Number(params.limit ?? 100), 200));
    const { rows, hasMore } = session.projection.getRowsRange(
      typeof params.beforeRowId === "number" ? params.beforeRowId : undefined,
      limit,
    );
    return v4ConversationRowsRangeResultSchema.parse({
      rows,
      atSeq: snapshot.seq,
      atRevision: snapshot.revision,
      atLogEpoch: snapshot.logEpoch,
      hasMore,
    });
  }

  private handleCommandsQuery(raw: unknown): unknown {
    const params = asRecord(raw);
    const commands = Array.isArray(params.commands) ? params.commands : [];
    const results = commands.map((entry) => {
      const record = asRecord(entry);
      const key = {
        sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
        commandId: asString(record.commandId),
      };
      const ack = this.commandAcks.get(key.commandId);
      return { key, result: ack ?? ("unknown" as const) };
    });
    return {
      results,
      ...(params.clock === true
        ? { clock: { instanceId: "pi-agent", receivedAt: Date.now(), sentAt: Date.now() } }
        : {}),
    };
  }

  private handleSessionsIndexReconcile(raw: unknown): unknown {
    const params = asRecord(raw);
    const workspaceId = asString(params.workspaceId);
    const sessionIds = Array.isArray(params.sessionIds)
      ? params.sessionIds.map((id) => asString(id))
      : [];
    const sessions = sessionIds.map((sessionId) => {
      const record = this.manager.getRecord(sessionId);
      if (!record || record.workspaceKey !== workspaceId) {
        return { sessionId, exists: false as const, deleted: false as const };
      }
      return {
        sessionId,
        exists: true as const,
        deleted: false,
        title: record.title || "New session",
        titleSource: record.titleSource,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...(record.lastOutcome ? { lastOutcome: record.lastOutcome } : {}),
      };
    });
    return sessionsIndexReconcileResultSchema.parse({ sessions });
  }

  // ── V4 commands ──

  // ── sessions / projection helpers ──

  private ensureSession(sessionId: string, workspace: WorkspaceInput): PiSession {
    const existing = this.manager.getRecord(sessionId);
    if (existing) {
      return (
        this.manager.getSession(sessionId) ?? this.manager.resumeSession({ sessionId, workspace })!
      );
    }
    return this.manager.createSession({ sessionId, workspace });
  }

  private requireSession(sessionId: string | null | undefined): PiSession {
    if (!sessionId) throw new MethodError(-32602, "sessionId is required");
    const session = this.manager.getSession(sessionId);
    if (!session) throw new MethodError(-32004, `session not found: ${sessionId}`);
    return session;
  }

  private disposeConversationTopic(sessionId: string): void {
    const topic = this.topics.get(sessionId);
    if (!topic) return;
    topic.dispose();
    this.topics.delete(sessionId);
  }

  private conversationTopic(session: PiSession): ConversationTopic {
    let topic = this.topics.get(session.record.sessionId);
    // A runtime restart replaces the PiSession (and its projection) while the
    // sessionId stays stable. Never serve subscribers from the stale topic.
    if (topic && topic.projection !== session.projection) {
      topic.dispose();
      this.topics.delete(session.record.sessionId);
      topic = undefined;
    }
    if (!topic) {
      topic = new ConversationTopic({
        sessionId: session.record.sessionId,
        projection: session.projection,
        sendFrame: (frame, deliveryKind) => this.outbound.conversation(frame, deliveryKind),
      });
      this.topics.set(session.record.sessionId, topic);
    }
    return topic;
  }

  private defaultWorkspace(): WorkspaceInput {
    return { workspacePath: process.cwd() };
  }

  private async workspaceConfigState(): Promise<WorkspaceConfigState> {
    const models = await loadPiModels();
    return buildWorkspaceConfigState(models, this.currentModelConfig());
  }

  private currentModelConfig(): CurrentModelConfig | null {
    for (const session of this.manager.sessions.values()) {
      const config = session.getSnapshot().config;
      if (config.provider === "pi" && config.model === "unknown") continue;
      return { provider: config.provider, model: config.model, thought: config.thought };
    }
    return null;
  }

  private send(message: JsonRpcOutgoing): void {
    this.connection?.send(message);
  }

  shutdown(): void {
    this.dispose();
  }

  private dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const topic of this.topics.values()) topic.dispose();
    this.topics.clear();
    this.manager.dispose();
    log.info("pi agent server closed");
  }
}

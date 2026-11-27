import {
  zcodeSessionStateSnapshotSchema,
  type ZCodeSessionInfo,
  type ZCodeSessionStateSnapshot,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import { workspaceTarget, type WorkspaceInput } from "../runtime/manager.js";
import type { PiSession } from "../runtime/piSession.js";
import type { StoredSession, StoredSessionPhase } from "../store/sessionStore.js";

export function workspaceRef(workspace: WorkspaceInput): ZCodeWorkspaceRef {
  const target = workspaceTarget(workspace);
  return {
    workspacePath: target.workspacePath,
    workspaceKey: target.workspaceKey,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };
}

export function sessionInfo(record: StoredSession): ZCodeSessionInfo {
  return {
    sessionId: record.sessionId,
    workspace: workspaceRef(record),
    sessionKind: "interactive",
    title: record.title || "New session",
    titleSource: legacyTitleSource(record.titleSource),
    mode: "build",
    status: statusFromPhase(record.phase),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function legacySnapshot(session: PiSession): ZCodeSessionStateSnapshot {
  const snapshot = session.getSnapshot();
  const record = session.record;
  const context = snapshot.usage.contextWindow;
  const model =
    snapshot.config.provider !== "pi" || snapshot.config.model !== "unknown"
      ? {
          providerId: snapshot.config.provider,
          modelId: snapshot.config.model,
        }
      : undefined;
  return zcodeSessionStateSnapshotSchema.parse({
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId: record.sessionId,
      workspace: workspaceRef(record),
      sessionKind: "interactive",
      title: record.title || "New session",
      titleSource: legacyTitleSource(record.titleSource),
      mode: "build",
      status: statusFromPhase(record.phase),
      ...(model ? { model } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    },
    settings: {
      model: {
        ...(model ? { current: model } : {}),
        // The composer checks the current selection against this list. pi models
        // are resolved lazily from ~/.pi, so advertise the active one here.
        available: model
          ? [
              { level: undefined, label: model.modelId },
              { level: "low", label: `${model.modelId} (low)` },
              { level: "medium", label: `${model.modelId} (medium)` },
              { level: "high", label: `${model.modelId} (high)` },
            ].map(({ level, label }) => ({
              ref: {
                providerId: model.providerId,
                modelId: model.modelId,
                ...(level ? { options: { reasoningLevel: level } } : {}),
              },
              label,
              providerLabel: model.providerId,
              properties: {
                inputFormat: {
                  supportsText: true,
                  supportsImage: false,
                  supportsVideo: false,
                  supportsAudio: false,
                  supportsPdf: false,
                },
                outputFormat: { supportsText: true },
              },
            }))
          : [],
      },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    },
    projection: {
      sessionId: record.sessionId,
      status: statusFromPhase(record.phase),
      mode: "build",
      turnCount: snapshot.rows.window.filter((row) => row.kind === "turnHeader").length,
      totalTokenCount:
        snapshot.usage.cumulative.inputTokens + snapshot.usage.cumulative.outputTokens,
      contextUsed: context?.usedTokens ?? 0,
      contextWindow: context?.maxTokens ?? 0,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
      ...(snapshot.control.lastError
        ? {
            lastError: {
              type: "runtime",
              code: snapshot.control.lastError.code,
              message: snapshot.control.lastError.message,
            },
          }
        : {}),
    },
    runtime: {
      eventSeq: snapshot.seq,
      stateRevision: snapshot.revision,
      pendingRequestIds: [],
    },
    messages: [],
    slashCommands: [],
  });
}

export function emptyUsageStats(range: string): unknown {
  const now = Date.now();
  return {
    range: range === "7d" || range === "30d" ? range : "all",
    generatedAt: now,
    timeZone: "UTC",
    source: "agent-db",
    summary: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
      totalSessions: 0,
      totalTurns: 0,
      toolCallCount: 0,
      toolErrorRate: 0,
      modelErrorRate: 0,
      avgTimeToFirstTokenMs: null,
      avgTurnDurationMs: null,
      activeDays: 0,
      currentStreakDays: 0,
      longestSessionMs: 0,
      longestStreakDays: 0,
      peakDayTokens: 0,
      favoriteModel: null,
    },
    heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
    dailyModelUsage: [],
    models: [],
    tools: [],
  };
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asBase(value: unknown): { logEpoch: string; seq: number } | undefined {
  const record = asRecord(value);
  if (typeof record.logEpoch !== "string" || typeof record.seq !== "number") return undefined;
  return { logEpoch: record.logEpoch, seq: record.seq };
}

export function asWorkspace(value: unknown): WorkspaceInput | undefined {
  const record = asRecord(value);
  if (typeof record.workspacePath !== "string" || !record.workspacePath.trim()) return undefined;
  return {
    workspacePath: record.workspacePath,
    ...(typeof record.workspaceIdentity === "string" && record.workspaceIdentity.trim()
      ? { workspaceIdentity: record.workspaceIdentity }
      : {}),
    ...(typeof record.workspaceKey === "string" && record.workspaceKey.trim()
      ? { workspaceKey: record.workspaceKey }
      : {}),
  };
}

export function legacyTitleSource(
  source: "default" | "generated" | "custom",
): "default" | "first_input" | "generated" | "custom" {
  return source === "custom" ? "custom" : source === "generated" ? "generated" : "default";
}

export function statusFromPhase(phase: StoredSessionPhase) {
  switch (phase) {
    case "running":
      return "running" as const;
    case "completedSuccess":
    case "completedInterrupted":
      return "completed" as const;
    case "error":
      return "error" as const;
    default:
      return "idle" as const;
  }
}

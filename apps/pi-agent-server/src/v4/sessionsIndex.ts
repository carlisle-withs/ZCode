import {
  sessionsIndexTopicFrameSchema,
  type SessionsIndexDelta,
  type SessionsIndexSnapshot,
  type SessionsIndexTopicFrame,
  type SessionSummary,
  type SubscribeAck,
} from "@zcode/shared/zcode-protocol-v4";
import type { StoredSession } from "../store/sessionStore.js";
import { newId } from "../util/ids.js";
import { log } from "../util/log.js";

interface Subscriber {
  id: string;
  connectionId: string;
  sentSeq: number;
  timer: NodeJS.Timeout | null;
  closed: boolean;
}

interface WorkspaceState {
  workspaceKey: string;
  logEpoch: string;
  seq: number;
  sessions: Map<string, SessionSummary>;
  removedAt: Map<string, number>;
  subscribers: Map<string, Subscriber>;
  byConnection: Map<string, string>;
}

export type SessionsIndexFrameSink = (frame: SessionsIndexTopicFrame) => void;

/**
 * 只把真正有内容的会话放进任务索引：draft/prewarm 产生的空会话、以及首轮就失败的
 * 会话不应在侧栏留下一条 “New session”。第一轮输入会写入标题/预览，届时再 upsert。
 */
export function isListableSession(session: StoredSession): boolean {
  return Boolean(session.title.trim()) || Boolean(session.lastAssistantPreview);
}

export function toSessionSummary(session: StoredSession): SessionSummary {
  return {
    sessionId: session.sessionId,
    workspaceId: session.workspaceKey,
    title: session.title || "New session",
    titleSource: session.titleSource,
    ...(session.lastOutcome ? { lastOutcome: session.lastOutcome } : {}),
    phase: session.phase,
    sessionEnded: session.phase === "completedSuccess" || session.phase === "completedInterrupted",
    hasBackgroundWork: false,
    lastActivityAt: session.lastActivityAt,
    ...(session.lastAssistantPreview ? { lastAssistantPreview: session.lastAssistantPreview } : {}),
    createdAt: session.createdAt,
  };
}

export class SessionsIndexBroker {
  private readonly states = new Map<string, WorkspaceState>();
  private readonly sendFrame: SessionsIndexFrameSink;

  constructor(sendFrame: SessionsIndexFrameSink) {
    this.sendFrame = sendFrame;
  }

  replaceWorkspaceSessions(workspaceKey: string, sessions: StoredSession[]): void {
    const state = this.stateFor(workspaceKey);
    const next = new Map<string, SessionSummary>();
    for (const session of sessions) {
      if (!isListableSession(session)) continue;
      next.set(session.sessionId, toSessionSummary(session));
    }
    const deltas: SessionsIndexDelta[] = [];
    for (const [sessionId, summary] of next) {
      const previous = state.sessions.get(sessionId);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(summary)) {
        deltas.push({ op: "session.upserted", session: summary });
      }
    }
    for (const sessionId of state.sessions.keys()) {
      if (!next.has(sessionId)) {
        deltas.push({ op: "session.removed", sessionId });
      }
    }
    for (const sessionId of state.sessions.keys()) {
      if (!next.has(sessionId)) state.removedAt.set(sessionId, state.seq + 1);
    }
    state.sessions = next;
    if (deltas.length > 0) this.emit(state, deltas);
  }

  upsertSession(workspaceKey: string, session: StoredSession): void {
    const state = this.stateFor(workspaceKey);
    if (!isListableSession(session)) {
      // 空会话（draft/prewarm 或首轮失败）从任务索引移除；会话本身仍可被直接订阅。
      if (state.sessions.delete(session.sessionId)) {
        state.removedAt.set(session.sessionId, state.seq + 1);
        this.emit(state, [{ op: "session.removed", sessionId: session.sessionId }]);
      }
      return;
    }
    const summary = toSessionSummary(session);
    const previous = state.sessions.get(session.sessionId);
    if (previous && JSON.stringify(previous) === JSON.stringify(summary)) return;
    state.sessions.set(session.sessionId, summary);
    this.emit(state, [{ op: "session.upserted", session: summary }]);
  }

  removeSession(workspaceKey: string, sessionId: string): void {
    const state = this.stateFor(workspaceKey);
    if (!state.sessions.delete(sessionId)) return;
    state.removedAt.set(sessionId, state.seq + 1);
    this.emit(state, [{ op: "session.removed", sessionId }]);
  }

  subscribe(
    workspaceKey: string,
    params: { connectionId: string; base?: { logEpoch: string; seq: number } },
  ): { ack: SubscribeAck; initialFrame: SessionsIndexTopicFrame | null } {
    const state = this.stateFor(workspaceKey);
    const previousId = state.byConnection.get(params.connectionId);
    if (previousId) this.unsubscribe(workspaceKey, previousId);
    const id = newId("index-sub");
    const subscriber: Subscriber = {
      id,
      connectionId: params.connectionId,
      sentSeq: 0,
      timer: null,
      closed: false,
    };
    state.subscribers.set(id, subscriber);
    state.byConnection.set(params.connectionId, id);

    const resume =
      params.base && params.base.logEpoch === state.logEpoch && params.base.seq <= state.seq;
    if (resume) {
      subscriber.sentSeq = params.base?.seq ?? 0;
      return {
        ack: { subscriptionId: id, mode: "resume", logEpoch: state.logEpoch },
        initialFrame:
          subscriber.sentSeq === state.seq ? null : this.deltaFrame(state, subscriber, state.seq),
      };
    }
    const snapshot: SessionsIndexSnapshot = {
      protocolVersion: 1,
      workspaceId: workspaceKey,
      logEpoch: state.logEpoch,
      sessions: [...state.sessions.values()],
    };
    subscriber.sentSeq = state.seq;
    return {
      ack: { subscriptionId: id, mode: "snapshot", logEpoch: state.logEpoch },
      initialFrame: {
        topic: `sessions-index/${workspaceKey}`,
        subscriptionId: id,
        fromSeq: 0,
        toSeq: state.seq,
        sentAt: Date.now(),
        payload: { kind: "snapshot", snapshot },
      },
    };
  }

  unsubscribe(workspaceKey: string, subscriptionId: string): void {
    const state = this.states.get(workspaceKey);
    if (!state) return;
    const subscriber = state.subscribers.get(subscriptionId);
    if (!subscriber) return;
    subscriber.closed = true;
    if (subscriber.timer) clearTimeout(subscriber.timer);
    state.subscribers.delete(subscriptionId);
    if (state.byConnection.get(subscriber.connectionId) === subscriptionId) {
      state.byConnection.delete(subscriber.connectionId);
    }
  }

  dispose(): void {
    for (const state of this.states.values()) {
      for (const subscriber of state.subscribers.values()) {
        if (subscriber.timer) clearTimeout(subscriber.timer);
      }
      state.subscribers.clear();
    }
    this.states.clear();
  }

  private stateFor(workspaceKey: string): WorkspaceState {
    let state = this.states.get(workspaceKey);
    if (!state) {
      state = {
        workspaceKey,
        logEpoch: newId("index-epoch"),
        seq: 0,
        sessions: new Map(),
        removedAt: new Map(),
        subscribers: new Map(),
        byConnection: new Map(),
      };
      this.states.set(workspaceKey, state);
    }
    return state;
  }

  private emit(state: WorkspaceState, deltas: SessionsIndexDelta[]): void {
    state.seq += 1;
    if (state.subscribers.size === 0) return;
    for (const subscriber of state.subscribers.values()) {
      if (subscriber.closed) continue;
      if (subscriber.timer) continue;
      subscriber.timer = setTimeout(() => {
        subscriber.timer = null;
        if (subscriber.closed) return;
        const frame = this.deltaFrame(state, subscriber, state.seq);
        if (!frame) return;
        subscriber.sentSeq = frame.toSeq;
        this.send(frame);
      }, 40);
    }
    // Deltas are conflated by the next flush from current state; drop the local
    // variable intentionally. Subscribers converge on the same summaries.
    void deltas;
    const minSent = Math.min(
      state.seq,
      ...[...state.subscribers.values()].map((subscriber) => subscriber.sentSeq),
    );
    for (const [sessionId, removedSeq] of state.removedAt) {
      if (removedSeq <= minSent) state.removedAt.delete(sessionId);
    }
  }

  private deltaFrame(
    state: WorkspaceState,
    subscriber: Subscriber,
    toSeq: number,
  ): SessionsIndexTopicFrame | null {
    if (subscriber.sentSeq >= toSeq) return null;
    const deltas: SessionsIndexDelta[] = [...state.sessions.values()].map((session) => ({
      op: "session.upserted",
      session,
    }));
    for (const [sessionId, removedSeq] of state.removedAt) {
      if (removedSeq > subscriber.sentSeq && removedSeq <= toSeq) {
        deltas.push({ op: "session.removed", sessionId });
      }
    }
    if (deltas.length === 0) return null;
    return {
      topic: `sessions-index/${state.workspaceKey}`,
      subscriptionId: subscriber.id,
      fromSeq: subscriber.sentSeq,
      toSeq,
      sentAt: Date.now(),
      payload: { kind: "deltas", deltas },
    };
  }

  private send(frame: SessionsIndexTopicFrame): void {
    if (process.env.PI_AGENT_STRICT === "1") {
      const parsed = sessionsIndexTopicFrameSchema.safeParse(frame);
      if (!parsed.success) {
        log.error("sessions-index frame failed schema validation", {
          issues: parsed.error.issues.slice(0, 8),
        });
        return;
      }
    }
    this.sendFrame(frame);
  }
}

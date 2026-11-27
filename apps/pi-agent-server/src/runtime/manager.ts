import { SessionStore, type StoredSession } from "../store/sessionStore.js";
import { PiSession, type PendingUserInput, type PiWorkspaceTarget } from "./piSession.js";
import { SessionsIndexBroker } from "../v4/sessionsIndex.js";
import { newId } from "../util/ids.js";
import { log } from "../util/log.js";

export interface WorkspaceInput {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey?: string;
}

export function workspaceTarget(input: WorkspaceInput): PiWorkspaceTarget {
  const workspaceIdentity = input.workspaceIdentity?.trim() || undefined;
  const workspaceKey = input.workspaceKey?.trim() || workspaceIdentity || input.workspacePath;
  return {
    workspacePath: input.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    workspaceKey,
  };
}

export class PiRuntimeManager {
  readonly store = new SessionStore();
  readonly sessions = new Map<string, PiSession>();
  private broker: SessionsIndexBroker | null = null;
  private initialized = false;

  setIndexBroker(broker: SessionsIndexBroker): void {
    this.broker = broker;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.store.load();
    for (const record of this.store.list()) {
      this.broker?.upsertSession(record.workspaceKey, record);
    }
    log.info("session store loaded", { sessions: this.store.list().length });
  }

  list(workspaceKey?: string): StoredSession[] {
    return this.store.list(workspaceKey);
  }

  getRecord(sessionId: string): StoredSession | undefined {
    return this.store.get(sessionId);
  }

  getSession(sessionId: string): PiSession | undefined {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const record = this.store.get(sessionId);
    if (!record) return undefined;
    return this.openSession(record);
  }

  createSession(input: {
    sessionId?: string;
    workspace: WorkspaceInput;
    title?: string;
  }): PiSession {
    const workspace = workspaceTarget(input.workspace);
    const sessionId = input.sessionId?.trim() || newId("session");
    const existing = this.store.get(sessionId);
    if (existing) {
      return this.getSession(sessionId) ?? this.openSession(existing);
    }
    const record = PiSession.createRecord({
      sessionId,
      workspace,
      title: input.title,
    });
    this.store.upsert(record);
    this.broker?.upsertSession(record.workspaceKey, record);
    return this.openSession(record);
  }

  resumeSession(input: { sessionId: string; workspace?: WorkspaceInput }): PiSession | undefined {
    const record = this.store.get(input.sessionId);
    if (!record) return undefined;
    if (input.workspace) {
      const workspace = workspaceTarget(input.workspace);
      record.workspacePath = workspace.workspacePath;
      record.workspaceIdentity = workspace.workspaceIdentity;
      record.workspaceKey = workspace.workspaceKey;
      this.store.upsert(record);
    }
    return this.getSession(record.sessionId);
  }

  closeRuntime(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.dispose();
    this.sessions.delete(sessionId);
  }

  deleteSession(sessionId: string): boolean {
    const record = this.store.get(sessionId);
    const session = this.sessions.get(sessionId);
    session?.dispose();
    this.sessions.delete(sessionId);
    const removed = this.store.remove(sessionId);
    if (record) this.broker?.removeSession(record.workspaceKey, sessionId);
    return removed;
  }

  sendText(
    sessionId: string,
    input: PendingUserInput,
    delivery?: "startNow" | "queue" | "guide",
  ): { delivery: "startNow" | "queue" | "guide"; inputId: string; session: PiSession } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const result = session.sendText(input, delivery);
    return { ...result, session };
  }

  dispose(): void {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
    this.broker?.dispose();
  }

  private openSession(record: StoredSession): PiSession {
    const existing = this.sessions.get(record.sessionId);
    if (existing) return existing;
    const session = new PiSession({
      record,
      workspace: {
        workspacePath: record.workspacePath,
        ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
        workspaceKey: record.workspaceKey,
      },
      onChanged: (next) => {
        this.store.upsert(next);
        this.broker?.upsertSession(next.workspaceKey, next);
      },
    });
    this.sessions.set(record.sessionId, session);
    return session;
  }
}

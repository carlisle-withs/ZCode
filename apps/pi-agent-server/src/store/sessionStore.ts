import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { listSessionIndexFiles, resolveSessionIndexFile } from "../util/paths.js";
import { log } from "../util/log.js";

export type StoredSessionPhase =
  | "draft"
  | "running"
  | "completedSuccess"
  | "completedInterrupted"
  | "error";

export interface StoredSession {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  title: string;
  titleSource: "default" | "generated" | "custom";
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  lastOutcome?: "completed" | "error" | "interrupted";
  phase: StoredSessionPhase;
  sessionFile?: string;
  lastAssistantPreview?: string;
}

interface SessionIndexFile {
  version: 1;
  sessions: StoredSession[];
}

export class SessionStore {
  private sessions = new Map<string, StoredSession>();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    for (const file of listSessionIndexFiles()) {
      if (!existsSync(file)) continue;
      try {
        const raw = await readFile(file, "utf8");
        const parsed = JSON.parse(raw) as Partial<SessionIndexFile>;
        if (!Array.isArray(parsed.sessions)) continue;
        for (const session of parsed.sessions) {
          if (!session || typeof session.sessionId !== "string") continue;
          this.sessions.set(session.sessionId, session);
        }
      } catch (error) {
        log.warn("failed to read a session index; continuing", {
          file,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  list(workspaceKey?: string): StoredSession[] {
    const all = [...this.sessions.values()];
    const filtered = workspaceKey ? all.filter((s) => s.workspaceKey === workspaceKey) : all;
    return filtered.sort((left, right) => right.lastActivityAt - left.lastActivityAt);
  }

  get(sessionId: string): StoredSession | undefined {
    return this.sessions.get(sessionId);
  }

  upsert(session: StoredSession): StoredSession {
    const previous = this.sessions.get(session.sessionId);
    const merged = previous ? { ...previous, ...session } : session;
    this.sessions.set(merged.sessionId, merged);
    void this.persistWorkspace(merged.workspaceKey);
    return merged;
  }

  remove(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    void this.persistWorkspace(session.workspaceKey);
    return true;
  }

  rename(sessionId: string, title: string): StoredSession | undefined {
    const current = this.sessions.get(sessionId);
    if (!current) return undefined;
    const next: StoredSession = {
      ...current,
      title,
      titleSource: "custom",
      updatedAt: Date.now(),
    };
    this.sessions.set(sessionId, next);
    void this.persistWorkspace(next.workspaceKey);
    return next;
  }

  private persistWorkspace(workspaceKey: string): Promise<void> {
    const payload: SessionIndexFile = {
      version: 1,
      sessions: this.list(workspaceKey),
    };
    const file = resolveSessionIndexFile(workspaceKey);
    const temp = `${file}.tmp`;
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    this.writeChain = this.writeChain
      .then(async () => {
        await writeFile(temp, json, "utf8");
        await rename(temp, file);
      })
      .catch((error) => {
        log.warn("failed to persist a session index", {
          workspaceKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return this.writeChain;
  }
}

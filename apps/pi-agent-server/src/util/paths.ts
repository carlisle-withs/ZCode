import { createHash } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function resolveDataBaseDir(): string {
  const configured = process.env.ZCODE_DATA_BASE_DIR?.trim();
  if (configured) return join(configured, ".zcode");
  return join(homedir(), ".zcode");
}

export function resolvePiAgentDataDir(): string {
  const dir = join(resolveDataBaseDir(), "pi-agent");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolvePiSessionDir(): string {
  const dir = join(resolvePiAgentDataDir(), "sessions");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Each workspace CLI owns its own session index. Sharing one file between the
 * per-workspace processes would make their atomic writes overwrite each other.
 */
export function resolveSessionIndexFile(workspaceKey: string): string {
  const hash = createHash("sha256").update(workspaceKey).digest("hex").slice(0, 32);
  const dir = join(resolvePiAgentDataDir(), "workspaces", hash);
  mkdirSync(dir, { recursive: true });
  return join(dir, "sessions.json");
}

export function listSessionIndexFiles(): string[] {
  const root = join(resolvePiAgentDataDir(), "workspaces");
  const files: string[] = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      files.push(join(root, entry.name, "sessions.json"));
    }
  } catch {
    /* no workspace indexes yet */
  }
  // Older adapter builds kept one global index; read it for migration.
  const legacy = join(resolvePiAgentDataDir(), "sessions.json");
  files.push(legacy);
  return files;
}

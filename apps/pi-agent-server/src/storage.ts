import { createInterface } from "node:readline";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvePiAgentDataDir } from "./util/paths.js";
import { log } from "./util/log.js";

const ACK_TIMEOUT_MS = 30_000;

/**
 * ZCode desktop host asks every agent to prepare its session database before
 * starting services. pi persists sessions as JSONL, not SQLite, so the adapter
 * satisfies the handshake with a small marker file under its own data root.
 */
export async function runPrepareStorage(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<number> {
  const lines = createInterface({ input });
  const write = (frame: unknown) =>
    new Promise<void>((resolve, reject) => {
      output.write(`${JSON.stringify(frame)}\n`, (error?: Error | null) =>
        error ? reject(error) : resolve(),
      );
    });
  try {
    const markerPath = join(resolvePiAgentDataDir(), "storage.db");
    await writeFile(markerPath, "", { flag: "a" });
    const acknowledgement = waitForAck(lines);
    await write({ method: "startup/storagePath", params: { path: markerPath } });
    await acknowledgement;
    await write({ method: "startup/storagePrepared", params: {} });
    lines.close();
    return 0;
  } catch (error) {
    log.error("storage preparation failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    lines.close();
    return 1;
  }
}

function waitForAck(lines: ReturnType<typeof createInterface>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("storage acknowledgement timed out")),
      ACK_TIMEOUT_MS,
    );
    const cleanup = () => {
      clearTimeout(timer);
      lines.off("line", onLine);
      lines.off("close", onClose);
    };
    const onLine = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("storage acknowledgement channel closed"));
    };
    lines.once("line", onLine);
    lines.once("close", onClose);
  });
}

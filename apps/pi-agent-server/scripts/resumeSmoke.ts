import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TopicWireFrameAssembler,
  conversationTopicFrameSchema,
  v4ConversationSubscribeResultSchema,
  type ConversationTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";

const dataDir = process.env.PI_AGENT_RESUME_DATA_DIR ?? join(tmpdir(), "pi-agent-resume-smoke");
const workspace = { workspacePath: process.cwd(), workspaceKey: process.cwd() };

class Server {
  readonly child: ReturnType<typeof spawn>;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  readonly frames: ConversationTopicFrame[] = [];
  private assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);

  constructor() {
    this.child = spawn(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "app-server", "--stdio"],
      {
        cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
        env: { ...process.env, PI_AGENT_STRICT: "1", ZCODE_DATA_BASE_DIR: dataDir },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.handle(chunk));
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (chunk: string) => process.stderr.write(`[server] ${chunk}`));
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    this.child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    });
  }

  async stop(): Promise<void> {
    this.child.stdin!.end();
    await Promise.race([once(this.child, "exit"), new Promise((r) => setTimeout(r, 5000))]);
    if (!this.child.killed) this.child.kill();
  }

  private handle(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.dispatch(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private dispatch(line: string): void {
    const message = JSON.parse(line) as {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: unknown;
    };
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "v4/conversation/frame") {
      for (const event of this.assembler.accept(message.params as never)) {
        if (event.kind === "complete") this.frames.push(event.frame);
      }
    }
  }
}

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 15000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const first = new Server();
let sessionId = "";
try {
  await first.request("runtime/capabilities", {});
  const snapshot = await first.request<{ session: { sessionId: string } }>("session/create", {
    workspace,
  });
  sessionId = snapshot.session.sessionId;
  const subscribed = v4ConversationSubscribeResultSchema.parse(
    await first.request("v4/conversation/subscribe", {
      topic: `conversation/${sessionId}`,
      connectionId: "resume-1",
      clientMode: "desktop-continuous",
      workspace,
    }),
  );
  await first.request("v4/command", {
    workspace,
    commandId: "resume-cmd-1",
    clientId: "resume-smoke",
    sessionId,
    type: "sendText",
    payload: { text: "Reply with the single word: persisted" },
    issuedAt: Date.now(),
  });
  await waitFor(
    () =>
      first.frames.some(
        (frame) =>
          frame.subscriptionId === subscribed.ack.subscriptionId &&
          frame.payload.kind === "deltas" &&
          frame.payload.deltas.some(
            (delta) =>
              delta.op === "state.updated" && delta.patch.control?.phase === "completedSuccess",
          ),
      ),
    "first run settle",
  );
} finally {
  await first.stop();
}

const second = new Server();
try {
  await second.request("session/resume", { sessionId, workspace });
  const subscribed = v4ConversationSubscribeResultSchema.parse(
    await second.request("v4/conversation/subscribe", {
      topic: `conversation/${sessionId}`,
      connectionId: "resume-2",
      clientMode: "desktop-continuous",
      workspace,
    }),
  );
  await waitFor(
    () => second.frames.some((frame) => frame.subscriptionId === subscribed.ack.subscriptionId),
    "resume snapshot",
  );
  const snapshotFrame = second.frames.find(
    (frame) => frame.subscriptionId === subscribed.ack.subscriptionId,
  );
  if (!snapshotFrame || snapshotFrame.payload.kind !== "snapshot") {
    throw new Error("no snapshot after resume");
  }
  const kinds = snapshotFrame.payload.snapshot.rows.window.map((row) => row.kind);
  if (!kinds.includes("userInput") || !kinds.includes("assistantText")) {
    throw new Error(`resume rows missing history: ${JSON.stringify(kinds)}`);
  }
  console.log("RESUME SMOKE PASS", { sessionId, rows: kinds.length });
} finally {
  await second.stop();
}

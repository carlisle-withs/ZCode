import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Emitter } from "../../../packages/rpc/src/index.js";
import { ZCodeProtocolClient } from "../../../packages/services/src/zcode-agent/zcodeProtocolClient.js";
import type {
  ZCodeProtocolTransport,
  ZCodeProtocolTransportClosedEvent,
} from "../../../packages/services/src/zcode-agent/zcodeProtocolTransport.js";
import type { ZCodeProtocolMessage } from "@zcode/shared";
import {
  TopicWireFrameAssembler,
  V4_METHODS,
  commandAckSchema,
  conversationTopicFrameSchema,
  sessionsIndexTopicFrameSchema,
  v4ConversationSubscribeResultSchema,
  workspaceConfigTopicFrameSchema,
  type ConversationTopicFrame,
  type SessionsIndexTopicFrame,
  type WorkspaceConfigTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";

class ChildTransport implements ZCodeProtocolTransport {
  readonly kind = "memory" as const;
  readonly onMessage = new Emitter<ZCodeProtocolMessage>().event;
  readonly onClose = new Emitter<ZCodeProtocolTransportClosedEvent>().event;
  private readonly messageEmitter = new Emitter<ZCodeProtocolMessage>();
  private readonly closeEmitter = new Emitter<ZCodeProtocolTransportClosedEvent>();
  private buffer = "";

  constructor(private readonly child: ReturnType<typeof spawn>) {
    this.onMessage = this.messageEmitter.event;
    this.onClose = this.closeEmitter.event;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.handle(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => process.stderr.write(`[server] ${chunk}`));
    child.once("exit", () => this.closeEmitter.fire({ code: 0 }));
  }

  send(message: ZCodeProtocolMessage): Promise<void> {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
    return Promise.resolve();
  }

  dispose(): void {
    this.child.kill();
  }

  private handle(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.messageEmitter.fire(JSON.parse(line) as ZCodeProtocolMessage);
      index = this.buffer.indexOf("\n");
    }
  }
}

const child = spawn(
  process.execPath,
  ["--import", "tsx", "src/index.ts", "app-server", "--stdio"],
  {
    cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
    env: {
      ...process.env,
      PI_AGENT_STRICT: "1",
      ZCODE_DATA_BASE_DIR:
        process.env.PI_AGENT_SMOKE_DATA_DIR ?? join(tmpdir(), "pi-agent-client-smoke"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);

const transport = new ChildTransport(child);
const client = new ZCodeProtocolClient(transport, {
  requireStorageStartup: process.env.PI_AGENT_REQUIRE_STORAGE === "1",
});
const workspace = { workspacePath: process.cwd(), workspaceKey: process.cwd() };
const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
const indexAssembler = new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema);
const configAssembler = new TopicWireFrameAssembler(workspaceConfigTopicFrameSchema);
const frames: ConversationTopicFrame[] = [];
const indexFrames: SessionsIndexTopicFrame[] = [];
const configFrames: WorkspaceConfigTopicFrame[] = [];
client.onNotification((notification) => {
  if (notification.method !== "v4/conversation/frame") return;
  const topic = (notification.params as { topic?: string }).topic ?? "";
  if (topic.startsWith("sessions-index/")) {
    for (const event of indexAssembler.accept(notification.params as never)) {
      if (event.kind === "complete") indexFrames.push(event.frame);
      else console.error("INDEX ASSEMBLY FAULT", event.fault);
    }
    return;
  }
  if (topic.startsWith("workspace-config/")) {
    for (const event of configAssembler.accept(notification.params as never)) {
      if (event.kind === "complete") configFrames.push(event.frame);
      else console.error("CONFIG ASSEMBLY FAULT", event.fault);
    }
    return;
  }
  const events = assembler.accept(notification.params as never);
  for (const event of events) {
    if (event.kind === "complete") frames.push(event.frame);
    else console.error("ASSEMBLY FAULT", event.fault);
  }
});

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 5000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

try {
  const caps = await client.request("runtime/capabilities", {});
  if (!(caps as { sessionLifecycleWorkspace?: boolean }).sessionLifecycleWorkspace) {
    throw new Error("bad capabilities");
  }
  const list = await client.request("session/list", { workspace });
  if (!Array.isArray((list as { sessions?: unknown[] }).sessions)) throw new Error("bad list");
  const snapshot = await client.request("session/create", { workspace });
  const sessionId = (snapshot as { session: { sessionId: string } }).session.sessionId;
  const lifecycle = await client.sessionLifecycle.getState(sessionId);
  if (!lifecycle) throw new Error("no lifecycle");
  const subscribed = v4ConversationSubscribeResultSchema.parse(
    await client.request(V4_METHODS.conversationSubscribe, {
      topic: `conversation/${sessionId}`,
      connectionId: "client-smoke",
      clientMode: "desktop-continuous",
      workspace,
    }),
  );
  if (subscribed.ack.mode !== "snapshot") throw new Error("subscribe mode");

  await waitFor(
    () => frames.some((frame) => frame.subscriptionId === subscribed.ack.subscriptionId),
    "initial snapshot frame",
  );
  const initial = frames.find((frame) => frame.subscriptionId === subscribed.ack.subscriptionId);
  if (!initial || initial.payload.kind !== "snapshot") throw new Error("no snapshot payload");

  const indexAck = v4ConversationSubscribeResultSchema.parse(
    await client.request(V4_METHODS.conversationSubscribe, {
      topic: `sessions-index/${workspace.workspaceKey}`,
      connectionId: "client-index",
      clientMode: "desktop-continuous",
    }),
  );
  await waitFor(
    () => indexFrames.some((frame) => frame.subscriptionId === indexAck.ack.subscriptionId),
    "sessions-index snapshot",
  );
  const indexSnapshot = indexFrames.find(
    (frame) => frame.subscriptionId === indexAck.ack.subscriptionId,
  );
  if (!indexSnapshot || indexSnapshot.payload.kind !== "snapshot") {
    throw new Error("no sessions-index snapshot");
  }
  if (!indexSnapshot.payload.snapshot.sessions.some((item) => item.sessionId === sessionId)) {
    throw new Error("session missing from sessions-index snapshot");
  }

  const configAck = v4ConversationSubscribeResultSchema.parse(
    await client.request(V4_METHODS.conversationSubscribe, {
      topic: `workspace-config/${workspace.workspaceKey}`,
      connectionId: "client-config",
      clientMode: "desktop-continuous",
    }),
  );
  await waitFor(
    () => configFrames.some((frame) => frame.subscriptionId === configAck.ack.subscriptionId),
    "workspace-config snapshot",
  );

  const ack = commandAckSchema.parse(
    await client.request(V4_METHODS.command, {
      workspace,
      commandId: "client-cmd-1",
      clientId: "client-smoke",
      sessionId,
      type: "sendText",
      payload: { text: process.env.PI_AGENT_SMOKE_PROMPT ?? "hello from client smoke" },
      issuedAt: Date.now(),
    }),
  );
  if (ack.status !== "accepted") throw new Error(`command not accepted: ${ack.status}`);

  await waitFor(
    () =>
      frames.some(
        (frame) =>
          frame.payload.kind === "deltas" &&
          frame.payload.deltas.some(
            (delta) => delta.op === "row.appended" && delta.row.kind === "userInput",
          ),
      ),
    "user input row",
  );

  let finalPhase: string | undefined;
  try {
    await waitFor(
      () =>
        frames.some((frame) => {
          if (frame.payload.kind !== "deltas") return false;
          for (const delta of frame.payload.deltas) {
            if (delta.op === "state.updated" && delta.patch.control) {
              finalPhase = delta.patch.control.phase;
              return (
                delta.patch.control.phase === "completedSuccess" ||
                delta.patch.control.phase === "completedInterrupted" ||
                delta.patch.control.phase === "error"
              );
            }
          }
          return false;
        }),
      "turn settlement",
      15000,
    );
  } catch {
    console.error("turn did not settle within 15s", { frames: frames.length });
  }

  const rowKinds = new Set<string>();
  const rowIdsByKind = new Map<string, Set<number>>();
  for (const frame of frames) {
    if (frame.payload.kind !== "deltas") continue;
    for (const delta of frame.payload.deltas) {
      if (delta.op !== "row.appended" && delta.op !== "row.upserted") continue;
      rowKinds.add(delta.row.kind);
      const ids = rowIdsByKind.get(delta.row.kind) ?? new Set<number>();
      ids.add(delta.row.rowId);
      rowIdsByKind.set(delta.row.kind, ids);
    }
  }
  console.log("CLIENT SMOKE PASS", {
    sessionId,
    frames: frames.length,
    finalPhase,
    rowKinds: [...rowKinds],
    rowsPerKind: Object.fromEntries([...rowIdsByKind].map(([kind, ids]) => [kind, ids.size])),
  });
} catch (error) {
  console.error("CLIENT SMOKE FAIL", error);
  process.exitCode = 1;
} finally {
  client.dispose();
  child.kill();
}

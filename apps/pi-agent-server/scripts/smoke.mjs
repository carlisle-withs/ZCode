import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = process.env.PI_AGENT_ENTRY;
const smokeDataDir = process.env.PI_AGENT_SMOKE_DATA_DIR ?? join(tmpdir(), "pi-agent-smoke");
const child = spawn(
  process.execPath,
  entry
    ? [entry, "app-server", "--stdio"]
    : ["--import", "tsx", "src/index.ts", "app-server", "--stdio"],
  {
    cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
    env: {
      ...process.env,
      PI_AGENT_STRICT: "1",
      PI_AGENT_DEBUG: "1",
      ZCODE_DATA_BASE_DIR: smokeDataDir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);

let buffer = "";
const pending = new Map();
const frames = [];
let nextId = 1;

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) handle(line);
    index = buffer.indexOf("\n");
  }
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));

function handle(line) {
  const message = JSON.parse(line);
  if (message.id !== undefined) {
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
    }
    return;
  }
  frames.push(message);
}

function request(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

const workspace = {
  workspacePath: process.cwd(),
  workspaceKey: process.cwd(),
};

try {
  const caps = await request("runtime/capabilities", {});
  assert(caps.sessionLifecycleWorkspace === true, "runtime capabilities");

  const list = await request("session/list", { workspace });
  assert(Array.isArray(list.sessions), "session/list shape");

  const flow = await request("v4/connection/flow", { connectionId: "c1", state: "drained" });
  assert(flow && typeof flow === "object", "connection flow");

  const snapshot = await request("session/create", { workspace });
  assert(typeof snapshot.session.sessionId === "string", "session/create snapshot");
  const sessionId = snapshot.session.sessionId;

  const subscribe = await request("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: "c1",
    clientMode: "desktop-continuous",
    workspace,
  });
  assert(subscribe.ack.mode === "snapshot", "conversation subscribe ack");

  // Let the initial snapshot frame arrive.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert(
    frames.some((frame) => frame.method === "v4/conversation/frame"),
    "initial conversation frame",
  );

  const ack = await request("v4/command", {
    workspace,
    commandId: "cmd-1",
    clientId: "smoke",
    sessionId,
    type: "sendText",
    payload: { text: "hello from smoke" },
    issuedAt: Date.now(),
  });
  assert(ack.status === "accepted", `sendText accepted: ${JSON.stringify(ack)}`);

  const query = await request("v4/commands/query", {
    commands: [{ sessionId, commandId: "cmd-1" }],
  });
  assert(query.results.length === 1, "commands query");

  const rows = await request("v4/conversation/rowsRange", {
    workspace,
    sessionId,
    limit: 20,
  });
  assert(Array.isArray(rows.rows), "rows range");

  const read = await request("session/read", { sessionId });
  assert(read.session.sessionId === sessionId, "session/read snapshot");

  console.log("SMOKE PASS", { sessionId, frames: frames.length });
  child.kill();
} catch (error) {
  console.error("SMOKE FAIL", error);
  child.kill();
  process.exitCode = 1;
}

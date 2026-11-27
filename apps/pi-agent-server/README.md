# pi-agent-server

Reuse ZCode's desktop/web UI and replace the Agent runtime with
[`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi).

The adapter is a normal ZCode Agent subprocess: it speaks the ZCode stdio
protocol (`app-server --stdio`, LF-delimited JSON), owns one `AgentSession` per
ZCode session, and projects pi events into the V4 conversation topic consumed by
`packages/ui/src/v4`.

## Status

Implemented and protocol-tested:

- stdio NDJSON transport and request/response/notification handling;
- `runtime/capabilities`;
- legacy session surface used by the desktop host:
  `session/list`, `session/create`, `session/resume`, `session/read`,
  `session/messages`, `session/events`, `session/subscribe`,
  `session/lifecycle/*`, `session/setModel`, `session/setThoughtLevel`,
  `session/setMode`, `session/close`, `session/compact`, `session/subagents`;
- workspace/provider bootstrap:
  `workspace/readPresentation`, `workspace/update*`, `provider/refreshRegistry`,
  `provider/updateAccountConfig`, `mcp/list`, `plugins/list`, `plugins/overview`,
  `skills/referenceCatalog`, `process/childProcesses`;
- V4 transport:
  `v4/connection/flow`, `v4/conversation/subscribe|resync|unsubscribe`,
  `v4/conversation/rowsRange|plans|fileChanges|usage`,
  `v4/commands/query`, `v4/command`, `v4/sessionsIndex/reconcile`,
  `v4/usage/stats`;
- sessions-index and workspace-config topics (initial snapshot frames);
- V4 commands: `createSession`, `sendText`, `stop`, `compact`,
  `switchModelConfig`, `switchCollaborationMode`, `setFollowupMode`,
  `renameSession`, `deleteSession`, `resolveInteraction`,
  `discardSharedContext`; other commands return a structured rejection;
- pi event projection: turn headers, user input, reasoning, assistant text,
  tool calls (input/running/result/error), usage and session titles;
- FIFO follow-up input while a pi run is active;
- optional permission gate (`PI_AGENT_PERMISSION_MODE=ask`) that pauses
  non-read-only pi tool calls until the UI resolves the interaction;
- cold hydration of user/assistant text from pi's persisted session;
- JSON session index under `~/.zcode/pi-agent/sessions.json`.

Not yet implemented (explicit gaps):

- full ZCode feature parity: workflow runs, goals, plan mode, subagents,
  queue editing/reordering, file rewind, conversation sharing, plugin UI
  (MCP Apps), attachments upload/read;
- ZCode account/provider catalog is not bridged: the composer model picker is
  fed by the runtime-published pi catalog (`config.runtimeModels`) and
  `switchModelConfig` switches the pi session. ZCode account providers are not
  merged into that list;
- packaged distribution: the package currently runs from TypeScript via `tsx`.
  A production bundle and desktop packaging step still need to be added;
- complete legacy methods not listed above return `-32601`.

## Run

```bash
# from the repo root
pnpm --filter @zcode/pi-agent-server typecheck

# direct smoke (spawns app-server over stdio)
node apps/pi-agent-server/scripts/smoke.mjs

# protocol smoke using the real @zcode/services client
pnpm exec tsx apps/pi-agent-server/scripts/clientSmoke.ts

# cold-resume smoke: create a turn, restart the adapter, hydrate history
pnpm exec tsx apps/pi-agent-server/scripts/resumeSmoke.ts
```

## Wire it into the desktop host

`packages/services/src/zcode-agent/zcodeAgentProcessManager.ts` already supports
an explicit command override. Point it at this adapter:

```bash
export ZCODE_AGENT_SERVER_COMMAND=node
export ZCODE_AGENT_SERVER_ARGS_JSON='[
  "--import",
  "file:///D:/Workspace/ZCode/node_modules/tsx/dist/loader.mjs",
  "D:/Workspace/ZCode/apps/pi-agent-server/src/index.ts",
  "app-server",
  "--stdio"
]'
# The desktop host prepares a session database before starting services. The
# adapter answers that handshake with a marker file; this entry must be a built
# JS file because the host runs it as a worker.
export ZCODE_AGENT_SERVER_STORAGE_ENTRY=D:/Workspace/ZCode/apps/pi-agent-server/dist/index.mjs
export ZCODE_AGENT_SERVER_CWD=/path/to/workspace
# Windows dev without a built runtime-host helper: skip the Job-object wrapper.
# Production should build the helper and leave this unset.
export ZCODE_AGENT_SERVER_DISABLE_WINDOWS_RUNTIME_HOST=1
pnpm dev:desktop:test
```

Build the storage entry first:

```bash
pnpm --filter @zcode/pi-agent-server build
```

No UI change is required: the host still sees a normal Agent subprocess and the
renderer still consumes V4 snapshots/deltas.

## Remote workspaces (SSH / WSL / Docker)

A remote workspace runs its Agent on the remote Source Server Host, so the
desktop `ZCODE_AGENT_SERVER_*` variables never reach it. Two steps:

1. Build and upload the remote deployment package. The archive ships the adapter
   bundle plus its production dependencies and a `bin/node` launcher that reuses
   the current ZCode release runtime:

   ```bash
   pnpm --filter @zcode/pi-agent-server pack:remote -- --target linux-x64
   # or --target linux-arm64
   scp apps/pi-agent-server/dist/remote/pi-agent-linux-x64.tar.gz <host>:~/
   ssh <host> 'mkdir -p ~/.zcode/pi-agent && tar -xzf ~/pi-agent-linux-x64.tar.gz -C ~/.zcode/pi-agent && chmod +x ~/.zcode/pi-agent/bin/node'
   ```

2. Start the desktop with the remote override (literal absolute paths on the
   remote machine):

   ```bash
   export ZCODE_REMOTE_AGENT_SERVER_COMMAND=/home/<user>/.zcode/pi-agent/bin/pi-agent
   export ZCODE_REMOTE_AGENT_SERVER_STORAGE_ENTRY=/home/<user>/.zcode/pi-agent/index.mjs
   pnpm dev:desktop:test
   ```

   The archive's `bin/pi-agent` adds `index.mjs` itself, so no
   `ZCODE_REMOTE_AGENT_SERVER_ARGS_JSON` is needed. On Windows, start the
   desktop from Git Bash with `MSYS_NO_PATHCONV=1` (or
   `MSYS2_ARG_CONV_EXCL='*'`), otherwise POSIX paths exported for the remote
   are rewritten to `C:/Program Files/Git/...` before they reach `ssh`.

The Source Server transport turns these into `ZCODE_AGENT_SERVER_*` on the SSH
daemon start command and forces detached fallback, because systemd/launchd
services do not inherit the SSH environment. A daemon that is already running
keeps its old wiring: stop it once with `~/.zcode/server/bin/zcode stop` and
reconnect. Remote pi credentials/models live in the remote `~/.pi`, sessions in
the remote `~/.zcode/pi-agent`; they are independent from the local machine.

Dev builds also need remote assets before an SSH connection can install the
Source Server: `pnpm prepare:remote-assets:linux` (or `pnpm bootstrap:with-remote`)
and restart the desktop afterwards.

## Data and configuration

| Path                                                | Meaning                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| `~/.zcode/pi-agent/workspaces/<hash>/sessions.json` | per-workspace ZCode session index (id, workspace, title, phase, pi session file) |
| `~/.zcode/pi-agent/sessions/`                       | pi JSONL session files                                                           |
| `~/.pi/agent`                                       | pi's own credentials, models and settings                                        |

`ZCODE_DATA_BASE_DIR` moves the `~/.zcode` root (the adapter appends
`pi-agent/`). `PI_AGENT_PERMISSION_MODE=ask` enables the permission gate;
`PI_AGENT_DEBUG=1` and `PI_AGENT_STRICT=1` add stderr diagnostics and schema
validation.

On Windows the Host normally wraps the Agent in `zcode-runtime-host.exe` (Job
object containment). If that helper has not been built, set
`ZCODE_AGENT_SERVER_DISABLE_WINDOWS_RUNTIME_HOST=1` for a development run; this
escape only applies when `ZCODE_AGENT_SERVER_COMMAND` is set.

## Architecture

```text
ZCode renderer
  │ V4 command / subscribe (RPC → Host)
  ▼
ZCode Window Host (packages/services)
  │ stdio NDJSON (ZCode Protocol)
  ▼
pi-agent-server
  ├─ protocol/       NDJSON + request dispatch
  ├─ runtime/        one pi AgentSession per ZCode session + event bridge
  ├─ projection/     schema-valid V4 rows/deltas (turnHeader, userInput,
  │                  reasoning, assistantText, toolCall, state patches)
  ├─ v4/             conversation topic (snapshot/resume/flush) and
  │                  sessions-index topic
  └─ store/          JSON session index
  │
  ▼
@earendil-works/pi-coding-agent (AgentSession, tools, compaction, sessions)
```

The ZCode renderer remains the view; the adapter owns the authoritative pi
projection for each session, just like `zcode-cli` does for the native runtime.

# pi Agent Runtime Adapter（当前实现）

> 状态：2026-11-26 实现记录。目标是用 ZCode 现有 Renderer/Host，把 Agent
> runtime 换成 `@earendil-works/pi-coding-agent`。入口在
> [`apps/pi-agent-server`](../../apps/pi-agent-server/README.md)。

## 1. 边界

```text
ZCode Renderer
  │ V4 command / subscribe
  ▼
Window Host（packages/services）
  │ stdio NDJSON（ZCode Protocol）
  ▼
pi-agent-server
  ├─ runtime/    一个 ZCode session = 一个 pi AgentSession
  ├─ projection/ schema-valid V4 rows/deltas
  ├─ v4/         conversation / sessions-index / workspace-config topics
  └─ store/      per-workspace session index
  ▼
pi coding-agent（tools / model / compaction / JSONL sessions）
```

Renderer 仍是只读投影消费者；Host 仍只做进程与 attachment 路由。
conversation、queue、goal、tool、runtime 的权威事实在本适配器的投影里，
不复制到 Host/Main/Relay。

## 2. Host 接线

`resolveDefaultZCodeAgentCommand` 已支持显式覆盖命令：

| 环境变量                                          | 作用                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| `ZCODE_AGENT_SERVER_COMMAND`                      | 可执行文件（如 `node`）                                                        |
| `ZCODE_AGENT_SERVER_ARGS_JSON`                    | 参数数组，默认 `["app-server","--stdio"]`                                      |
| `ZCODE_AGENT_SERVER_CWD`                          | 子进程 cwd                                                                     |
| `ZCODE_AGENT_SERVER_STORAGE_ENTRY`                | `--prepare-storage` Worker 入口；提供时才声明 `supportsStorageStartup`         |
| `ZCODE_AGENT_SERVER_DISABLE_WINDOWS_RUNTIME_HOST` | Windows 开发态未构建 Job helper 时关闭 runtime-host 封装；仅对显式命令覆盖生效 |

Host 在启动服务前会要求 Agent 准备 session 数据库。pi 用 JSONL 会话，
适配器在 `--prepare-storage` 模式下完成 `startup/storagePath` →
等待 `startup/storagePathReady` → `startup/storagePrepared` 握手，
并写一个 marker 文件；不打开 SQLite、不持有锁。进程启动后还会立即发送
`startup/storageState` 的 `checking` → `ready` 通知，满足 Host 的
`ZCodeStorageStartupGate` 首帧要求。

## 3. 协议面

已实现：`runtime/capabilities`、legacy session 生命周期与列表/读取、
`workspace/*` 启动读取、`provider/*` 启动同步、`mcp/list`、`plugins/list|overview`、
`skills/referenceCatalog`、`process/childProcesses`，以及 V4：

- `v4/connection/flow`
- `v4/conversation/subscribe|resync|unsubscribe`
- `v4/conversation/rowsRange|plans|fileChanges|usage`
- `v4/commands/query`、`v4/command`
- `v4/sessionsIndex/reconcile`、`v4/usage/stats`
- `sessions-index/*` 与 `workspace-config/*` topic 初始快照

`v4/command` 支持 `createSession`、`sendText`、`stop`、`compact`、
`switchModelConfig`、`switchCollaborationMode`、`setFollowupMode`、
`renameSession`、`deleteSession`、`resolveInteraction`、`discardSharedContext`；
其余命令返回 `proto.unsupportedCommand`。

## 4. 投影与交付

- `ConversationProjection` 维护 rows、seq、revision、control/availability/
  inputRouting/config/usage/meta；`PI_AGENT_STRICT=1` 时每帧 schema 校验。
- rows：`turnHeader`、`userInput`、`reasoning`、`assistantText`、`toolCall`、
  `state.updated`。工具调用会切断 assistant 文本段，下一段模型输出使用新 row。
- `ConversationTopic` 维护 per-subscription 水位与 flush：
  desktop `continuous` 30ms，mobile `replayable` 150ms；`base.seq` 可续传，
  超窗或 epoch 不符回 snapshot。
- 每条 logical frame 必须携带 wire 级 `deliveryKind`（`initial`/`online`/
  `recovery`）；`resync` 即使 `(base.seq, current]` 为空也发一帧空 deltas，
  否则 UI 的 recovery flight 会超时并 fail-closed。
- `config.runtimeModels` 的 `levels` 来自 pi 的
  `getSupportedThinkingLevels`（按 `thinkingLevelMap` 过滤），不硬编码
  low/medium/high；pi 会把不支持的档位 clamp 到最近可用值，投影记录生效值。
- 输入：运行中的 `sendText` 进本进程 FIFO，`agent_settled` 后按序启动；
  ACK 只表示接纳。
- 权限：`PI_AGENT_PERMISSION_MODE=ask` 时非只读 pi 工具挂起为
  `pendingInteractions`，`resolveInteraction` 恢复；未配置凭据或释放时
  fail-closed。

## 5. 存储

| 路径                                                | 内容                                             |
| --------------------------------------------------- | ------------------------------------------------ |
| `~/.zcode/pi-agent/workspaces/<hash>/sessions.json` | 每个 workspace 独立索引，避免多 CLI 进程互相覆盖 |
| `~/.zcode/pi-agent/sessions/`                       | pi JSONL 会话                                    |
| `~/.pi/agent`                                       | pi 自己的凭据、模型与设置                        |

`ZCODE_DATA_BASE_DIR` 会移动 `~/.zcode` 根；`SessionStore` 启动时读取全部
workspace 索引，写入时只写当前 workspace 文件。

## 6. 远程 workspace

SSH/WSL/Docker 的远程 workspace 由远端 Source Server 的 Host 拉起 Agent，
桌面进程的 `ZCODE_AGENT_SERVER_*` 不会通过 SSH 继承过去。

- 远端 Agent 覆盖：桌面侧设置 `ZCODE_REMOTE_AGENT_SERVER_COMMAND`、
  `ZCODE_REMOTE_AGENT_SERVER_ARGS_JSON`、`ZCODE_REMOTE_AGENT_SERVER_STORAGE_ENTRY`；
  Source Server transport 在启动 SSH daemon 时把它们转成
  `ZCODE_AGENT_SERVER_*` 环境前缀，并强制
  `ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1`——systemd/launchd 服务由服务管理器
  拉起，拿不到本次 SSH 的环境，只有 detached fallback 会把环境传给
  Supervisor → Core → Host → Agent。
- 值必须是远端绝对路径（不做 `$HOME` 展开），transport 会按 shell 规则转义。
- 已运行的 daemon 不会热更新接线；首次切换需在远端执行一次
  `~/.zcode/server/bin/zcode stop`，再重新连接。
- 部署包：`pnpm --filter @zcode/pi-agent-server pack:remote -- --target linux-x64`
  生成 `dist/remote/pi-agent-linux-x64.tar.gz`（`linux-arm64` 同理）。解压到远端
  `~/.zcode/pi-agent` 后，直接使用 `bin/pi-agent` 作为
  `ZCODE_REMOTE_AGENT_SERVER_COMMAND`（默认参数 `app-server --stdio` 由 Host 追加）；
  `bin/node` 会优先复用当前 release 的 `runtime/node`，找不到再回落 PATH 上的 `node`。
- Windows + Git Bash 启动桌面时需设置 `MSYS_NO_PATHCONV=1`（或
  `MSYS2_ARG_CONV_EXCL='*'`）：否则传给本地 `ssh` 的远端路径会被 MSYS 改写成
  `C:/Program Files/Git/...`，远端 Agent 无法启动。
- 远端 Host 不把 workspace 放进 `createSession` 命令信封；adapter 缺省回落到
  自己的 `process.cwd()`，并用 Host 注入的 `ZCODE_WORKSPACE_IDENTITY` 作为
  `workspaceKey`/`workspaceIdentity`。
- `sessionList` 以请求方的 workspace ref 回填返回的会话归属：远端 Host 的
  workspace key/path 是权威，避免等价写法的 cwd/identity 被判成
  `project.session-lineage-invalid`。
- 远端 Agent 的 stderr 追加到 `/tmp/pi-agent.err`，排障时优先看这里。
- 远端凭据与模型来自远端 `~/.pi`，会话落在远端 `~/.zcode/pi-agent`；它们与本地
  是两份独立数据。
- 开发态远端资源需先执行 `pnpm prepare:remote-assets:linux`（或
  `pnpm bootstrap:with-remote`），并重启桌面，让 mock-cdn 的 release 目录生效。

## 7. 明确缺口

- 未实现 workflow run、goal、plan mode、subagent、queue 编辑/重排、
  file rewind、conversation share、plugin UI（MCP Apps）、附件上传/读取；
  对应命令会结构化拒绝，UI 按能力位隐藏入口。
- ZCode Provider 账号目录不桥接：pi 使用 `~/.pi` 凭据/模型。模型选择器改由
  V4 `config.runtimeModels`（pi registry，含 `$reasoning` 变体）驱动，
  选中后通过 `switchModelConfig` 切换 pi；ZCode 账号 Provider 不合并进该列表。
  Composer 的发送门禁仍使用一条 ZCode Registry 可校验的占位 Selection，
  adapter 不执行它。
- 未打包进桌面发行物：开发态用 `tsx` 运行，生产需把 `dist/index.mjs`
  放进应用资源并设置 `ZCODE_AGENT_SERVER_*`；远端部署目前是
  `pack:remote` 生成 tar.gz 后手工解压，没有自动上传步骤。

## 8. 验证

```bash
pnpm --filter @zcode/pi-agent-server typecheck
pnpm --filter @zcode/pi-agent-server build
node apps/pi-agent-server/scripts/smoke.mjs
pnpm exec tsx apps/pi-agent-server/scripts/clientSmoke.ts
pnpm exec tsx apps/pi-agent-server/scripts/resumeSmoke.ts
```

`clientSmoke` 使用真实 `@zcode/services` 的 `ZCodeProtocolClient`，覆盖
capabilities、session create、conversation/sessions-index/workspace-config
订阅、V4 command ACK、流式帧和 sessions-index 快照；`resumeSmoke` 覆盖
进程重启后的 pi JSONL 冷恢复。

# pi-agent-server

## 意图

让 ZCode 的 Renderer/Host 继续使用现有 UI 与 V4 协议，把 Agent 运行时换成
`@earendil-works/pi-coding-agent`。本进程对 Host 而言就是一个普通 Agent 子进程：
stdin/stdout 上的 ZCode Protocol 是唯一业务入口。

## 不变量

- **stdout 只承载协议帧**。日志、诊断、异常一律写 stderr；`--prepare-storage`
  模式下 stdout 只写 `startup/*` 控制帧。
- **一个 ZCode session 对应一个 pi `AgentSession`**。会话权威投影在本进程；
  Renderer 不持有第二份 conversation 状态。
- **投影必须过 schema**。`snapshot`/`frame` 由
  `@zcode/shared/zcode-protocol-v4` 生成或校验；`PI_AGENT_STRICT=1` 时发送前
  `safeParse`，失败即拒绝该帧并记录 stderr。
- **seq/revision 单调**。每批 delta 只推进一次 seq；snapshot 的 `seq` 等于该帧
  `toSeq`；订阅从 `base.seq` 恢复时只回放 `(base.seq, current]`。
- **交付语义沿用 V4**。desktop 为 continuous、手机为 replayable；
  `clientMode` 由 Host attachment 注入，本进程不信任 UI 入参。
- **帧必须带 deliveryKind**。`initial`/`online`/`recovery` 由订阅水位决定并
  透传到 wire；`resync` 即使没有新 delta 也发空帧收口 recovery flight。
- **输入串行**。运行中的 `sendText` 进入本进程 FIFO，`agent_settled` 后按序
  启动下一轮；ACK 只表示接纳，不表示模型完成。
- **模型选择归 runtime**。`config.runtimeModelSelection=false` 时，Adapter
  通过 `config.runtimeModels` 发布 pi 模型目录；`switchModelConfig`
  在 pi registry 内切换。档位列表来自 pi 的 `getSupportedThinkingLevels`，
  投影记录 clamp 后的生效档位；Composer 仍携带一条 ZCode Registry 可校验的
  占位 Selection，适配器不执行它。
- **权限门禁可选**。`PI_AGENT_PERMISSION_MODE=ask` 时，非只读 pi 工具在
  `beforeToolCall` 挂起为 `pendingInteractions`，由 `resolveInteraction` 恢复；
  未配置凭据或进程释放时 fail-closed。
- **存储准备不碰 SQLite**。Host 的 `--prepare-storage` 握手用 pi-agent 数据根
  下的 marker 文件完成；进程启动后立即发 `startup/storageState` 的
  `checking` → `ready`，满足 Host 的 `ZCodeStorageStartupGate`。
  pi 自己的会话持久化在 `~/.zcode/pi-agent/sessions/`。

## 边界

- 不实现 ZCode workflow/goal/plan/subagent/plugin-UI 的语义；这些命令返回
  结构化拒绝，UI 按能力位隐藏入口。
- 不桥接 ZCode Provider 目录：pi 使用自己的 `~/.pi` 凭据与模型。UI 只显示 pi
  当前模型，`switchModelConfig` 在 pi registry 内解析。
- 不承担桌面数据库、终端、Git、文件服务；这些仍由 Window Host 提供。

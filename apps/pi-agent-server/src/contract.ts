/**
 * pi-agent-server 对外契约。
 *
 * 该进程不是库：唯一稳定入口是 `app-server --stdio` 的 ZCode Protocol 流，
 * 以及 Host 数据库门禁使用的 `--prepare-storage` 握手。下面的类型只描述
 * 进程级配置与生命周期，业务方法仍以 `@zcode/shared` 的协议 schema 为准。
 */
export type PiAgentPermissionMode = "allow" | "ask";

export interface PiAgentServerConfig {
  /** 数据根目录；缺省 `$ZCODE_DATA_BASE_DIR/.zcode/pi-agent` 或 `~/.zcode/pi-agent`。 */
  dataDir?: string;
  /** 非只读 pi 工具是否要求 UI 交互确认；缺省 allow。 */
  permissionMode?: PiAgentPermissionMode;
  /** 结构化诊断开关；只影响 stderr。 */
  debug?: boolean;
  /** 发送前按协议 schema 校验 snapshot/frame；失败即拒绝发送。 */
  strict?: boolean;
}

export interface PiAgentServerProcess {
  /** 读取 stdin 直到 EOF；resolve 表示协议进程已启动，不代表已退出。 */
  start(): Promise<void>;
  /** 有界释放 pi session、topic 订阅和会话索引。幂等。 */
  shutdown(): void;
}

export interface PiAgentStoragePreparation {
  /**
   * 由 Host 以 Worker 方式启动，argv 含 `--prepare-storage`。
   * 前置：stdin/stdout 只用于 `startup/*` 控制帧。
   * 后置：收到 Host 的 `startup/storagePathReady` 后写 `startup/storagePrepared`。
   * 幂等：同一数据根可重复执行；不打开 SQLite、不持有锁。
   */
  run(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<number>;
}

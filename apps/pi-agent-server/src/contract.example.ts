/**
 * pi-agent-server 标准调用示例。
 *
 * 生产入口见 index.ts：`app-server --stdio` 走协议服务；
 * `--prepare-storage` 走 Host 数据库启动握手。
 */
import type { PiAgentServerConfig, PiAgentServerProcess } from "./contract.js";

export function examplePiAgentServer(
  config: PiAgentServerConfig,
  createProcess: (config: PiAgentServerConfig) => PiAgentServerProcess,
): Promise<void> {
  const process = createProcess({ ...config, permissionMode: "ask", strict: true });
  process.start();
  return Promise.resolve();
}

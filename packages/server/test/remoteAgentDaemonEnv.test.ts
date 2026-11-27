import { describe, expect, it } from "vitest";
import {
  buildRemoteAgentDaemonEnvPrefix,
  readRemoteAgentDaemonEnv,
} from "../src/source-server/sourceServerTransportRuntime.js";

// 远端 daemon 由 SSH 一次性命令启动，不会继承桌面进程环境。这里锁定 pi adapter 等
// 自管 Agent 的接线方式：ZCODE_REMOTE_* 只作为桌面侧输入，转成远端命令前缀时
// 必须强制 fallback（service 模式拿不到本次 SSH 环境）并做 shell 转义。
describe("remote agent daemon environment", () => {
  it("没有覆盖配置时不产生前缀", () => {
    expect(readRemoteAgentDaemonEnv({})).toBeNull();
    expect(buildRemoteAgentDaemonEnvPrefix({})).toBe("");
  });

  it("把自管 Agent 配置转成远端环境前缀并强制 fallback", () => {
    expect(
      buildRemoteAgentDaemonEnvPrefix({
        ZCODE_REMOTE_AGENT_SERVER_COMMAND: "/home/u/.zcode/pi-agent/bin/node",
        ZCODE_REMOTE_AGENT_SERVER_ARGS_JSON:
          '["/home/u/.zcode/pi-agent/index.mjs","app-server","--stdio"]',
        ZCODE_REMOTE_AGENT_SERVER_STORAGE_ENTRY: "/home/u/.zcode/pi-agent/index.mjs",
      }),
    ).toBe(
      "ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1 " +
        "ZCODE_AGENT_SERVER_COMMAND='/home/u/.zcode/pi-agent/bin/node' " +
        `ZCODE_AGENT_SERVER_ARGS_JSON='["/home/u/.zcode/pi-agent/index.mjs","app-server","--stdio"]' ` +
        "ZCODE_AGENT_SERVER_STORAGE_ENTRY='/home/u/.zcode/pi-agent/index.mjs' ",
    );
  });

  it("可选字段缺省时只带 command", () => {
    expect(
      buildRemoteAgentDaemonEnvPrefix({
        ZCODE_REMOTE_AGENT_SERVER_COMMAND: "/usr/bin/node",
      }),
    ).toBe("ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1 ZCODE_AGENT_SERVER_COMMAND='/usr/bin/node' ");
  });

  it("单引号按 shell 规则转义", () => {
    expect(
      buildRemoteAgentDaemonEnvPrefix({
        ZCODE_REMOTE_AGENT_SERVER_COMMAND: "/tmp/it's/node",
      }),
    ).toContain(`ZCODE_AGENT_SERVER_COMMAND='/tmp/it'"'"'s/node'`);
  });
});

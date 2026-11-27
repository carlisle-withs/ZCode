#!/usr/bin/env node
/**
 * 打包 pi-agent-server 的远端部署包（Linux x64/arm64）。
 *
 * 远端 workspace 的 Agent 由远端 Host 拉起，无法复用桌面进程的 node_modules。
 * 这里把 esbuild 产物与生产依赖（@earendil-works/*、zod）装进一个独立目录，
 * 再压缩成可上传到远端 ~/.zcode/pi-agent 的 tar.gz。
 *
 * 用法：
 *   pnpm --filter @zcode/pi-agent-server pack:remote -- --target linux-x64
 *   pnpm --filter @zcode/pi-agent-server pack:remote -- --target linux-arm64
 */
import { execFileSync } from "node:child_process";
import { access, chmod, cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageDir, "../..");
const PI_CODING_AGENT_VERSION = "1.6.1";
const ZOD_VERSION = "4.6.5";

function parseTarget(argv) {
  const index = argv.indexOf("--target");
  const value = index >= 0 ? argv[index + 1] : "linux-x64";
  if (!value || !/^linux-(x64|arm64)$/u.test(value)) {
    throw new Error(`unsupported --target ${value ?? ""}; expected linux-x64 or linux-arm64`);
  }
  return value;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const target = parseTarget(process.argv.slice(2));
const remoteDir = join(packageDir, "dist", "remote");
const stagingDir = join(remoteDir, `pi-agent-${target}`);
const archivePath = join(remoteDir, `pi-agent-${target}.tar.gz`);

const log = (...args) => console.log("[pack:remote]", ...args);

async function buildBundle() {
  log("building adapter bundle (target=node22)");
  const esbuildCli = join(repoRoot, "node_modules", "esbuild", "bin", "esbuild");
  execFileSync(
    process.execPath,
    [
      esbuildCli,
      "src/index.ts",
      "--bundle",
      "--platform=node",
      "--target=node22",
      "--format=esm",
      "--outfile=dist/index.mjs",
      "--external:@earendil-works/*",
      "--external:@napi-rs/*",
      "--external:zod",
      "--external:ws",
      "--external:undici",
      "--external:node-pty",
      "--external:ssh2",
    ],
    { cwd: packageDir, stdio: "inherit" },
  );
}

async function installProductionDependencies() {
  log("installing production dependencies");
  await writeFile(
    join(stagingDir, "package.json"),
    `${JSON.stringify(
      {
        name: "zcode-pi-agent-remote",
        private: true,
        type: "module",
        dependencies: {
          "@earendil-works/pi-coding-agent": PI_CODING_AGENT_VERSION,
          zod: ZOD_VERSION,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const args = ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
  // Windows 上 npm 是 .cmd，execFileSync 直接 spawn 会 EINVAL；经 cmd.exe 调用。
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/d", "/s", "/c", `npm ${args.join(" ")}`], {
      cwd: stagingDir,
      stdio: "inherit",
    });
  } else {
    execFileSync("npm", args, { cwd: stagingDir, stdio: "inherit" });
  }
}

async function writeNodeLauncher() {
  // 远端 Host 的 release 自带 Node（版本随 release 变化），用 current.json 解析，
  // 避免把易变的 releases/<id>/runtime/node 路径写进连接配置。
  const nodeLauncher = `#!/bin/sh
ROOT="$HOME/.zcode/server"
RELEASE_DIR=$(sed -n 's/.*"releaseDir"[[:space:]]*:[[:space:]]*"\\([^"\\\\]*\\)".*/\\1/p' "$ROOT/current.json")
if [ -n "$RELEASE_DIR" ] && [ -x "$RELEASE_DIR/runtime/node" ]; then
  exec "$RELEASE_DIR/runtime/node" "$@"
fi
exec node "$@"
`;
  // 直接作为 ZCODE_AGENT_SERVER_COMMAND 使用：默认参数 app-server --stdio 由
  // Host 追加，launcher 负责补上 index.mjs，因此不需要再配置 ARGS_JSON。
  const agentLauncher = `#!/bin/sh
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec "$DIR/node" "$DIR/../index.mjs" "$@" 2>>/tmp/pi-agent.err
`;
  const binDir = join(stagingDir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, "node"), nodeLauncher, "utf8");
  await writeFile(join(binDir, "pi-agent"), agentLauncher, "utf8");
  await chmod(join(binDir, "node"), 0o755);
  await chmod(join(binDir, "pi-agent"), 0o755);
}

async function writeDeployNotes() {
  await writeFile(
    join(stagingDir, "README-deploy.txt"),
    `pi-agent remote deployment (${target})

1. Upload the archive and extract on the remote machine:
   mkdir -p ~/.zcode/pi-agent
   tar -xzf pi-agent-${target}.tar.gz -C ~/.zcode/pi-agent
   chmod +x ~/.zcode/pi-agent/bin/node ~/.zcode/pi-agent/bin/pi-agent

2. Start the desktop with the remote agent override. Paths must be literal
   absolute paths on the remote machine; replace /home/<user> below:
   ZCODE_REMOTE_AGENT_SERVER_COMMAND=/home/<user>/.zcode/pi-agent/bin/pi-agent
   ZCODE_REMOTE_AGENT_SERVER_STORAGE_ENTRY=/home/<user>/.zcode/pi-agent/index.mjs

   Windows + Git Bash: exported POSIX paths are rewritten by MSYS when they
   reach the local ssh client. Start the desktop with MSYS_NO_PATHCONV=1 (or
   MSYS2_ARG_CONV_EXCL='*'), otherwise the remote receives a C:/Program Files/Git
   prefix and the agent fails to spawn.

3. If the remote daemon is already running, stop it once so the override takes effect:
   ~/.zcode/server/bin/zcode stop

4. Reconnect the SSH workspace. Remote pi sessions live under the remote home
   (~/.zcode/pi-agent), and pi credentials/models come from the remote ~/.pi.
   Agent stderr is appended to /tmp/pi-agent.err on the remote.
`,
    "utf8",
  );
}

async function pack() {
  await rm(stagingDir, { recursive: true, force: true });
  await rm(archivePath, { force: true });
  await mkdir(stagingDir, { recursive: true });
  await buildBundle();
  await installProductionDependencies();
  const bundle = join(packageDir, "dist", "index.mjs");
  if (!(await exists(bundle))) throw new Error(`adapter bundle missing: ${bundle}`);
  await cp(bundle, join(stagingDir, "index.mjs"));
  await writeNodeLauncher();
  await writeDeployNotes();
  const tar = process.platform === "win32" ? "tar.exe" : "tar";
  // 归档必须写在 staging 之外：放在被归档目录内会被 tar 判定 file changed。
  // 同时使用相对路径，避免 GNU tar 把绝对 Windows 路径的盘符当成 rsh 主机名。
  const tempArchiveName = `pi-agent-${target}.tar.gz`;
  execFileSync(tar, ["-czf", `../${tempArchiveName}`, "."], {
    cwd: stagingDir,
    stdio: "inherit",
  });
  await rename(join(remoteDir, tempArchiveName), archivePath);
  const { size } = await import("node:fs/promises").then((fs) => fs.stat(archivePath));
  log(`archive: ${archivePath} (${(size / 1024 / 1024).toFixed(1)} MiB)`);
  log("remote install dir: ~/.zcode/pi-agent");
}

await pack();

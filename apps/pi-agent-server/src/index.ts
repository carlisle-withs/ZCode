import { log } from "./util/log.js";

const VERSION = "0.1.0";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`pi-agent-server ${VERSION}\n`);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(helpText());
    return;
  }

  if (argv.includes("--prepare-storage")) {
    const { runPrepareStorage } = await import("./storage.js");
    // The desktop host runs this entry as a Worker and waits for the worker
    // thread to exit. Leaving stdin/readline open keeps the thread alive.
    process.exit(await runPrepareStorage(process.stdin, process.stdout));
  }

  const isProtocol =
    argv[0] === "app-server" || argv[0] === "agent-server" || argv.includes("--stdio");
  if (!isProtocol) {
    process.stderr.write(helpText());
    process.exitCode = 2;
    return;
  }

  const { PiZCodeServer } = await import("./server.js");
  const server = new PiZCodeServer(process.stdin, process.stdout);
  const stop = () => {
    server.shutdown();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await server.start();
  } catch (error) {
    log.error("pi agent server failed to start", {
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    process.exitCode = 1;
  }
}

function helpText(): string {
  return [
    "pi-agent-server — ZCode stdio agent protocol adapter for the pi coding agent",
    "",
    "Usage:",
    "  pi-agent-server app-server --stdio",
    "  pi-agent-server --version",
    "",
    "Environment:",
    "  PI_AGENT_PERMISSION_MODE=ask   ask before non-read-only tools (default: allow)",
    "  PI_AGENT_DEBUG=1               verbose stderr diagnostics",
    "  PI_AGENT_STRICT=1              validate snapshots/frames before sending",
    "  ZCODE_DATA_BASE_DIR=<dir>      data root (default: ~/.zcode)",
    "",
  ].join("\n");
}

void main();

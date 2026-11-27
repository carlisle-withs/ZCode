const PREFIX = "[pi-agent-server]";

function write(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  detail?: unknown,
): void {
  const stamp = new Date().toISOString();
  const suffix = detail === undefined ? "" : ` ${safeStringify(detail)}`;
  process.stderr.write(`${stamp} ${PREFIX} ${level} ${message}${suffix}\n`);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const log = {
  debug: (message: string, detail?: unknown) => {
    if (process.env.PI_AGENT_DEBUG === "1") write("debug", message, detail);
  },
  info: (message: string, detail?: unknown) => write("info", message, detail),
  warn: (message: string, detail?: unknown) => write("warn", message, detail),
  error: (message: string, detail?: unknown) => write("error", message, detail),
};

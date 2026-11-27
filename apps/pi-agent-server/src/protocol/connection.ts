import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import { log } from "../util/log.js";

export type JsonRpcId = string | number;

export interface JsonRpcRequestMessage {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotificationMessage {
  method: string;
  params?: unknown;
}

export type JsonRpcOutgoing =
  | { id: JsonRpcId; result: unknown }
  | { id: JsonRpcId; error: { code: number; message: string; data?: unknown } }
  | { method: string; params?: unknown };

const MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * ZCode stdio frames are LF-delimited JSON. A single U+2028/U+2029 inside a
 * string must not split a frame, so the decoder only splits on \n.
 */
export class NdjsonConnection {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private closed = false;
  private readonly onMessage: (message: JsonRpcRequestMessage | JsonRpcNotificationMessage) => void;
  private readonly onClose: () => void;

  constructor(
    input: Readable,
    private readonly output: Writable,
    handlers: {
      onMessage: (message: JsonRpcRequestMessage | JsonRpcNotificationMessage) => void;
      onClose: () => void;
    },
  ) {
    this.onMessage = handlers.onMessage;
    this.onClose = handlers.onClose;
    input.on("data", (chunk: Buffer | string) => this.handleData(chunk));
    input.once("end", () => this.close());
    input.once("close", () => this.close());
    input.once("error", (error) => {
      log.error("stdin error", { error: error.message });
      this.close();
    });
    output.on("error", (error) => {
      log.error("stdout error", { error: error.message });
      this.close();
    });
  }

  send(message: JsonRpcOutgoing): void {
    if (this.closed) return;
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      log.error("failed to write protocol frame", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  private handleData(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_LINE_BYTES && !this.buffer.includes("\n")) {
      log.error("protocol line exceeds limit; closing connection");
      this.close();
      return;
    }
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.dispatch(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private dispatch(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      log.warn("dropping invalid JSON frame", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as { method?: unknown }).method !== "string"
    ) {
      log.warn("dropping frame without method");
      return;
    }
    this.onMessage(parsed as JsonRpcRequestMessage | JsonRpcNotificationMessage);
  }
}

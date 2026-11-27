import { randomUUID } from "node:crypto";

export function newId(prefix?: string): string {
  return prefix ? `${prefix}-${randomUUID()}` : randomUUID();
}

export function nowMs(): number {
  return Date.now();
}

/** Session title shown by ZCode's sidebar. Keep it single-line and bounded. */
export function deriveTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "New session";
  const normalized = firstLine.replace(/\s+/gu, " ");
  return normalized.length > 80 ? `${normalized.slice(0, 79)}…` : normalized;
}

export function previewText(text: string, max = 120): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

export function asErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

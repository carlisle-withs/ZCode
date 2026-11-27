import {
  COMMANDS_REQUIRING_BASE_REVISION,
  commandAckSchema,
  parseCommandEnvelope,
  type CommandAck,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import type { PiRuntimeManager } from "../runtime/manager.js";
import { asRecord, asWorkspace } from "./legacy.js";
import { log } from "../util/log.js";

export interface CommandContext {
  manager: PiRuntimeManager;
  acks: Map<string, CommandAck>;
}

export async function handleV4Command(context: CommandContext, raw: unknown): Promise<CommandAck> {
  const parsed = parseCommandEnvelope(raw);
  if (!parsed.ok) {
    const rawRecord = asRecord(raw);
    const commandId = typeof rawRecord.commandId === "string" ? rawRecord.commandId : "invalid";
    return commandAckSchema.parse({
      commandId,
      status: "failed",
      reasonCode: "proto.invalidCommand",
      message: parsed.error.issues.map((issue) => issue.message).join("; "),
      revisionAtDecision: 0,
    });
  }
  const envelope = parsed.envelope;
  const known = context.acks.get(envelope.commandId);
  if (known) return { ...known, status: "duplicate" };

  const current = envelope.sessionId ? context.manager.getSession(envelope.sessionId) : undefined;
  if (
    COMMANDS_REQUIRING_BASE_REVISION.has(envelope.type) &&
    envelope.baseRevision !== undefined &&
    envelope.baseRevision !== (current?.projection.currentRevision ?? 0)
  ) {
    return remember(
      context,
      commandAckSchema.parse({
        commandId: envelope.commandId,
        status: "stale",
        reasonCode: "proto.staleRevision",
        revisionAtDecision: current?.projection.currentRevision ?? 0,
      }),
    );
  }

  try {
    return remember(context, await dispatch(context, envelope));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn("v4 command failed", { type: envelope.type, error: message });
    return remember(
      context,
      commandAckSchema.parse({
        commandId: envelope.commandId,
        status: "failed",
        reasonCode: "proto.commandFailed",
        message,
        revisionAtDecision: current?.projection.currentRevision ?? 0,
      }),
    );
  }
}

async function dispatch(context: CommandContext, envelope: CommandEnvelope): Promise<CommandAck> {
  const payload = asRecord(envelope.payload);  const baseAck = {
    commandId: envelope.commandId,
    status: "accepted" as const,
    revisionAtDecision: 0,
  };
  switch (envelope.type) {
    case "createSession": {
      // 远端 Host 不把 workspace 放进 command envelope：Agent 的 cwd 就是该 workspace。
      // 缺省时回落到 process.cwd()，并用 Host 注入的 workspace identity 作为 key，
      // 这样 sessions-index 的订阅方（远端 Host 用 identity 作为 workspaceKey）能对上。
      const identity = process.env.ZCODE_WORKSPACE_IDENTITY?.trim();
      const workspace =
        asWorkspace(envelope.workspace) ??
        asWorkspace({
          workspacePath: process.cwd(),
          ...(identity ? { workspaceKey: identity, workspaceIdentity: identity } : {}),
        });
      if (!workspace) throw new Error("workspace is required");
      const session = context.manager.createSession({
        ...(typeof payload.sessionId === "string" ? { sessionId: payload.sessionId } : {}),
        workspace,
      });
      const firstInput = asRecord(payload.firstInput);
      let input:
        | { delivery: "startNow" | "queue" | "guide"; inputId: string; messageId?: string }
        | undefined;
      if (typeof firstInput.text === "string" && firstInput.text.length > 0) {
        const result = session.sendText({
          text: firstInput.text,
          sourceCommandId: envelope.commandId,
          clientId: envelope.clientId,
          ...(envelope.inputOrigin ? { inputOrigin: envelope.inputOrigin } : {}),
        });
        input = { delivery: result.delivery, inputId: result.inputId };
      }
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
        result: {
          type: "createSession",
          sessionId: session.record.sessionId,
          ...(input ? { input } : {}),
        },
      });
    }
    case "sendText": {
      if (!envelope.sessionId) throw new Error("sessionId is required");
      const result = context.manager.sendText(
        envelope.sessionId,
        {
          text: String(payload.text ?? ""),
          sourceCommandId: envelope.commandId,
          clientId: envelope.clientId,
          ...(envelope.inputOrigin ? { inputOrigin: envelope.inputOrigin } : {}),
        },
        payload.requestedDelivery === "queue" || payload.requestedDelivery === "guide"
          ? payload.requestedDelivery
          : "startNow",
      );
      if (!result) throw new Error("session not found");
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: result.session.projection.currentRevision,
        result: {
          type: "inputAccepted",
          delivery: result.delivery,
          inputId: result.inputId,
        },
      });
    }
    case "stop": {
      const session = requireSession(context.manager, envelope.sessionId);
      await session.stop();
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
      });
    }
    case "compact": {
      const session = requireSession(context.manager, envelope.sessionId);
      await session.compact();
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
      });
    }
    case "switchModelConfig": {
      const session = requireSession(context.manager, envelope.sessionId);
      const ok = await session.switchModel(
        String(payload.provider ?? ""),
        String(payload.model ?? ""),
        typeof payload.thought === "string" ? payload.thought : undefined,
      );
      if (!ok) {
        return commandAckSchema.parse({
          commandId: envelope.commandId,
          status: "rejected",
          reasonCode: "proto.modelUnavailable",
          revisionAtDecision: session.projection.currentRevision,
        });
      }
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
      });
    }
    case "switchCollaborationMode": {
      const session = requireSession(context.manager, envelope.sessionId);
      session.projection.setMode(String(payload.mode ?? "build"));
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
      });
    }
    case "setFollowupMode": {
      const session = requireSession(context.manager, envelope.sessionId);
      session.projection.setFollowupMode(payload.mode === "guide" ? "guide" : "queue");
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
      });
    }
    case "renameSession": {
      const session = requireSession(context.manager, envelope.sessionId);
      await session.rename(String(payload.title ?? "").trim() || "New session");
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
      });
    }
    case "deleteSession": {
      if (envelope.sessionId) context.manager.deleteSession(envelope.sessionId);
      return commandAckSchema.parse(baseAck);
    }
    case "resolveInteraction": {
      const session = requireSession(context.manager, envelope.sessionId);
      const answer = asRecord(payload.answer);
      const optionId =
        typeof answer.optionId === "string"
          ? answer.optionId
          : answer.action === "accept"
            ? "allow"
            : "deny";
      session.resolvePermission(String(payload.interactionId ?? ""), optionId);
      return commandAckSchema.parse({
        ...baseAck,
        revisionAtDecision: session.projection.currentRevision,
        result: {
          type: "resolveInteraction",
          resolvedBy: { clientId: envelope.clientId, optionId },
        },
      });
    }
    case "discardSharedContext":
      return commandAckSchema.parse(baseAck);
    default:
      return commandAckSchema.parse({
        commandId: envelope.commandId,
        status: "rejected",
        reasonCode: "proto.unsupportedCommand",
        message: `pi adapter does not implement ${envelope.type}`,
        revisionAtDecision: envelope.sessionId
          ? (context.manager.getSession(envelope.sessionId)?.projection.currentRevision ?? 0)
          : 0,
      });
  }
}

function requireSession(manager: PiRuntimeManager, sessionId: string | null | undefined) {
  if (!sessionId) throw new Error("sessionId is required");
  const session = manager.getSession(sessionId);
  if (!session) throw new Error(`session not found: ${sessionId}`);
  return session;
}

function remember(context: CommandContext, ack: CommandAck): CommandAck {
  context.acks.set(ack.commandId, ack);
  if (context.acks.size > 2048) {
    const first = context.acks.keys().next().value;
    if (first) context.acks.delete(first);
  }
  return ack;
}

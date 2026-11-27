import {
  V4_NOTIFICATIONS,
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  type ConversationTopicFrame,
  type SessionsIndexTopicFrame,
  type TopicFrameDeliveryKind,
  type WorkspaceConfigTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import { zcodeProtocolNotifications } from "@zcode/shared";
import type { JsonRpcOutgoing } from "../protocol/connection.js";
import { newId } from "../util/ids.js";

/**
 * Encodes logical topic frames into ZCode's physical wire notifications and
 * reports one ready storage state. Kept out of server.ts so protocol dispatch
 * and frame transport can be read independently.
 */
export class OutboundFrames {
  private ordinal = 0;

  constructor(private readonly send: (message: JsonRpcOutgoing) => void) {}

  conversation(frame: ConversationTopicFrame, deliveryKind: TopicFrameDeliveryKind): void {
    this.emitWire(frame, "frame", deliveryKind);
  }

  index(frame: SessionsIndexTopicFrame): void {
    this.emitWire(frame, "index-frame");
  }

  workspaceConfig(frame: WorkspaceConfigTopicFrame): void {
    this.emitWire(frame, "config-frame");
  }

  storageStartup(): void {
    const attemptId = newId("storage");
    const databaseId = "pi-agent-sessions";
    const base = {
      schemaVersion: 1 as const,
      attemptId,
      databaseId,
      databaseKind: "session" as const,
      elapsedMs: 0,
    };
    this.send({
      method: zcodeProtocolNotifications.storageStartup,
      params: { ...base, sequence: 1, phase: "checking" },
    });
    this.send({
      method: zcodeProtocolNotifications.storageStartup,
      params: { ...base, sequence: 2, phase: "ready" },
    });
  }

  private emitWire(
    frame: ConversationTopicFrame | SessionsIndexTopicFrame | WorkspaceConfigTopicFrame,
    idPrefix: string,
    deliveryKind?: TopicFrameDeliveryKind,
  ): void {
    const wires = encodeTopicWireFrames(frame, {
      deliveryKind:
        deliveryKind ??
        (frame.fromSeq === 0 && frame.payload.kind === "snapshot" ? "initial" : "online"),
      topic: frame.topic,
      subscriptionId: frame.subscriptionId,
      logicalFrameId: newId(idPrefix),
      logicalFrameOrdinal: ++this.ordinal,
      measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
    });
    for (const wire of wires) {
      this.send({ method: V4_NOTIFICATIONS.conversationFrame, params: wire });
    }
  }
}

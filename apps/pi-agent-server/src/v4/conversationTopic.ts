import {
  DELIVERY_PROFILES,
  conversationTopicFrameSchema,
  type ConversationDelta,
  type ConversationTopicFrame,
  type DeliveryProfileName,
  type SubscribeAck,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationProjection } from "../projection/conversation.js";
import { newId } from "../util/ids.js";
import { log } from "../util/log.js";

export interface ConversationSubscribeParams {
  connectionId: string;
  base?: { logEpoch: string; seq: number };
  deliveryProfile?: DeliveryProfileName;
}

export interface ConversationSubscribeResult {
  ack: SubscribeAck;
}

interface Subscriber {
  id: string;
  connectionId: string;
  profile: DeliveryProfileName;
  flushMs: number;
  sentSeq: number;
  timer: NodeJS.Timeout | null;
  closed: boolean;
  frameOrdinal: number;
  deliveryKind: "initial" | "online" | "recovery";
}

export type FrameSink = (
  frame: ConversationTopicFrame,
  deliveryKind: TopicFrameDeliveryKind,
) => void;

/**
 * Conversation topic transport shell for one session.
 *
 * The pi adapter owns the authoritative projection; this class owns subscriber
 * watermarks, snapshot/resume selection and the flush timer, mirroring ZCode's
 * delivery profile semantics.
 */
export class ConversationTopic {
  readonly topic: string;
  readonly projection: ConversationProjection;
  private readonly sendFrame: FrameSink;
  private readonly subscribers = new Map<string, Subscriber>();
  private readonly subscriptionByConnection = new Map<string, string>();
  private offProjection: (() => void) | null = null;
  private closed = false;

  constructor(input: {
    sessionId: string;
    projection: ConversationProjection;
    sendFrame: FrameSink;
  }) {
    this.topic = `conversation/${input.sessionId}`;
    this.projection = input.projection;
    this.sendFrame = input.sendFrame;
    this.offProjection = this.projection.subscribe(() => this.scheduleAll());
  }

  subscribe(params: ConversationSubscribeParams): ConversationSubscribeResult {
    const previousId = this.subscriptionByConnection.get(params.connectionId);
    if (previousId) this.unsubscribe(previousId);
    const id = newId("sub");
    const profile = params.deliveryProfile ?? "replayable";
    const subscriber: Subscriber = {
      id,
      connectionId: params.connectionId,
      profile,
      flushMs: DELIVERY_PROFILES[profile].flushWindowMs,
      sentSeq: 0,
      timer: null,
      closed: false,
      frameOrdinal: 0,
      deliveryKind: "initial",
    };
    this.subscribers.set(id, subscriber);
    this.subscriptionByConnection.set(params.connectionId, id);

    const mode = this.canResume(params.base) ? "resume" : "snapshot";
    this.pushInitial(subscriber, params.base, mode);
    return {
      ack: {
        subscriptionId: id,
        mode,
        logEpoch: this.projection.logEpoch,
      },
    };
  }

  resync(
    subscriptionId: string,
    base: { logEpoch: string; seq: number } | null,
    forceSnapshot = false,
  ): SubscribeAck | null {
    const subscriber = this.subscribers.get(subscriptionId);
    if (!subscriber || subscriber.closed) return null;
    const mode = !forceSnapshot && base && this.canResume(base) ? "resume" : "snapshot";
    subscriber.deliveryKind = "recovery";
    // 官方 publisher 在 resync 时必定产出一帧：即使 (base, current] 为空也要发
    // 空 deltas，让客户端凭 recovery delivery 收口 flight；否则 fail-closed 超时。
    this.pushInitial(subscriber, base ?? undefined, mode, true);
    return { subscriptionId, mode, logEpoch: this.projection.logEpoch };
  }

  unsubscribe(subscriptionId: string, connectionId?: string): void {
    const subscriber = this.subscribers.get(subscriptionId);
    if (!subscriber) return;
    if (connectionId && subscriber.connectionId !== connectionId) return;
    subscriber.closed = true;
    if (subscriber.timer) clearTimeout(subscriber.timer);
    this.subscribers.delete(subscriptionId);
    if (this.subscriptionByConnection.get(subscriber.connectionId) === subscriptionId) {
      this.subscriptionByConnection.delete(subscriber.connectionId);
    }
  }

  hasSubscribers(): boolean {
    return this.subscribers.size > 0;
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.offProjection?.();
    this.offProjection = null;
    for (const subscriber of this.subscribers.values()) {
      subscriber.closed = true;
      if (subscriber.timer) clearTimeout(subscriber.timer);
    }
    this.subscribers.clear();
    this.subscriptionByConnection.clear();
  }

  private canResume(base: { logEpoch: string; seq: number } | undefined): boolean {
    if (!base) return false;
    if (base.logEpoch !== this.projection.logEpoch) return false;
    if (base.seq < this.projection.getOldestLogSeq() - 1) return false;
    return base.seq <= this.projection.currentSeq;
  }

  private pushInitial(
    subscriber: Subscriber,
    base: { logEpoch: string; seq: number } | undefined,
    mode: "snapshot" | "resume",
    forceFrame = false,
  ): void {
    if (mode === "snapshot") {
      const snapshot = this.projection.getSnapshot();
      subscriber.sentSeq = snapshot.seq;
      this.send(subscriber, {
        topic: this.topic,
        subscriptionId: subscriber.id,
        fromSeq: 0,
        toSeq: snapshot.seq,
        sentAt: Date.now(),
        payload: { kind: "snapshot", snapshot },
      });
      return;
    }
    const fromSeq = base?.seq ?? 0;
    const entries = this.projection.getLogEntryAfter(fromSeq);
    if (entries.length === 0) {
      subscriber.sentSeq = this.projection.currentSeq;
      // 只有 recovery 需要空帧收口；fresh subscribe 的 resume 与官方一致可不发。
      if (forceFrame) {
        this.send(subscriber, {
          topic: this.topic,
          subscriptionId: subscriber.id,
          fromSeq: fromSeq,
          toSeq: this.projection.currentSeq,
          sentAt: Date.now(),
          payload: { kind: "deltas", deltas: [] },
        });
      }
      return;
    }
    const deltas: ConversationDelta[] = [];
    let toSeq = fromSeq;
    for (const entry of entries) {
      deltas.push(...entry.deltas);
      toSeq = entry.seq;
    }
    subscriber.sentSeq = toSeq;
    this.send(subscriber, {
      topic: this.topic,
      subscriptionId: subscriber.id,
      fromSeq,
      toSeq,
      sentAt: Date.now(),
      payload: { kind: "deltas", deltas },
    });
  }

  private scheduleAll(): void {
    if (this.closed) return;
    for (const subscriber of this.subscribers.values()) {
      if (subscriber.closed || subscriber.timer) continue;
      subscriber.timer = setTimeout(() => {
        subscriber.timer = null;
        this.flush(subscriber);
      }, subscriber.flushMs);
    }
  }

  private flush(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    const entries = this.projection.getLogEntryAfter(subscriber.sentSeq);
    if (entries.length === 0) return;
    const deltas: ConversationDelta[] = [];
    let toSeq = subscriber.sentSeq;
    for (const entry of entries) {
      deltas.push(...entry.deltas);
      toSeq = entry.seq;
    }
    const frame: ConversationTopicFrame = {
      topic: this.topic,
      subscriptionId: subscriber.id,
      fromSeq: subscriber.sentSeq,
      toSeq,
      sentAt: Date.now(),
      payload: { kind: "deltas", deltas },
    };
    subscriber.sentSeq = toSeq;
    subscriber.deliveryKind = "online";
    this.send(subscriber, frame);
  }

  private send(subscriber: Subscriber, frame: ConversationTopicFrame): void {
    subscriber.frameOrdinal += 1;
    if (process.env.PI_AGENT_STRICT === "1") {
      const parsed = conversationTopicFrameSchema.safeParse(frame);
      if (!parsed.success) {
        log.error("conversation frame failed schema validation", {
          issues: parsed.error.issues.slice(0, 8),
        });
        return;
      }
    }
    // deliveryKind 是 wire 级字段：UI 靠它区分 initial/online/recovery，
    // 缺失会把 recovery 帧当 online 丢弃，最终触发 recoveryFrameTimedOut。
    this.sendFrame(frame, subscriber.deliveryKind);
  }
}

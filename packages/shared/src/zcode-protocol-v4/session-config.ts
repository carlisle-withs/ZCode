import { z } from "zod";
import { modelSelectionSchema } from "../model-selection.js";

// ── config──
export const runtimeModelOptionSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    name: z.string().min(1),
    /** Runtime reasoning levels; the picker encodes them as `provider/model$level`. */
    levels: z.array(z.string().min(1)).optional(),
    defaultLevel: z.string().min(1).optional(),
  })
  .strict();
export type RuntimeModelOption = z.infer<typeof runtimeModelOptionSchema>;

export const sessionConfigStateSchema = z.object({
  /** Session 接受并持久化的稀疏选择意图；provider/model/thought 仅为 UI effective 投影。 */
  modelSelection: modelSelectionSchema.optional(),
  provider: z.string(),
  model: z.string(),
  thought: z.string(),
  // 思考档位是当前模型的能力，不是 workspace/UI 偏好。
  // default 仅用于兼容旧快照；新 agent 必须从 runtime 投影实际集合。
  thoughtLevels: z.array(z.string()).default([]),
  followupMode: z.enum(["queue", "guide"]),
  // additive（冻结面演进，同 meta 的裁决口径）：agent 协作模式（core CollaborationMode）。
  // 必须带 default 才不破坏旧快照/旧发送端的解析；投影经 SessionModeChanged 事件更新。
  mode: z.string().default("build"),
  planEnabled: z.boolean().optional(),
  /** 明确审批结果；草稿按 interactionId 消费一次，普通 mode 更新不重置它。 */
  permissionGrant: z.object({ interactionId: z.string().min(1) }).optional(),
  /** 最近工具转换的关联，供草稿定向同步；不新增可见历史事件。 */
  planTransition: z
    .object({
      toolCallId: z.string(),
      planEnabled: z.boolean(),
    })
    .optional(),
  /**
   * additive：运行时自行管理模型选择（例如 pi adapter），客户端不展示
   * ZCode Provider 模型选择器，也不按 ZCode Registry 判定会话模型失效。
   * 缺省 = true，保持旧客户端与官方 CLI 行为。
   */
  runtimeModelSelection: z.boolean().optional(),
  /** additive：runtime 提供的模型目录；客户端据此构建模型选择器。 */
  runtimeModels: z.array(runtimeModelOptionSchema).optional(),
});
export type SessionConfigState = z.infer<typeof sessionConfigStateSchema>;

export const sessionModelTransitionSchema = z.object({
  eventId: z.string().min(1),
  origin: z.literal("registryFallback"),
  from: z.object({
    provider: z.string(),
    model: z.string(),
  }),
  to: z.object({
    provider: z.string(),
    model: z.string(),
  }),
});
export type SessionModelTransition = z.infer<typeof sessionModelTransitionSchema>;

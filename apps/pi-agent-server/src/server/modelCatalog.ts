import type { WorkspaceConfigState } from "@zcode/shared/zcode-protocol-v4";
import { log } from "../util/log.js";

export interface PiModelLike {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  /** pi 的档位映射：键为 ThinkingLevel，null 表示该模型不支持。 */
  thinkingLevelMap?: Partial<Record<string, string | null>>;
}

/** 与 pi-ai `getSupportedThinkingLevels` 同口径，去掉 "off" 以保持现有档位语义。 */
export function resolveSupportedThinkingLevels(model: PiModelLike): string[] {
  if (model.reasoning !== true) return [];
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
  return levels
    .filter((level) => {
      const mapped = model.thinkingLevelMap?.[level];
      if (mapped === null) return false;
      if (level === "xhigh" || level === "max") return mapped !== undefined;
      return true;
    })
    .filter((level) => level !== "off");
}

export function resolveDefaultThinkingLevel(levels: readonly string[]): string | undefined {
  if (levels.includes("medium")) return "medium";
  return levels[0];
}

interface PiModelRuntimeLike {
  getModels(): readonly PiModelLike[];
  getAvailable?(): Promise<readonly PiModelLike[]>;
}

export interface CurrentModelConfig {
  provider: string;
  model: string;
  thought: string;
}

let modelRuntimePromise: Promise<PiModelRuntimeLike | null> | null = null;

export async function loadPiModels(): Promise<readonly PiModelLike[]> {
  if (!modelRuntimePromise) {
    modelRuntimePromise = import("@earendil-works/pi-coding-agent")
      .then((mod) => mod.ModelRuntime.create() as unknown as Promise<PiModelRuntimeLike>)
      .catch((error) => {
        log.warn("pi model runtime unavailable", {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
  }
  const runtime = await modelRuntimePromise;
  if (!runtime) return [];
  const available = runtime.getAvailable ? await runtime.getAvailable().catch(() => []) : [];
  return available.length > 0 ? available : runtime.getModels();
}

/**
 * The V4 composer reads workspace-config model options. Pi's reasoning models
 * are addressed as `provider/model$level`; the task index stores the same
 * suffix, so publish both base and level-qualified values.
 */
export function buildWorkspaceConfigState(
  models: readonly PiModelLike[],
  current: CurrentModelConfig | null,
): WorkspaceConfigState {
  const baseCurrent = current
    ? `${current.provider}/${current.model}`
    : models[0]
      ? `${models[0].provider}/${models[0].id}`
      : "";
  const thought = current?.thought && current.thought !== "off" ? current.thought : null;
  const currentValue = thought && baseCurrent ? `${baseCurrent}$${thought}` : baseCurrent;
  const modelOptions = models.flatMap((model) => {
    const value = `${model.provider}/${model.id}`;
    const name = model.name || model.id;
    const levels = resolveSupportedThinkingLevels(model);
    const base = {
      value,
      name,
      description: model.provider,
      modelProviderId: model.provider,
      modelProviderName: model.provider,
    };
    if (levels.length === 0) return [base];
    return [
      ...levels.map((level) => ({
        ...base,
        value: `${value}$${level}`,
        name: `${name} (${level})`,
        modelThoughtLevels: levels,
        modelDefaultThoughtLevel: resolveDefaultThinkingLevel(levels),
      })),
      base,
    ];
  });

  const configOptions: WorkspaceConfigState["configOptions"] = [];
  if (modelOptions.length > 0) {
    configOptions.push({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: modelOptions,
    });
  }
  configOptions.push({
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "build",
    options: [
      { value: "build", name: "Build" },
      { value: "plan", name: "Plan" },
      { value: "yolo", name: "Full access" },
    ],
  });
  return { configOptions, slashCommands: [] };
}

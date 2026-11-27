import { useEffect, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import type { RuntimeModelOption } from "@zcode/shared/zcode-protocol-v4";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { buildRuntimeModelSelectGroups } from "@/lib/modelSelectionGroups.js";

export interface RuntimeModelSelectProps {
  options: readonly RuntimeModelOption[];
  value: string;
  disabled?: boolean;
  onSelect: (providerId: string, modelId: string, reasoningLevel?: string) => void;
}

/**
 * pi/替代 runtime 的模型选择器。和 ZCode Provider 的 ModelConfigSelect 分开：
 * 值来自 runtime 自己的目录，选择后只发 switchModelConfig。
 */
export function RuntimeModelSelect({
  options,
  value,
  disabled = false,
  onSelect,
}: RuntimeModelSelectProps) {
  const { intl } = useZCodeIntl();
  const groups = buildRuntimeModelSelectGroups(options);
  // 草稿态的 runtime 模型不在 snapshot 里，父组件的 draftConfig 更新可能晚于一次
  // 渲染；先用本地选择值把标签切过去，等权威值到达再清掉。
  const [optimisticValue, setOptimisticValue] = useState<string | null>(null);
  useEffect(() => {
    setOptimisticValue(null);
  }, [value]);
  const matchesCatalog = (candidate: string | null): candidate is string =>
    Boolean(candidate) &&
    groups.some((group) => group.items.some((item) => item.value === candidate));
  const shownValue = matchesCatalog(optimisticValue)
    ? optimisticValue
    : matchesCatalog(value)
      ? value
      : (optimisticValue ?? value);
  const currentItem = groups
    .flatMap((group) => group.items)
    .find((item) => item.value === shownValue);
  const label = currentItem?.name ?? intl.formatMessage({ id: "chat.toolbar.model.label" });

  const handleValueChange = (next: string) => {
    setOptimisticValue(next);
    const dollar = next.lastIndexOf("$");
    const base = dollar > 0 ? next.slice(0, dollar) : next;
    const level = dollar > 0 ? next.slice(dollar + 1) : undefined;
    const slash = base.indexOf("/");
    if (slash <= 0) return;
    onSelect(base.slice(0, slash), base.slice(slash + 1), level);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="runtime-model-select-trigger"
          className={cn("h-7 min-w-0 max-w-48 gap-1 px-2 text-ui-sm", disabled && "opacity-50")}
        >
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-foreground-subtle" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 w-56 overflow-y-auto">
        <DropdownMenuRadioGroup value={shownValue} onValueChange={handleValueChange}>
          {groups.map((group) => (
            <DropdownMenuGroup key={group.key}>
              <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
              {group.items.map((item) => (
                <DropdownMenuRadioItem
                  key={item.key}
                  value={item.value}
                  data-testid={`runtime-model-option-${item.value}`}
                >
                  {item.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          ))}
          {groups.length === 0 ? (
            <DropdownMenuItem disabled>
              {intl.formatMessage({ id: "chat.toolbar.model.label" })}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

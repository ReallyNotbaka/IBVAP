import type { KeyboardEvent, ReactNode } from "react";
import { GlassLens } from "@/components/liquid-glass";
import { handleTabListKeyDown } from "../../lib/a11y";

export interface GlassTabBarOption<T extends string> {
  value: T;
  id?: string;
  controls?: string;
  label: ReactNode;
  icon?: ReactNode;
  testId?: string;
}

export interface GlassTabBarProps<T extends string> {
  options: readonly GlassTabBarOption<T>[];
  value: T;
  onValueChange: (value: T) => void;
  ariaLabel: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}

const SIZE_CLASSES: Record<"sm" | "md" | "lg", string> = {
  sm: "h-7 px-3 text-xs gap-1.5 [&_svg]:size-3.5",
  md: "h-8 px-3.5 text-[13px] gap-1.5 [&_svg]:size-4",
  lg: "h-10 px-4 text-sm gap-2 [&_svg]:size-4",
};

/** Accessible ARIA tablist backed by Liquid Glass UI's sliding GlassLens. */
export function GlassTabBar<T extends string>({
  options,
  value,
  onValueChange,
  ariaLabel,
  size = "md",
  className = "",
}: GlassTabBarProps<T>) {
  const orderedValues = options.map((o) => o.value);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    handleTabListKeyDown(e, orderedValues, value, (next) => {
      onValueChange(next);
      const nextOpt = options.find((o) => o.value === next);
      if (nextOpt?.id) {
        requestAnimationFrame(() => document.getElementById(nextOpt.id!)?.focus());
      }
    });
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-glass-host=""
      onKeyDown={onKeyDown}
      className={`relative isolate inline-flex flex-wrap items-center gap-1 rounded-full bg-black/[0.06] p-1 dark:bg-white/[0.08] ${className}`}
    >
      <GlassLens value={value} />
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            id={opt.id}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={opt.controls}
            tabIndex={selected ? 0 : -1}
            data-testid={opt.testId}
            onClick={() => onValueChange(opt.value)}
            className={`relative inline-flex cursor-pointer items-center justify-center rounded-full font-semibold whitespace-nowrap transition-colors duration-200 outline-none [[data-glass-moving]_&]:transition-none select-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] [&_svg]:shrink-0 ${SIZE_CLASSES[size]} ${
              selected
                ? "text-neutral-900 dark:text-white [[data-glass-traveling]_&]:text-neutral-500 dark:[[data-glass-traveling]_&]:text-neutral-400"
                : "text-[var(--ink-muted)] hover:text-[var(--ink-strong)]"
            }`}
          >
            {selected && (
              <span
                aria-hidden
                data-glass-highlight=""
                className="absolute inset-0 rounded-full bg-white shadow-xs dark:bg-neutral-700 [[data-glass-moving]_&]:opacity-0"
              />
            )}
            {opt.icon && <span className="relative z-20 flex">{opt.icon}</span>}
            <span className="relative z-20">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

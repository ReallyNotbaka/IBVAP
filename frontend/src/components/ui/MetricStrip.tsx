import type { ReactNode } from "react";

export interface MetricCellProps {
  label: string;
  value: ReactNode;
  meta?: ReactNode;
  tone?: "default" | "ok" | "warn" | "signal" | "accent";
}

const VALUE_TONES: Record<NonNullable<MetricCellProps["tone"]>, string> = {
  default: "text-[var(--ink-strong)]",
  ok: "text-[var(--ok)]",
  warn: "text-[var(--warn)]",
  signal: "text-[var(--signal)]",
  accent: "text-[var(--accent)]",
};

export function MetricCell({
  label,
  value,
  meta,
  tone = "default",
}: MetricCellProps) {
  return (
    <div className="ui-ruled-cell flex flex-col justify-between gap-1.5">
      <div className="text-xs font-semibold text-[var(--ink-muted)]">
        {label}
      </div>
      <div
        className={`font-mono text-base font-bold tracking-tight ${VALUE_TONES[tone]}`}
      >
        {value}
      </div>
      {meta && (
        <div className="font-mono text-[11px] text-[var(--ink-subtle)] truncate">
          {meta}
        </div>
      )}
    </div>
  );
}

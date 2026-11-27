import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: string;
  subtitle: string;
  icon: ReactNode;
  iconTone?: "default" | "accent" | "signal" | "ok";
  badge?: ReactNode;
  actions?: ReactNode;
}

const ICON_TONES: Record<NonNullable<PageHeaderProps["iconTone"]>, string> = {
  default: "bg-[var(--bg-elevated)] border-[var(--line-strong)] text-[var(--ink-strong)]",
  accent: "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]",
  signal: "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--signal)]",
  ok: "bg-[var(--ok-soft)] border-[var(--ok-border)] text-[var(--ok)]",
};

export function PageHeader({
  title,
  subtitle,
  icon,
  iconTone = "default",
  badge,
  actions,
}: PageHeaderProps) {
  return (
    <div className="ui-page-header">
      <div className="flex items-start gap-3.5 min-w-0">
        <div
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--r-control)] border ${ICON_TONES[iconTone]}`}
        >
          {icon}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-2xl font-bold tracking-[-0.025em] text-[var(--ink-strong)] leading-tight">
              {title}
            </h1>
            {badge}
          </div>
          <p className="mt-1 text-[13px] text-[var(--ink-muted)] leading-snug">
            {subtitle}
          </p>
        </div>
      </div>

      {actions && (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      )}
    </div>
  );
}

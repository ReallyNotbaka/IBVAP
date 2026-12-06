import { useState } from "react";
import { GlassButton } from "@/components/liquid-glass";
import { useEvents } from "../lib/api";
import { ChevronDownIcon, ChevronUpIcon } from "./Icons";

const NOISY_FOV_TYPES_LIST = ["target_entered", "target_exited", "target_lost"];
const NOISY_FOV_TYPES = new Set(NOISY_FOV_TYPES_LIST);

export function AlertRail({ limit = 10 }: { limit?: number }) {
  const { data: rawEvents = [] } = useEvents({
    limit: limit <= 10 ? 25 : 50,
    exclude_types: NOISY_FOV_TYPES_LIST,
    include_acknowledged: false,
  });
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [expandedCount, setExpandedCount] = useState(false);

  const events = rawEvents
    .filter((ev) => !ev.acknowledged && !NOISY_FOV_TYPES.has((ev.event_type || "").toLowerCase()))
    .filter((ev, idx, arr) => {
      if (idx === 0) return true;
      const prev = arr[idx - 1];
      if (!prev) return true;
      return !(
        prev.event_type === ev.event_type &&
        prev.camera_id === ev.camera_id &&
        prev.zone_id === ev.zone_id
      );
    });

  const show = expandedCount ? events : events.slice(0, limit);
  const latestEvent = events[0];

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-[var(--line)] bg-[var(--bg-surface)]">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              events.length > 0 ? "bg-[var(--signal)]" : "bg-[var(--ok)]"
            }`}
          />
          <h2 className="text-xs font-bold tracking-tight text-[var(--ink-strong)] truncate">
            Security Alerts
          </h2>
          <span className="ui-badge shrink-0">{events.length}</span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!isCollapsed && events.length > limit && (
            <button
              type="button"
              onClick={() => setExpandedCount((v) => !v)}
              className="text-xs text-[var(--accent)] hover:underline font-semibold whitespace-nowrap cursor-pointer"
            >
              {expandedCount ? `Top ${limit}` : "View all"}
            </button>
          )}

          <GlassButton
            type="button"
            size="sm"
            material="clear"
            onClick={() => setIsCollapsed((v) => !v)}
            data-testid="toggle-alert-rail"
            title={isCollapsed ? "Show activity" : "Hide activity"}
            icon={
              isCollapsed ? (
                <ChevronDownIcon className="w-3 h-3 text-[var(--ink-muted)]" />
              ) : (
                <ChevronUpIcon className="w-3 h-3 text-[var(--ink-muted)]" />
              )
            }
            iconPosition="end"
          >
            {isCollapsed ? "Show activity" : "Hide activity"}
          </GlassButton>
        </div>
      </div>

      {isCollapsed && latestEvent && (
        <div className="px-3.5 py-2 text-xs text-[var(--ink-muted)] flex items-center justify-between border-b border-[var(--line)] bg-[var(--bg-elevated)]">
          <span className="truncate">
            Latest:{" "}
            <strong className="font-semibold text-[var(--ink-strong)]">
              {latestEvent.event_type.replace(/_/g, " ").toUpperCase()}
            </strong>
          </span>
          {latestEvent.confidence !== undefined && (
            <span className="font-mono">{Math.round(latestEvent.confidence * 100)}%</span>
          )}
        </div>
      )}

      {!isCollapsed && (
        <div className="flex-1 min-h-0 overflow-y-auto p-3">
          <div className="space-y-1.5">
            {events.length === 0 ? (
              <div className="text-xs text-[var(--ink-subtle)] py-8 text-center">
                No security incidents — perimeter clear
              </div>
            ) : (
              show.map((ev) => {
                const type = ev.event_type.toLowerCase();
                const isWatchlist = type.includes("watchlist") || type.includes("suspect");
                const isIntrusion = type.includes("intrusion");
                const isNight = type.includes("night");
                const isPriority = isWatchlist || isIntrusion || isNight;

                return (
                  <div
                    key={ev.id}
                    className={`flex items-center justify-between gap-2 rounded-[var(--r-control)] border px-3 py-2 text-xs transition-colors ${
                      isPriority
                        ? "border-[var(--signal-border)] bg-[var(--signal-soft)]"
                        : "border-[var(--line)] bg-[var(--bg-elevated)]"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`ui-badge shrink-0 uppercase ${
                          isPriority ? "ui-badge-signal" : ""
                        }`}
                      >
                        {ev.event_type.replace(/_/g, " ")}
                      </span>
                      <span className="font-medium text-[var(--ink)] truncate">
                        {ev.explanation?.suspect_name
                          ? ev.explanation.suspect_name
                          : ev.zone_id
                          ? `Zone: ${ev.zone_id}`
                          : "Perimeter"}
                      </span>
                    </div>

                    {ev.confidence !== undefined && (
                      <span className="text-[11px] font-mono text-[var(--ink-muted)] shrink-0">
                        {Math.round(ev.confidence * 100)}%
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

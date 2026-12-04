import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { isAudioMuted, setAudioMuted } from "../lib/audio";
import { useWatchlist, useModels } from "../lib/api";
import { ThemeToggle } from "./ThemeToggle";
import { ArrowLeftIcon, CameraIcon, CpuIcon, CrosshairIcon, SettingsIcon, VolumeIcon, VolumeMuteIcon } from "./Icons";

const items = [
  { to: "/", label: "Overview" },
  { to: "/alerts", label: "Alerts" },
  { to: "/health", label: "Health" },
];

export function Topbar({
  onAddPhone,
  onOpenWatchlist,
  onOpenModels,
  onOpenSettings,
}: {
  onAddPhone: () => void;
  onOpenWatchlist?: () => void;
  onOpenModels?: () => void;
  onOpenSettings?: () => void;
}) {
  const loc = useLocation();
  const isCockpit = loc.pathname === "/" || loc.pathname.startsWith("/connect");
  const showBack = loc.pathname !== "/";
  const { data: suspects = [] } = useWatchlist();
  const { data: modelData } = useModels();
  const activeModel = modelData?.active_model || "yolo26m";
  const [muted, setMuted] = useState<boolean>(() => isAudioMuted());

  const handleToggleAudio = () => {
    const next = !muted;
    setAudioMuted(next);
    setMuted(next);
  };

  return (
    <header className="topbar">
      <div className="flex items-center gap-2 sm:gap-3.5 min-w-0 flex-wrap">
        <Link
          to="/"
          aria-label="IBVAP landing page"
          data-testid="brand-home"
          className="brand"
        >
          <svg
            viewBox="0 0 24 24"
            className="h-6 w-6 shrink-0"
            aria-hidden="true"
          >
            <rect
              x="2"
              y="2"
              width="20"
              height="20"
              rx="4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              opacity="0.35"
            />
            <path
              d="M6 9V6h3M15 6h3v3M6 15v3h3M15 18h3v-3"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="square"
            />
            <circle cx="12" cy="12" r="2.2" fill="var(--accent)" />
          </svg>
          <span className="brand-lockup">
            <span className="brand-name">IBVAP</span>
            <span className="brand-subtitle hidden sm:block">PERIMETER ANALYTICS</span>
          </span>
        </Link>

        {showBack && (
          <Link
            to="/"
            data-testid="back-to-overview"
            aria-label="Back to overview"
            className="ui-btn ui-btn-compact"
          >
            <ArrowLeftIcon className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Back</span>
          </Link>
        )}

        <nav className="topbar-nav" aria-label="Primary">
          {items.map((it) => {
            const active = it.to === "/" ? isCockpit : loc.pathname === it.to;
            return (
              <Link
                key={it.to}
                to={it.to}
                aria-current={active ? "page" : undefined}
                className={active ? "topbar-link active" : "topbar-link"}
              >
                {it.label}
              </Link>
            );
          })}
        </nav>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap">
        <button
          type="button"
          onClick={onOpenModels}
          data-testid="topbar-model-btn"
          className="ui-btn ui-btn-compact"
          title="Model selector"
        >
          <CpuIcon className="w-3.5 h-3.5 text-[var(--accent)]" />
          <span className="font-mono text-xs uppercase font-semibold">{activeModel}</span>
        </button>

        <button
          type="button"
          onClick={onOpenWatchlist}
          data-testid="topbar-watchlist-btn"
          className="ui-btn ui-btn-compact"
          title="Watchlist registry"
        >
          <CrosshairIcon className="w-3.5 h-3.5 text-[var(--signal)]" />
          <span>Watchlist</span>
          {suspects.length > 0 && (
            <span className="ui-badge ui-badge-signal">{suspects.length}</span>
          )}
        </button>

        <button
          type="button"
          onClick={handleToggleAudio}
          data-testid="topbar-audio-toggle"
          aria-pressed={muted}
          aria-label={muted ? "Unmute alert audio" : "Mute alert audio"}
          title={muted ? "Unmute alert audio" : "Mute alert audio"}
          className={`ui-btn ui-btn-compact ui-btn-icon ${
            muted ? "text-[var(--ink-subtle)]" : ""
          }`}
        >
          {muted ? (
            <VolumeMuteIcon className="w-3.5 h-3.5" />
          ) : (
            <VolumeIcon className="w-3.5 h-3.5" />
          )}
        </button>

        <ThemeToggle idPrefix="topbar" className="ui-btn ui-btn-compact ui-btn-icon" />

        {onOpenSettings && (
          <button
            type="button"
            onClick={onOpenSettings}
            data-testid="topbar-settings-btn"
            className="ui-btn ui-btn-compact ui-btn-icon"
            title="C2 & Detection Settings"
            aria-label="C2 & Engine Settings"
          >
            <SettingsIcon className="w-3.5 h-3.5" />
          </button>
        )}

        <button
          type="button"
          onClick={onAddPhone}
          data-testid="cta-connect-phone-topbar"
          className="ui-btn-primary ui-btn-compact"
          title="Add camera"
          aria-label="Add CCTV or IP camera"
        >
          <CameraIcon className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Add camera</span>
        </button>
      </div>
    </header>
  );
}

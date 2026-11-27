import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useMilitarySitrep } from "../lib/api";
import { ModalShell } from "./ui/ModalShell";
import { MetricCell } from "./ui/MetricStrip";

export interface MilitarySitrepModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const MilitarySitrepModal = memo(function MilitarySitrepModal({
  isOpen,
  onClose,
}: MilitarySitrepModalProps) {
  const { data: sitrep, isLoading, isError, error, refetch, isFetching } = useMilitarySitrep(isOpen);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOpen) {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopied(false);
      setCopyError("");
    }
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [isOpen]);

  const handleCopy = useCallback(() => {
    if (!sitrep?.formatted_text) return;
    setCopyError("");
    if (!navigator.clipboard?.writeText) {
      setCopyError("Clipboard copy is unavailable in this browser.");
      return;
    }
    navigator.clipboard
      .writeText(sitrep.formatted_text)
      .then(() => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        setCopied(true);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 2000);
      })
      .catch(() => {
        setCopyError("Failed to copy SITREP to clipboard.");
      });
  }, [sitrep?.formatted_text]);

  const handleDownload = useCallback(() => {
    if (!sitrep?.formatted_text) return;
    const blob = new Blob([sitrep.formatted_text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `SITREP_${sitrep.dtg.replace(/\s+/g, "_")}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [sitrep]);

  if (!isOpen) return null;

  const threatBadgeClass =
    sitrep?.threat_posture === "RED"
      ? "ui-badge ui-badge-signal"
      : sitrep?.threat_posture === "AMBER"
      ? "ui-badge ui-badge-warn"
      : "ui-badge ui-badge-ok";

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Military Situation Report (SITREP)"
      subtitle={`STANAG Automated Incident Intelligence · DTG: ${sitrep?.dtg || "--"}`}
      badge={
        <span className={threatBadgeClass}>
          POSTURE: {sitrep?.threat_posture || "ASSESSING"}
        </span>
      }
      headerActions={
        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isFetching}
          className="ui-btn ui-btn-compact"
        >
          {isFetching ? "Generating..." : "Regenerate"}
        </button>
      }
      maxWidth="56rem"
      footer={
        <>
          <span className="text-[11px] font-mono text-[var(--ink-muted)]">
            STATION: {sitrep?.unit_station || "--"}
          </span>
          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={handleCopy}
              className="ui-btn"
            >
              {copied ? "✓ Copied to Clipboard" : "Copy SITREP (STANAG)"}
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="ui-btn-primary"
            >
              Download Report (.txt)
            </button>
          </div>
        </>
      }
    >
      <div className="space-y-4">
        {sitrep && (
          <div className="ui-ruled-grid grid-cols-2 sm:grid-cols-4">
            <MetricCell label="Active Targets" value={sitrep.total_active_tracks} />
            <MetricCell
              label="Breaches / Incursions"
              tone={sitrep.critical_breaches > 0 ? "signal" : "default"}
              value={sitrep.critical_breaches}
            />
            <MetricCell
              label="Watchlist Matches"
              tone={sitrep.watchlist_hits > 0 ? "warn" : "default"}
              value={sitrep.watchlist_hits}
            />
            <MetricCell
              label="Vehicles Tracked"
              tone="accent"
              value={sitrep.vehicles_tracked}
            />
          </div>
        )}

        {/* Formatted Report Body */}
        {copyError && (
          <div role="alert" className="text-xs font-mono text-[var(--signal)]">
            {copyError}
          </div>
        )}
        <div className="ui-well min-h-[260px] max-h-[420px] overflow-y-auto p-4 font-mono text-xs text-[var(--ink-strong)] leading-relaxed select-text">
          {isLoading ? (
            <div className="flex items-center justify-center h-48 text-[var(--ink-muted)]">
              Aggregating sector sensor feeds and synthesizing military SITREP...
            </div>
          ) : isError ? (
            <div role="alert" className="flex flex-col items-center justify-center h-48 gap-3 text-[var(--signal)]">
              <span>{error instanceof Error && error.message ? error.message : "Failed to generate SITREP."}</span>
              <button type="button" onClick={() => void refetch()} className="ui-btn ui-btn-compact">
                Retry
              </button>
            </div>
          ) : (
            <pre className="whitespace-pre-wrap font-mono text-[11px] sm:text-xs">
              {sitrep?.formatted_text}
            </pre>
          )}
        </div>
      </div>
    </ModalShell>
  );
});

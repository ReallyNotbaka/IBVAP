import { memo, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { Box } from "./OverlayCanvas";
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  CrosshairIcon,
  FaceIcon,
  LicensePlateIcon,
  UserIcon,
} from "./Icons";

export interface TargetInspectorProps {
  box: Box;
  thumbnail?: string | null | undefined;
  style?: CSSProperties | undefined;
  onClose: () => void;
  onPutOnWatchlist: () => void;
}

export const TargetInspector = memo(function TargetInspector({
  box,
  thumbnail,
  style,
  onClose,
  onPutOnWatchlist,
}: TargetInspectorProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
  }, [box.trackId, box.plateText, box.label]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);
  const isFace = box.label.toLowerCase() === "face";
  const isPlate = Boolean(box.isPlate || box.label.startsWith("NUMBER PLATE"));

  let plateText: string | null = box.plateText || null;
  if (!plateText) {
    if (isPlate) {
      const m = box.label.match(/NUMBER PLATE:\s*([^\s]+)/i);
      if (m?.[1]) {
        plateText = m[1];
      } else if (box.label && box.label.toUpperCase() !== "NUMBER PLATE") {
        plateText = box.label;
      }
    } else {
      const m = box.label.match(/\[([A-Z0-9]+)\]/i);
      if (m?.[1]) plateText = m[1];
    }
  }

  const displayLabel = box.vehicleClass
    ? `${box.vehicleClass.toUpperCase()} (ANPR)`
    : isPlate
    ? "NUMBER PLATE"
    : box.targetName ||
      box.label
        .replace(/^(MATCH|SUSPECT|WATCHLIST|TARGET|CRITICAL):\s*/i, "")
        .replace(/^\[|\]$/g, "");

  return (
    <div
      className="inspector-card absolute z-50 w-64 p-3.5"
      style={style}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        title="Close Inspector"
        className="ui-btn ui-btn-ghost ui-btn-compact ui-btn-icon absolute top-2 right-2 !min-h-7 !min-w-7"
      >
        <CloseIcon className="w-3.5 h-3.5" />
      </button>

      <div className="flex items-start gap-3 mb-3">
        <div className="h-14 w-14 rounded-[var(--r-control)] overflow-hidden bg-[var(--bg-recessed)] border border-[var(--line)] shrink-0 flex items-center justify-center">
          {thumbnail ? (
            <img src={thumbnail} alt="Target crop" className="h-full w-full object-cover" />
          ) : isPlate ? (
            <LicensePlateIcon className="w-6 h-6 text-[var(--warn)]" />
          ) : isFace ? (
            <FaceIcon className="w-6 h-6 text-[var(--ink-muted)]" />
          ) : (
            <UserIcon className="w-6 h-6 text-[var(--ink-muted)]" />
          )}
        </div>
        <div className="min-w-0 flex-1 pr-5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-bold uppercase tracking-tight text-[var(--ink-strong)]">
              {displayLabel}
            </span>
            {box.trackId && (
              <span className="ui-badge">#{box.trackId}</span>
            )}
          </div>

          {isPlate ? (
            <div className="mt-1">
              {plateText ? (
                <span className="ui-badge ui-badge-warn tracking-widest font-bold">
                  {plateText}
                </span>
              ) : (
                <span className="text-[11px] font-mono text-[var(--ink-subtle)] italic">
                  Detecting...
                </span>
              )}
            </div>
          ) : plateText ? (
            <div className="mt-1">
              <span className="ui-badge ui-badge-warn">
                PLATE: {plateText}
              </span>
            </div>
          ) : null}

          <div className="text-xs text-[var(--ink-muted)] mt-1">
            Confidence:{" "}
            <span className="font-mono font-semibold text-[var(--ink-strong)]">
              {box.confidence ? `${Math.round(box.confidence * 100)}%` : "--"}
            </span>
          </div>

          {box.isAlert && (
            <span
              data-testid={box.isFenceIntrusion ? "roi-intruder-inspector-badge" : undefined}
              className={`mt-1.5 ui-badge ${
                box.isFenceIntrusion
                  ? "border-purple-500/50 bg-purple-500/15 text-purple-600 dark:text-purple-300"
                  : "ui-badge-signal"
              }`}
            >
              {box.isFenceIntrusion
                ? "ROI Intruder"
                : box.isCritical
                ? "Critical Target Match"
                : "Watchlist Match"}
            </span>
          )}
        </div>
      </div>

      {isPlate || (box.vehicleClass && plateText) ? (
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => {
              if (!plateText || !navigator.clipboard?.writeText) return;
              navigator.clipboard
                .writeText(plateText)
                .then(() => {
                  setCopied(true);
                  if (copyTimerRef.current !== null) {
                    window.clearTimeout(copyTimerRef.current);
                  }
                  copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
                })
                .catch(() => {});
            }}
            disabled={!plateText}
            className="ui-btn ui-btn-compact w-full"
            title={plateText ? `Copy ${plateText}` : "Detecting plate..."}
          >
            {copied ? (
              <>
                <CheckIcon className="w-3.5 h-3.5 text-[var(--ok)]" />
                <span>Plate Copied</span>
              </>
            ) : (
              <>
                <CopyIcon className="w-3.5 h-3.5" />
                <span>Copy License Plate</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={onPutOnWatchlist}
            className="ui-btn-primary ui-btn-compact w-full"
          >
            <CrosshairIcon className="w-3.5 h-3.5" />
            <span>Add Plate to Watchlist</span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={onPutOnWatchlist}
          className="ui-btn-primary ui-btn-compact w-full"
        >
          <CrosshairIcon className="w-3.5 h-3.5" />
          <span>Put on Watchlist</span>
        </button>
      )}
    </div>
  );
});

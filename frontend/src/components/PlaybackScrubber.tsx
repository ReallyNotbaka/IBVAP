import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { PlaybackState } from "../lib/api";

export interface PlaybackScrubberProps {
  isFootage: boolean;
  playback?: PlaybackState | undefined;
  transportBusy: boolean;
  actionBusy?: boolean | undefined;
  seekError?: string | null | undefined;
  onTransport: (action: "pause" | "resume" | "restart" | "stop") => Promise<void>;
  onSeek?: ((positionSeconds: number) => Promise<void>) | undefined;
  onReconnect?: (() => Promise<void>) | undefined;
  onDisable?: (() => Promise<void>) | undefined;
}

const SEEK_COMMIT_DEBOUNCE_MS = 250;

export const PlaybackScrubber = memo(function PlaybackScrubber({
  isFootage,
  playback,
  transportBusy,
  actionBusy = false,
  seekError,
  onTransport,
  onSeek,
  onReconnect,
  onDisable,
}: PlaybackScrubberProps) {
  const playbackState = playback?.state;
  const position = playback?.position_seconds ?? 0;
  const duration = playback?.duration_seconds ?? 0;

  const [draft, setDraft] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);
  const isDraggingRef = useRef(false);
  const awaitingSyncRef = useRef(false);
  const committedRef = useRef(0);
  const commitTimer = useRef<number | null>(null);
  const syncTimeoutRef = useRef<number | null>(null);
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;

  const shown = draft ?? position;

  useEffect(() => {
    if (!isDraggingRef.current && awaitingSyncRef.current && Math.abs(position - committedRef.current) <= 0.15) {
      awaitingSyncRef.current = false;
      draftRef.current = null;
      setDraft(null);
    }
  }, [position]);

  useEffect(() => {
    if (seekError) {
      isDraggingRef.current = false;
      awaitingSyncRef.current = false;
      draftRef.current = null;
      setDraft(null);
    }
  }, [seekError]);

  const commitSeek = useCallback((value: number) => {
    if (commitTimer.current !== null) {
      window.clearTimeout(commitTimer.current);
    }
    if (syncTimeoutRef.current !== null) {
      window.clearTimeout(syncTimeoutRef.current);
    }
    awaitingSyncRef.current = true;
    commitTimer.current = window.setTimeout(() => {
      commitTimer.current = null;
      void onSeekRef.current?.(value);
      syncTimeoutRef.current = window.setTimeout(() => {
        syncTimeoutRef.current = null;
        if (!isDraggingRef.current && awaitingSyncRef.current) {
          awaitingSyncRef.current = false;
          setDraft(null);
        }
      }, 2000);
    }, SEEK_COMMIT_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (commitTimer.current !== null) {
        window.clearTimeout(commitTimer.current);
      }
      if (syncTimeoutRef.current !== null) {
        window.clearTimeout(syncTimeoutRef.current);
      }
    };
  }, []);

  const handleSliderChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    if (isNaN(val)) return;
    draftRef.current = val;
    setDraft(val);
  }, []);

  const handlePointerStart = useCallback(() => {
    isDraggingRef.current = true;
    awaitingSyncRef.current = false;
  }, []);

  const handleRelease = useCallback(() => {
    isDraggingRef.current = false;
    if (draftRef.current !== null) {
      const val = draftRef.current;
      draftRef.current = null;
      committedRef.current = val;
      commitSeek(val);
    }
  }, [commitSeek]);

  const handleKeyUp = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") handleRelease();
    },
    [handleRelease],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") handleRelease();
    },
    [handleRelease],
  );

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  return (
    <div
      className="absolute bottom-12 left-3 right-3 z-30 flex flex-col gap-1.5 rounded-[var(--r-control)] border border-white/20 bg-[#090c0e]/92 px-3 py-2 text-[#f1f4f3] opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
      onClick={(e) => e.stopPropagation()}
    >
      {isFootage && duration > 0 && (
        <div className="flex items-center gap-2.5 w-full text-[11px] font-mono text-[#c4cdc9]">
          <span>{formatTime(shown)}</span>
          <input
            type="range"
            min={0}
            max={duration}
            step={0.1}
            value={shown}
            onPointerDown={handlePointerStart}
            onMouseDown={handlePointerStart}
            onTouchStart={handlePointerStart}
            onChange={handleSliderChange}
            onMouseUp={handleRelease}
            onTouchEnd={handleRelease}
            onPointerUp={handleRelease}
            onLostPointerCapture={handleRelease}
            onBlur={handleRelease}
            onKeyUp={handleKeyUp}
            onKeyDown={handleKeyDown}
            className="flex-1 h-1.5 rounded-full cursor-pointer accent-[#6ea8ff]"
            aria-label="Seek footage"
          />
          <span>{formatTime(duration)}</span>
        </div>
      )}
      {seekError && (
        <div className="text-[11px] font-mono text-[#f57575]" role="alert">
          Seek failed: {seekError}
        </div>
      )}

      <div className="flex items-center gap-2">
        {isFootage ? (
          <>
            <button
              type="button"
              onClick={() => void onTransport(playbackState === "playing" ? "pause" : "resume")}
              disabled={transportBusy}
              className="transport-button"
              aria-label={playbackState === "playing" ? "Pause footage" : "Play footage"}
            >
              {playbackState === "playing" ? "Pause" : "Play"}
            </button>
            <button
              type="button"
              onClick={() => void onTransport("restart")}
              disabled={transportBusy}
              className="transport-button"
              aria-label="Restart footage"
            >
              Restart
            </button>
            <button
              type="button"
              onClick={() => void onTransport("stop")}
              disabled={transportBusy}
              className="transport-button transport-button-danger"
              aria-label="Stop footage"
            >
              Stop
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void onReconnect?.()}
              disabled={actionBusy}
              className="transport-button"
              aria-label="Reconnect camera"
            >
              Reconnect
            </button>
            <button
              type="button"
              onClick={() => void onDisable?.()}
              disabled={actionBusy}
              className="transport-button transport-button-danger"
              aria-label="Stop camera"
            >
              Stop
            </button>
          </>
        )}
      </div>
    </div>
  );
});

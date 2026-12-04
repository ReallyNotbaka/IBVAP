import { memo } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchCameraHealth } from "../lib/api";

const UNKNOWN = "--";

function fmtTelemetry(v: number | null | undefined): string {
  return v === null || v === undefined ? UNKNOWN : String(v);
}

export const TileHealth = memo(function TileHealth({
  id,
  disabled = false,
  pageVisible = true,
}: {
  id: string;
  disabled?: boolean;
  pageVisible?: boolean;
}) {
  const { data } = useQuery({
    queryKey: ["camera-health", id],
    queryFn: () => fetchCameraHealth(id),
    enabled: !disabled && pageVisible,
    refetchInterval: !disabled && pageVisible ? 3000 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    retry: false,
  });

  if (disabled) {
    return (
      <span className="hud-badge font-mono text-[11px] text-[#a1aeaa]">
        Feed stopped
      </span>
    );
  }

  if (!data) {
    return (
      <span className="hud-badge font-mono text-[11px] text-[#c4cdc9]">
        health…
      </span>
    );
  }

  const latest =
    Array.isArray(data.samples) && data.samples.length > 0
      ? data.samples[data.samples.length - 1]
      : null;
  const age = latest?.last_frame_age_ms ?? data.last_frame_age_ms ?? data.last_frame_age ?? null;
  const sourceFps = latest?.source_fps ?? data.source_fps ?? null;
  const fps = latest?.analysis_fps ?? data.analysis_fps ?? data.fps ?? null;
  const inference = latest?.inference_ms ?? data.inference_ms ?? null;
  const drops = latest?.queue_drops ?? data.queue_drops ?? null;
  const ocrTimeouts = latest?.ocr_timeouts ?? data.ocr_timeouts ?? null;
  const stale = age !== null && age > 2000;

  return (
    <span
      className={`hud-badge font-mono text-[11px] min-w-0 max-w-full truncate whitespace-nowrap ${stale ? "text-[#f2a74b]" : "text-[#dae1de]"}`}
      title={[sourceFps !== null ? `camera source: ${sourceFps} FPS` : null, drops !== null ? `analysis queue drops: ${drops}` : null].filter(Boolean).join(" • ") || undefined}
    >
      Last {fmtTelemetry(age)}ms • {fps !== null ? `${fps} FPS` : UNKNOWN}
      {sourceFps !== null ? ` (cam ${sourceFps})` : ""} •{" "}
      {inference !== null ? `${inference}ms` : UNKNOWN} • drops {fmtTelemetry(drops)}
      {ocrTimeouts !== null ? ` • ocr timeouts ${ocrTimeouts}` : ""}
    </span>
  );
});

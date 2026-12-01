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
    retry: 1,
  });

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
  const fps = latest?.analysis_fps ?? data.analysis_fps ?? data.fps ?? null;
  const inference = latest?.inference_ms ?? data.inference_ms ?? null;
  const drops = latest?.queue_drops ?? data.queue_drops ?? null;
  const ocrTimeouts = latest?.ocr_timeouts ?? data.ocr_timeouts ?? null;
  const stale = age !== null && age > 2000;

  return (
    <span
      className={`hud-badge font-mono text-[11px] ${stale ? "text-[#f2a74b]" : "text-[#dae1de]"}`}
      title={drops !== null ? `queue drops: ${drops}` : undefined}
    >
      Last {fmtTelemetry(age)}ms • {fps !== null ? `${fps} FPS` : UNKNOWN} •{" "}
      {inference !== null ? `${inference}ms` : UNKNOWN} • drops {fmtTelemetry(drops)}
      {ocrTimeouts !== null ? ` • ocr timeouts ${ocrTimeouts}` : ""}
    </span>
  );
});

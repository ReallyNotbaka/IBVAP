import { useState } from "react";
import { GlassButton } from "@/components/liquid-glass";
import { toast } from "@/components/liquid-glass/glass-toast";
import {
  useSystemHealth,
  useCameras,
  fetchCameraHealth,
  reconnectCamera,
  type Camera,
} from "../lib/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CpuIcon, VideoIcon } from "../components/Icons";
import { PageHeader } from "../components/ui/PageHeader";
import { MetricCell } from "../components/ui/MetricStrip";

function CameraHealthRow({ camera }: { camera: Camera }) {
  const qc = useQueryClient();
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectError, setReconnectError] = useState("");

  const isDisabled = camera.observed_state === "DISABLED";
  const { data: health } = useQuery({
    queryKey: ["camera-health", camera.id],
    queryFn: () => fetchCameraHealth(camera.id),
    enabled: !isDisabled,
    refetchInterval: isDisabled ? false : 2000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
  });

  const handleReconnect = async () => {
    setReconnecting(true);
    setReconnectError("");
    try {
      await reconnectCamera(camera.id);
      await qc.invalidateQueries({ queryKey: ["camera-health", camera.id] });
      await qc.invalidateQueries({ queryKey: ["cameras"] });
      toast.success("Camera reconnected");
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : "Reconnect request failed.";
      setReconnectError(msg);
      toast.error(msg);
    } finally {
      setReconnecting(false);
    }
  };

  const samples = health?.samples || [];
  const latest = samples.length > 0 ? samples[samples.length - 1] : null;

  const isStreaming = camera.observed_state === "STREAMING";
  const isReconnecting = camera.observed_state === "RECONNECTING";

  // Missing/null telemetry renders as unknown ("--") — never fabricate values
  // derived from observed_state or hardcoded guesses.
  const sourceFps = latest?.source_fps ?? health?.source_fps ?? null;
  const analysisFps = latest?.analysis_fps ?? health?.analysis_fps ?? null;
  const inferenceMs = latest?.inference_ms ?? health?.inference_ms ?? null;
  const frameAgeMs = latest?.last_frame_age_ms ?? health?.last_frame_age_ms ?? null;
  const queueDrops = latest?.queue_drops ?? health?.queue_drops ?? null;
  const ocrTimeouts = latest?.ocr_timeouts ?? health?.ocr_timeouts ?? null;
  const decodeErrors = latest?.decode_errors ?? health?.decode_errors ?? null;
  const reconnects = latest?.reconnect_count ?? health?.reconnect_count ?? null;

  const statusBadgeClass = isStreaming
    ? "ui-badge ui-badge-ok"
    : isReconnecting
    ? "ui-badge ui-badge-warn"
    : "ui-badge ui-badge-signal";

  const statusIconTone = isStreaming
    ? "bg-[var(--ok-soft)] border-[var(--ok-border)] text-[var(--ok)]"
    : isReconnecting
    ? "bg-[var(--warn-soft)] border-[var(--warn-border)] text-[var(--warn)]"
    : "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--signal)]";

  return (
    <div className="ui-panel-elevated p-4 sm:p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[var(--line)] pb-3.5">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--r-control)] border ${statusIconTone}`}
          >
            <VideoIcon className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-bold text-[var(--ink-strong)]">
                {camera.name || `Camera ${camera.id.slice(0, 8)}`}
              </h3>
              <span className={statusBadgeClass}>
                {camera.observed_state}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] font-mono text-[var(--ink-muted)] truncate max-w-md">
              {camera.endpoint}
            </p>
          </div>
        </div>

        <div className="flex flex-col items-end gap-1 shrink-0">
          <GlassButton
            type="button"
            size="sm"
            material="clear"
            onClick={handleReconnect}
            disabled={reconnecting || isDisabled}
            title={isDisabled ? "Camera is disabled" : undefined}
          >
            {reconnecting ? "Reconnecting..." : "Reconnect"}
          </GlassButton>
          {reconnectError && (
            <span role="alert" className="text-[11px] font-medium text-[var(--signal)]">
              {reconnectError}
            </span>
          )}
        </div>
      </div>

      {/* Real-time Telemetry Metrics Strip */}
      <div className="ui-ruled-grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7">
        <MetricCell
          label="Source FPS"
          value={
            sourceFps === null ? (
              <span className="text-[var(--ink-subtle)] font-normal">--</span>
            ) : (
              <>
                {sourceFps.toFixed(1)}{" "}
                <span className="text-[11px] font-normal text-[var(--ink-muted)]">FPS</span>
              </>
            )
          }
        />

        <MetricCell
          label="Analysis FPS"
          value={
            analysisFps === null ? (
              <span className="text-[var(--ink-subtle)] font-normal">--</span>
            ) : (
              <>
                {analysisFps.toFixed(1)}{" "}
                <span className="text-[11px] font-normal text-[var(--ink-muted)]">FPS</span>
              </>
            )
          }
        />

        <MetricCell
          label="Inference Latency"
          tone={inferenceMs !== null && inferenceMs > 25 ? "warn" : "default"}
          value={
            inferenceMs === null ? (
              <span className="text-[var(--ink-subtle)] font-normal">--</span>
            ) : (
              <>
                {inferenceMs.toFixed(1)}{" "}
                <span className="text-[11px] font-normal text-[var(--ink-muted)]">ms</span>
              </>
            )
          }
        />

        <MetricCell
          label="Frame Age"
          value={
            frameAgeMs === null ? (
              <span className="text-[var(--ink-subtle)] font-normal">--</span>
            ) : (
              <>
                {frameAgeMs}{" "}
                <span className="text-[11px] font-normal text-[var(--ink-muted)]">ms</span>
              </>
            )
          }
        />

        <MetricCell
          label="Queue Drops"
          tone={(queueDrops ?? 0) > 0 ? "warn" : "default"}
          value={
            queueDrops === null ? (
              <span className="text-[var(--ink-subtle)] font-normal">--</span>
            ) : (
              queueDrops
            )
          }
        />

        <MetricCell
          label="OCR Timeouts"
          tone={(ocrTimeouts ?? 0) > 0 ? "warn" : "default"}
          value={
            ocrTimeouts === null ? (
              <span className="text-[var(--ink-subtle)] font-normal">--</span>
            ) : (
              ocrTimeouts
            )
          }
        />

        <MetricCell
          label="Reconnects / Err"
          value={
            <>
              {reconnects === null ? "--" : reconnects} / {decodeErrors === null ? "--" : decodeErrors}
            </>
          }
        />
      </div>

      {/* Sparkline Latency History */}
      {samples.length > 0 && (
        <div className="pt-1">
          <div className="flex items-center justify-between text-[11px] font-mono text-[var(--ink-muted)] mb-1.5">
            <span>Recent Inferences (last {samples.length} cycles)</span>
            <span>Latest: {inferenceMs === null ? "--" : `${inferenceMs.toFixed(1)}ms`}</span>
          </div>
          <div className="ui-well flex items-end gap-1 h-8 p-1.5">
            {samples.map((s, idx) => {
              const ms = s.inference_ms ?? null;
              const heightPercent = ms === null ? 8 : Math.min(100, Math.max(15, (ms / 35.0) * 100));
              return (
                <div
                  key={idx}
                  className={`flex-1 rounded-[2px] transition-all ${
                    ms !== null && ms > 25 ? "bg-[var(--warn)]" : "bg-[var(--accent)]"
                  }`}
                  style={{ height: `${heightPercent}%` }}
                  title={
                    ms === null
                      ? `Sample ${idx + 1}: latency unknown`
                      : `Sample ${idx + 1}: ${ms}ms latency, ${s.analysis_fps ?? "n/a"} FPS`
                  }
                />
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function Health() {
  const { data: healthData, isError: healthError, refetch: refetchHealth } = useSystemHealth();
  const { data: cameras = [], isLoading: camerasLoading, isError: camerasError } = useCameras();

  const sys = healthData?.system;
  const memTotal = sys?.memory_total_mb;
  const memUsed = sys?.memory_used_mb;
  const memPercent = sys?.memory_percent;
  const memPercentValue = memPercent ?? 0;

  const gpuName = sys?.gpu_accelerator || "Unavailable";
  const gatewayStatus = healthData?.checks?.media_gateway || "Unavailable";
  const gatewayOnline = gatewayStatus.toLowerCase().includes("online");
  const gatewayOffline = gatewayStatus !== "Unavailable" && !gatewayOnline;

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto w-full space-y-6">
      <PageHeader
        title="System & Pipeline Diagnostics"
        subtitle="Hardware accelerators, inference latency, memory load, and camera streaming health"
        icon={<CpuIcon className="w-5 h-5" />}
        badge={<span className="ui-badge ui-badge-ok">Telemetry</span>}
        actions={
          <GlassButton
            type="button"
            size="sm"
            material="clear"
            onClick={() => refetchHealth()}
          >
            Refresh Telemetry
          </GlassButton>
        }
      />

      {/* Unified High-Level Diagnostic Ledger */}
      <div className="ui-ruled-grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCell
          label="Accelerator"
          tone={sys?.gpu_accelerator ? "ok" : "default"}
          value={<span className="text-sm leading-snug">{gpuName}</span>}
          meta={`Provider: ${sys?.active_runtime ? sys.active_runtime.toUpperCase() : "--"} · Model: ${
            sys?.active_model ? sys.active_model.toUpperCase() : "--"
          }`}
        />

        <div className="ui-ruled-cell flex flex-col justify-between gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--ink-muted)]">System RAM Load</span>
            <span className="font-mono text-xs font-bold text-[var(--ink-strong)]">
              {memPercent === undefined ? "--" : `${memPercent}%`}
            </span>
          </div>
          <div className="font-mono text-sm font-bold text-[var(--ink-strong)]">
            {memUsed === undefined ? "Unavailable" : `${memUsed} MB`}{" "}
            {memTotal !== undefined && (
              <span className="text-xs font-normal text-[var(--ink-muted)]">/ {memTotal} MB</span>
            )}
          </div>
          <div className="h-1.5 w-full rounded-full bg-[var(--bg-recessed)] overflow-hidden border border-[var(--line)]">
            <div
              className={`h-full transition-all duration-300 ${
                memPercentValue > 80
                  ? "bg-[var(--signal)]"
                  : memPercentValue > 60
                  ? "bg-[var(--warn)]"
                  : "bg-[var(--ok)]"
              }`}
              style={{ width: `${Math.min(100, memPercentValue)}%` }}
            />
          </div>
        </div>

        <MetricCell
          label="Streaming Gateway"
          tone={gatewayOnline ? "ok" : gatewayOffline ? "warn" : "default"}
          value={<span className="text-sm">{gatewayStatus}</span>}
          meta="MediaMTX · PyAV H.264 / MJPEG"
        />

        <MetricCell
          label="Platform Uptime"
          value={
            <span className="text-sm">
              {sys?.process_uptime_seconds !== undefined
                ? `${Math.floor(sys.process_uptime_seconds / 60)}m ${Math.floor(
                    sys.process_uptime_seconds % 60
                  )}s`
                : "Unavailable"}
            </span>
          }
          meta={`Version ${healthData?.version ? `v${healthData.version}` : "--"} · Status ${
            healthData?.status ? healthData.status.toUpperCase() : "--"
          }`}
        />
      </div>

      {/* Camera Stream Diagnostics Section */}
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-base font-bold text-[var(--ink-strong)]">
              Active Camera Stream Feeds
            </h2>
            <p className="text-xs text-[var(--ink-muted)]">
              FPS, decode pacing, queue latency, and drop counters
            </p>
          </div>
          <span className="ui-badge">
            {cameras.length} {cameras.length === 1 ? "Stream" : "Streams"} Registered
          </span>
        </div>

        {healthError && (
          <div className="ui-panel border-[var(--warn-border)] bg-[var(--warn-soft)] p-5 flex items-center justify-between gap-3 flex-wrap">
            <p className="text-xs font-medium text-[var(--ink-strong)]">
              System health telemetry is temporarily unavailable.
            </p>
            <GlassButton
              type="button"
              size="sm"
              material="tinted"
              className="bg-[var(--accent)] text-white"
              onClick={() => void refetchHealth()}
            >
              Try again
            </GlassButton>
          </div>
        )}

        {camerasLoading ? (
          <div className="ui-panel py-12 text-center text-xs text-[var(--ink-muted)]">
            Discovering camera health channels...
          </div>
        ) : camerasError ? (
          <div className="ui-panel border-[var(--warn-border)] bg-[var(--warn-soft)] p-8 text-center">
            <p className="text-xs font-medium text-[var(--ink-strong)]">
              Camera health channels are unavailable.
            </p>
          </div>
        ) : cameras.length === 0 ? (
          <div className="ui-panel p-8 text-center">
            <p className="text-xs text-[var(--ink-muted)]">
              No active camera stream feeds found. Connect an IP camera or recorded footage to see live pipeline telemetry.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {cameras.map((camera) => (
              <CameraHealthRow key={camera.id} camera={camera} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

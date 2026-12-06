import { memo, useState, useCallback, useEffect, useId, useRef } from "react";
import {
  useCameras,
  calibrateRadar,
  base,
  type Camera,
  type RadarCalibrationRequest,
} from "../lib/api";
import { CrosshairIcon, CheckCircleIcon, AlertTriangleIcon } from "./Icons";
import { clientToNorm } from "./useCanvasCoords";
import { ModalShell } from "./ui/ModalShell";
import { GlassButton } from "@/components/liquid-glass";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { RangeSlider } from "@/components/liquid-glass/controls/RangeSlider";
import { resolveIsDark, subscribeThemeChange } from "../lib/theme";
import { toast } from "@/components/liquid-glass/glass-toast";

export interface RadarCalibrationModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialCameraId?: string | undefined;
}

// Preset Ground Configurations [Width (m), Depth (m), Near Distance (m)]
const PRESETS = [
  { id: "lane", name: "Road Lane (3.5m × 15m)", width: 3.5, depth: 15.0, near: 5.0 },
  { id: "gate", name: "Perimeter Gate (6.0m × 20m)", width: 6.0, depth: 20.0, near: 5.0 },
  { id: "sector", name: "Wide Sector (15.0m × 30m)", width: 15.0, depth: 30.0, near: 10.0 },
];

export const RadarCalibrationModal = memo(function RadarCalibrationModal({
  isOpen,
  onClose,
  initialCameraId,
}: RadarCalibrationModalProps) {
  const camSelectId = useId();
  const presetGroupLabelId = useId();
  const customWidthId = useId();
  const customDepthId = useId();
  const customNearId = useId();
  const [isDark, setIsDark] = useState<boolean>(() => resolveIsDark());
  useEffect(() => {
    return subscribeThemeChange((_pref, dark) => setIsDark(dark));
  }, []);
  const accentHex = isDark ? "#3898ff" : "#0077ed";
  const resolvedTheme = isDark ? "dark" : "light";
  const { data: cameras = [] } = useCameras(isOpen);
  const [selectedCameraId, setSelectedCameraId] = useState<string>(
    initialCameraId || (cameras[0]?.id ?? "")
  );

  // Sync selection when cameras load async or the parent picks another camera.
  // Manual user selection is preserved across refetches while the id is valid.
  const prevInitialRef = useRef<string | undefined>(initialCameraId);
  useEffect(() => {
    if (initialCameraId && initialCameraId !== prevInitialRef.current) {
      prevInitialRef.current = initialCameraId;
      setSelectedCameraId(initialCameraId);
      return;
    }
    if (cameras.length > 0) {
      setSelectedCameraId((prev) => {
        if (prev && cameras.some((c) => c.id === prev)) return prev;
        return initialCameraId || cameras[0]?.id || "";
      });
    }
  }, [cameras, initialCameraId]);

  // 4 image points [u, v] normalized between 0 and 1
  // Sequence: [Near Left, Near Right, Far Right, Far Left]
  const [points, setPoints] = useState<[number, number][]>([
    [0.25, 0.85], // Near Left
    [0.75, 0.85], // Near Right
    [0.65, 0.35], // Far Right
    [0.35, 0.35], // Far Left
  ]);

  const [activePointIdx, setActivePointIdx] = useState<number | null>(null);
  const [presetId, setPresetId] = useState<string>("lane");
  const [customWidth, setCustomWidth] = useState<number>(4.0);
  const [customDepth, setCustomDepth] = useState<number>(20.0);
  const [customNear, setCustomNear] = useState<number>(5.0);
  const [azimuthDeg, setAzimuthDeg] = useState<number>(0.0);

  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [streamError, setStreamError] = useState(false);
  const [imgAspect, setImgAspect] = useState<number | null>(null);

  const videoContainerRef = useRef<HTMLDivElement>(null);
  const statusTimerRef = useRef<number | null>(null);

  const activeCamera = cameras.find((c: Camera) => c.id === selectedCameraId) || cameras[0];

  useEffect(() => {
    setStreamError(false);
    setImgAspect(null);
  }, [isOpen, activeCamera?.id]);

  useEffect(() => {
    if (!isOpen) {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
      setStatusMessage(null);
      setActivePointIdx(null);
    }
    return () => {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
    };
  }, [isOpen]);

  // Derive ground points in meters from selected preset or custom values
  const getGroundPoints = useCallback((): [number, number][] => {
    let w = customWidth;
    let d = customDepth;
    let near = customNear;

    const pr = PRESETS.find((p) => p.id === presetId);
    if (pr) {
      w = pr.width;
      d = pr.depth;
      near = pr.near;
    }

    const halfW = w / 2.0;
    const far = near + d;

    // 4 ground points in meters [X, Y]:
    // P1: Near Left, P2: Near Right, P3: Far Right, P4: Far Left
    return [
      [-halfW, near],
      [halfW, near],
      [halfW, far],
      [-halfW, far],
    ];
  }, [presetId, customWidth, customDepth, customNear]);

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!videoContainerRef.current) return;
    const rect = videoContainerRef.current.getBoundingClientRect();
    const [u, v] = clientToNorm(e.clientX, e.clientY, rect);

    if (activePointIdx !== null) {
      // Reposition selected point
      const next = [...points] as [number, number][];
      next[activePointIdx] = [u, v];
      setPoints(next);
      setActivePointIdx(null);
    } else if (points.length < 4) {
      setPoints([...points, [u, v]]);
    }
  };

  const handleSaveCalibration = async () => {
    if (points.length < 4) {
      setStatusMessage({ type: "error", text: "Please set all 4 calibration points on the video stream." });
      return;
    }
    if (!activeCamera) return;

    setSaving(true);
    setStatusMessage(null);

    try {
      const ground = getGroundPoints();
      const payload: RadarCalibrationRequest = {
        camera_id: activeCamera.id,
        image_points: points,
        ground_points: ground,
        azimuth_deg: azimuthDeg,
      };

      await calibrateRadar(payload);
      toast.success(`Radar homography saved for ${activeCamera.name}`);
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
      }
      setStatusMessage({
        type: "success",
        text: `Homography calibrated successfully for "${activeCamera.name}". Radar projection active!`,
      });
      statusTimerRef.current = window.setTimeout(() => {
        statusTimerRef.current = null;
        setStatusMessage(null);
      }, 3500);
    } catch (err: unknown) {
      setStatusMessage({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to calibrate radar.",
      });
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  const pointLabels = [
    { label: "P1: Near Left", color: "#3b82f6" },
    { label: "P2: Near Right", color: "#10b981" },
    { label: "P3: Far Right", color: "#f59e0b" },
    { label: "P4: Far Left", color: "#ec4899" },
  ];

  const polygonPointsStr =
    points.length >= 3 ? points.map(([x, y]) => `${x * 100},${y * 100}`).join(" ") : "";

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Visual 4-Point Homography Calibration"
      subtitle="Calibrate Bird's-Eye View (BEV) 2D radar coordinates by mapping 4 ground boundary points"
      icon={<CrosshairIcon className="w-5 h-5" />}
      iconTone="ok"
      maxWidth="58rem"
    >
      <div className="space-y-4">
        {statusMessage && (
          <div
            className={`rounded-[var(--r-control)] border p-3 flex items-center gap-2 text-xs font-mono ${
              statusMessage.type === "success"
                ? "bg-[var(--ok-soft)] border-[var(--ok-border)] text-[var(--ok)]"
                : "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--signal)]"
            }`}
          >
            {statusMessage.type === "success" ? (
              <CheckCircleIcon className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangleIcon className="w-4 h-4 shrink-0" />
            )}
            <span>{statusMessage.text}</span>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left: Video Canvas Area */}
          <div className="lg:col-span-8 flex flex-col gap-2.5">
            <div className="flex items-center justify-between text-xs font-mono text-[var(--ink-muted)]">
              <span>Interactive Camera Viewport</span>
              <span className="text-[var(--ok)] font-semibold">
                {activePointIdx !== null
                  ? `Click to reposition ${pointLabels[activePointIdx]?.label ?? `P${activePointIdx + 1}`}`
                  : "Click video or handles to adjust calibration polygon"}
              </span>
            </div>

            <div className="ui-optical-well flex items-center justify-center w-full max-h-[420px] overflow-hidden">
              <div
                ref={videoContainerRef}
                onClick={handleContainerClick}
                style={{
                  aspectRatio: String(imgAspect ?? 16 / 9),
                }}
                className="relative w-full max-h-[420px] cursor-crosshair select-none overflow-hidden"
              >
                {activeCamera ? (
                  streamError ? (
                    <div className="flex flex-col items-center justify-center h-full gap-1.5 text-xs font-mono text-[#879590] px-4 text-center">
                      <span>Stream preview unavailable for {activeCamera.name}</span>
                      <span className="text-[11px]">Calibration points remain interactive below</span>
                    </div>
                  ) : (
                    <img
                      key={activeCamera.id}
                      src={base(`/api/v1/cameras/${activeCamera.id}/stream`)}
                      alt={activeCamera.name}
                      className="w-full h-full block object-fill pointer-events-none"
                      onLoad={(e) => {
                        const { naturalWidth, naturalHeight } = e.currentTarget;
                        if (naturalWidth > 0 && naturalHeight > 0) {
                          setImgAspect(naturalWidth / naturalHeight);
                        }
                      }}
                      onError={() => setStreamError(true)}
                    />
                  )
                ) : (
                  <div className="flex items-center justify-center h-full text-xs text-[#879590]">
                    No Camera Selected
                  </div>
                )}

                {/* Homography Calibration SVG Layer */}
                <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
                  {polygonPointsStr && (
                    <polygon
                      points={polygonPointsStr}
                      fill="rgba(74, 210, 149, 0.16)"
                      stroke="rgba(74, 210, 149, 0.85)"
                      strokeWidth="2"
                      vectorEffect="non-scaling-stroke"
                      strokeDasharray="4 2"
                    />
                  )}

                  {(() => {
                    const p0 = points[0];
                    const p1 = points[1];
                    const p2 = points[2];
                    const p3 = points[3];
                    if (points.length !== 4 || !p0 || !p1 || !p2 || !p3) return null;
                    return (
                      <>
                        <line
                          x1={p0[0] * 100}
                          y1={p0[1] * 100}
                          x2={p3[0] * 100}
                          y2={p3[1] * 100}
                          stroke="rgba(110, 168, 255, 0.7)"
                          strokeWidth="1.5"
                          vectorEffect="non-scaling-stroke"
                        />
                        <line
                          x1={p1[0] * 100}
                          y1={p1[1] * 100}
                          x2={p2[0] * 100}
                          y2={p2[1] * 100}
                          stroke="rgba(242, 167, 75, 0.7)"
                          strokeWidth="1.5"
                          vectorEffect="non-scaling-stroke"
                        />
                      </>
                    );
                  })()}
                </svg>

                {/* Draggable Point Markers */}
                {points.map(([u, v], idx) => {
                  const isActive = activePointIdx === idx;
                  const info = pointLabels[idx] || { label: `P${idx + 1}`, color: "#ffffff" };
                  return (
                    <div
                      key={idx}
                      onClick={(e) => {
                        e.stopPropagation();
                        setActivePointIdx(isActive ? null : idx);
                      }}
                      style={{
                        left: `${u * 100}%`,
                        top: `${v * 100}%`,
                        transform: "translate(-50%, -50%)",
                        borderColor: info.color,
                      }}
                      className={`absolute w-7 h-7 rounded-full border-2 flex items-center justify-center font-mono font-bold text-[10px] text-white cursor-pointer transition-transform ${
                        isActive ? "scale-125 ring-2 ring-white/70" : "hover:scale-110"
                      }`}
                    >
                      <div
                        className="w-full h-full rounded-full flex items-center justify-center"
                        style={{ backgroundColor: `${info.color}cc` }}
                      >
                        {idx + 1}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Point Legend */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {pointLabels.map((p, i) => (
                <button
                  type="button"
                  key={i}
                  onClick={() => setActivePointIdx(activePointIdx === i ? null : i)}
                  className={`text-left p-2.5 rounded-[var(--r-control)] border text-xs cursor-pointer transition-colors ${
                    activePointIdx === i
                      ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--ink-strong)]"
                      : "bg-[var(--bg-surface)] border-[var(--line)] text-[var(--ink)] hover:border-[var(--line-strong)]"
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-mono font-bold">
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: p.color }} />
                    <span className="truncate">{p.label}</span>
                  </div>
                  <div className="text-[11px] font-mono text-[var(--ink-muted)] mt-0.5">
                    {points[i]
                      ? `[${Math.round(points[i][0] * 100)}%, ${Math.round(points[i][1] * 100)}%]`
                      : "Not set"}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Right: Calibration Settings & Geometry Presets */}
          <div className="lg:col-span-4 flex flex-col justify-between gap-4">
            <div className="space-y-4">
              <div>
                <label htmlFor={camSelectId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                  Select Camera Feed
                </label>
                <select
                  id={camSelectId}
                  value={selectedCameraId}
                  onChange={(e) => setSelectedCameraId(e.target.value)}
                  className="ui-select w-full font-mono cursor-pointer"
                >
                  {cameras.map((c: Camera) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.id.slice(0, 8)})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <span id={presetGroupLabelId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                  Ground Plane Geometry Preset
                </span>
                <div role="group" aria-labelledby={presetGroupLabelId} className="space-y-1.5">
                  {PRESETS.map((pr) => (
                    <button
                      key={pr.id}
                      type="button"
                      aria-pressed={presetId === pr.id}
                      onClick={() => setPresetId(pr.id)}
                      className={`w-full text-left px-3 py-2 rounded-[var(--r-control)] text-xs font-mono border transition-colors cursor-pointer ${
                        presetId === pr.id
                          ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--ink-strong)]"
                          : "bg-[var(--bg-surface)] border-[var(--line)] text-[var(--ink-muted)] hover:border-[var(--line-strong)]"
                      }`}
                    >
                      <div className="font-bold text-[var(--ink-strong)]">{pr.name}</div>
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        {pr.width}m width × {pr.depth}m range from {pr.near}m
                      </div>
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-pressed={presetId === "custom"}
                    onClick={() => setPresetId("custom")}
                    className={`w-full text-left px-3 py-2 rounded-[var(--r-control)] text-xs font-mono border transition-colors cursor-pointer ${
                      presetId === "custom"
                        ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--ink-strong)]"
                        : "bg-[var(--bg-surface)] border-[var(--line)] text-[var(--ink-muted)] hover:border-[var(--line-strong)]"
                    }`}
                  >
                    <div className="font-bold text-[var(--ink-strong)]">Custom Dimensions</div>
                    <div className="text-[11px] text-[var(--ink-muted)]">Specify custom metric width & depth</div>
                  </button>
                </div>
              </div>

              {presetId === "custom" && (
                <div className="ui-well grid grid-cols-3 gap-2 p-3">
                  <div>
                    <label htmlFor={customWidthId} className="text-[11px] font-mono text-[var(--ink-muted)] block mb-1">
                      Width (m)
                    </label>
                    <GlassInput
                      id={customWidthId}
                      type="number"
                      size="sm"
                      step="0.5"
                      min="1"
                      value={String(customWidth)}
                      onValueChange={(v) => setCustomWidth(parseFloat(v) || 1)}
                      className="font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor={customDepthId} className="text-[11px] font-mono text-[var(--ink-muted)] block mb-1">
                      Depth (m)
                    </label>
                    <GlassInput
                      id={customDepthId}
                      type="number"
                      size="sm"
                      step="1"
                      min="1"
                      value={String(customDepth)}
                      onValueChange={(v) => setCustomDepth(parseFloat(v) || 5)}
                      className="font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor={customNearId} className="text-[11px] font-mono text-[var(--ink-muted)] block mb-1">
                      Near (m)
                    </label>
                    <GlassInput
                      id={customNearId}
                      type="number"
                      size="sm"
                      step="1"
                      min="0"
                      value={String(customNear)}
                      onValueChange={(v) => setCustomNear(parseFloat(v) || 0)}
                      className="font-mono"
                    />
                  </div>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between text-xs font-semibold text-[var(--ink-strong)] mb-1">
                  <span>Camera Optical Heading (Azimuth)</span>
                  <span className="font-mono text-[var(--accent)]">{azimuthDeg}°</span>
                </div>
                <RangeSlider
                  label=""
                  min={0}
                  max={359}
                  step={1}
                  size="sm"
                  value={azimuthDeg}
                  onChange={(v) => setAzimuthDeg(Math.round(v))}
                  showValue={false}
                  color={accentHex}
                  theme={resolvedTheme}
                />
                <div className="flex justify-between text-[11px] font-mono text-[var(--ink-muted)] mt-1">
                  <span>0° (N)</span>
                  <span>90° (E)</span>
                  <span>180° (S)</span>
                  <span>270° (W)</span>
                </div>
              </div>
            </div>

            <div className="space-y-2 pt-3 border-t border-[var(--line)]">
              <GlassButton
                type="button"
                size="md"
                material="tinted"
                icon={<CrosshairIcon className="w-4 h-4" />}
                onClick={handleSaveCalibration}
                disabled={saving || points.length < 4}
                className="w-full bg-[var(--accent)] text-white"
              >
                {saving ? "Computing Matrix..." : "Apply & Save Calibration"}
              </GlassButton>
              <GlassButton
                type="button"
                size="md"
                material="clear"
                onClick={() => {
                  setPoints([
                    [0.25, 0.85],
                    [0.75, 0.85],
                    [0.65, 0.35],
                    [0.35, 0.35],
                  ]);
                  setActivePointIdx(null);
                }}
                className="w-full"
              >
                Reset Default Points
              </GlassButton>
            </div>
          </div>
        </div>
      </div>
    </ModalShell>
  );
});

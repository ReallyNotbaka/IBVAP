import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { OverlayCanvas, type Box, type OverlayPreset } from "./OverlayCanvas";
import { TileHealth } from "./TileHealth";
import {
  base,
  controlPlayback,
  deleteCamera,
  disableCamera,
  enableCamera,
  fetchCameraObservations,
  fetchPlayback,
  reconnectCamera,
  seekPlayback,
  type Camera,
} from "../lib/api";
import {
  ExpandIcon,
  CompressIcon,
  MoonIcon,
} from "./Icons";
import { createFallbackThumb, getInspectorStyle } from "./useCanvasCoords";
import { useFenceDrawing } from "./useFenceDrawing";
import { PlaybackScrubber } from "./PlaybackScrubber";
import { TargetInspector } from "./TargetInspector";
import {
  TacticalVisionMode,
  TacticalVisionSelector,
  TacticalVisionSVGDefs,
  getTacticalFilterStyle,
} from "./TacticalVisionFilters";

export interface TargetInspectData {
  trackId?: string | undefined;
  label: string;
  confidence?: number | undefined;
  thumbnail?: string | null | undefined;
  targetType?: "face" | "plate" | undefined;
  plateNumber?: string | undefined;
  vehicleClass?: string | undefined;
}

// One video tile. <img> shows MJPEG from GET /cameras/{id}/stream,
// polling fetchCameraObservations gives boxes drawn on OverlayCanvas.
// EMA smoothing keeps boxes from jittering. Fence drawing + click-to-inspect
// + watchlist enroll all live here.
// Bounded MJPEG reconnect attempts before the tile is declared dead.
const MJPEG_MAX_RETRIES = 5;
const MJPEG_RETRY_DELAY_MS = 2000;
const LiveStreamImage = memo(function LiveStreamImage({
  imgRef,
  streamUrl,
  cameraName,
  filterStyle,
  onLoad,
  onError,
}: {
  imgRef: React.RefObject<HTMLImageElement | null>;
  streamUrl: string;
  cameraName: string;
  filterStyle: React.CSSProperties;
  onLoad: () => void;
  onError: () => void;
}) {
  return (
    <img
      ref={imgRef}
      src={streamUrl}
      alt=""
      aria-label={cameraName}
      className="w-full h-full object-contain block select-none text-transparent"
      style={filterStyle}
      decoding="async"
      draggable={false}
      onLoad={onLoad}
      onError={onError}
    />
  );
});

export const CameraTile = memo(function CameraTile({
  camera,
  preset = "all",
  showPeople = true,
  showFaces = true,
  showLabels = true,
  showConfidence = true,
  mode = "operational",
  isSolo = false,
  onSolo,
  onInspectTarget,
  onStopped,
  fencePoints = [],
  showFence = false,
  fenceDrawing = false,
  onFencePoint,
  onRemoveFencePoint,
  onSelectCamera,
}: {
  camera: Camera;
  preset?: OverlayPreset | undefined;
  showPeople?: boolean | undefined;
  showFaces?: boolean | undefined;
  showLabels?: boolean | undefined;
  showConfidence?: boolean | undefined;
  mode?: "minimal" | "operational" | "analytics" | undefined;
  isSolo?: boolean | undefined;
  onSolo?: (() => void) | undefined;
  onInspectTarget?: ((target: TargetInspectData) => void) | undefined;
  onStopped?: (() => void) | undefined;
  fencePoints?: [number, number][] | undefined;
  showFence?: boolean | undefined;
  fenceDrawing?: boolean | undefined;
  onFencePoint?: ((point: [number, number]) => void) | undefined;
  onRemoveFencePoint?: ((index: number) => void) | undefined;
  onSelectCamera?: (() => void) | undefined;
}) {
  const qc = useQueryClient();
  const fenceGlowId = `fence-line-glow-${useId().replace(/:/g, "")}`;
  const isDisabled = camera.observed_state === "DISABLED";
  const [stopped, setStopped] = useState(false);
  const [selectedBox, setSelectedBox] = useState<Box | null>(null);
  const [targetThumb, setTargetThumb] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [transportBusy, setTransportBusy] = useState(false);
  const [seekError, setSeekError] = useState<string | null>(null);
  const [visionMode, setVisionMode] = useState<TacticalVisionMode>("normal");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const smoothedTrackCoordsRef = useRef<Map<string, [number, number, number, number]>>(new Map());
  const smoothedFaceCoordsRef = useRef<Map<string, [number, number, number, number]>>(new Map());
  const seekSeqRef = useRef(0);
  const lastFenceLenRef = useRef(fencePoints.length);
  const lastFenceAddAtRef = useRef(0);

  useEffect(() => {
    if (fencePoints.length > lastFenceLenRef.current) {
      lastFenceAddAtRef.current = Date.now();
    }
    lastFenceLenRef.current = fencePoints.length;
  }, [fencePoints.length]);

  // Clear transient overlay/inspection state when switching cameras or epochs
  useEffect(() => {
    setStopped(false);
    seekSeqRef.current += 1;
    smoothedTrackCoordsRef.current.clear();
    smoothedFaceCoordsRef.current.clear();
    setVideoAspect(null);
    setSelectedBox(null);
    setTargetThumb(null);
    setSeekError(null);
    setActionError(null);
  }, [camera.id, camera.stream_epoch]);

  // Page visibility gate: stop polling when the tab is hidden.
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // MJPEG reconnect state: onError counter + timed cache-busted retry.
  const [retryStamp, setRetryStamp] = useState<number | null>(null);
  const [errorCount, setErrorCount] = useState(0);
  const [retryWaiting, setRetryWaiting] = useState(false);
  const errorCountRef = useRef(0);
  const retryTimer = useRef<number | null>(null);
  const clearRetryTimer = useCallback(() => {
    if (retryTimer.current !== null) {
      window.clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
  }, []);

  const isFootage = camera.source_type === "video_footage" || camera.protocol === "file";

  const { data: playback } = useQuery({
    queryKey: ["camera-playback", camera.id],
    queryFn: () => fetchPlayback(camera.id),
    enabled: isFootage && !isDisabled && !stopped,
    refetchInterval: isFootage && pageVisible && !isDisabled && !stopped ? 750 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const runTransport = useCallback(
    async (action: "pause" | "resume" | "restart" | "stop") => {
      setTransportBusy(true);
      setSeekError(null);
      if (action === "stop") {
        setStopped(true);
        void qc.cancelQueries({ queryKey: ["camera-playback", camera.id] });
        void qc.cancelQueries({ queryKey: ["camera-observations", camera.id] });
        void qc.cancelQueries({ queryKey: ["camera-health", camera.id] });
      }
      try {
        await controlPlayback(camera.id, action);
        if (action === "stop") {
          qc.removeQueries({ queryKey: ["camera-playback", camera.id] });
          qc.removeQueries({ queryKey: ["camera-observations", camera.id] });
          qc.removeQueries({ queryKey: ["camera-health", camera.id] });
          qc.setQueryData<Camera[]>(["cameras"], (prev) =>
            Array.isArray(prev) ? prev.filter((c) => c.id !== camera.id) : prev,
          );
          await qc.invalidateQueries({ queryKey: ["cameras"] });
          onStopped?.();
          return;
        }
        await qc.invalidateQueries({ queryKey: ["camera-playback", camera.id] });
      } catch (err) {
        if (action === "stop") setStopped(false);
        setSeekError(err instanceof Error ? err.message : `Playback ${action} failed.`);
      } finally {
        setTransportBusy(false);
      }
    },
    [camera.id, onStopped, qc],
  );

  // Clear transient overlays when camera becomes disabled, stopped, or unavailable
  const suppressOverlays =
    isDisabled || stopped || imgError || camera.observed_state === "OFFLINE";

  useEffect(() => {
    if (!suppressOverlays) return;
    clearRetryTimer();
    smoothedTrackCoordsRef.current.clear();
    smoothedFaceCoordsRef.current.clear();
    setSelectedBox(null);
    setTargetThumb(null);
  }, [suppressOverlays, clearRetryTimer]);

  const handleReconnect = useCallback(async () => {
    if (actionBusy) return;
    setActionBusy(true);
    errorCountRef.current = 0;
    setErrorCount(0);
    setRetryWaiting(false);
    setRetryStamp(Date.now());
    setImgError(false);
    setActionError(null);
    try {
      if (isDisabled) {
        await enableCamera(camera.id);
      } else {
        await reconnectCamera(camera.id);
      }
      await qc.invalidateQueries({ queryKey: ["cameras"] });
      await qc.invalidateQueries({ queryKey: ["camera-health", camera.id] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Reconnect request failed.");
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, camera.id, isDisabled, qc]);

  // Pause → seek → resume so a seek never fights an actively playing stream.
  const handleSeek = useCallback(
    async (pos: number) => {
      const seq = ++seekSeqRef.current;
      const wasPlaying = playback?.state === "playing";
      setTransportBusy(true);
      setSeekError(null);
      try {
        if (wasPlaying) {
          await controlPlayback(camera.id, "pause");
          if (seekSeqRef.current !== seq) return;
        }
        await seekPlayback(camera.id, pos);
        if (seekSeqRef.current !== seq) return;
        if (wasPlaying) {
          await controlPlayback(camera.id, "resume");
          if (seekSeqRef.current !== seq) return;
        }
        await qc.invalidateQueries({ queryKey: ["camera-playback", camera.id] });
      } catch (err) {
        if (seekSeqRef.current === seq) {
          setSeekError(err instanceof Error ? err.message : "Seek request failed.");
        }
      } finally {
        if (seekSeqRef.current === seq) {
          setTransportBusy(false);
        }
      }
    },
    [camera.id, playback?.state, qc],
  );

  const handleDisable = useCallback(async () => {
    if (actionBusy || isDisabled) return;
    setActionBusy(true);
    setActionError(null);
    smoothedTrackCoordsRef.current.clear();
    smoothedFaceCoordsRef.current.clear();
    setSelectedBox(null);
    setTargetThumb(null);
    void qc.cancelQueries({ queryKey: ["camera-observations", camera.id] });
    void qc.cancelQueries({ queryKey: ["camera-health", camera.id] });
    try {
      await disableCamera(camera.id);
      qc.removeQueries({ queryKey: ["camera-observations", camera.id] });
      qc.removeQueries({ queryKey: ["camera-health", camera.id] });
      qc.setQueryData<Camera[]>(["cameras"], (prev) =>
        Array.isArray(prev)
          ? prev.map((c) => (c.id === camera.id ? { ...c, observed_state: "DISABLED" } : c))
          : prev,
      );
      await qc.invalidateQueries({ queryKey: ["cameras"] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Disable camera failed.");
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, camera.id, isDisabled, qc]);

  const handleEnable = useCallback(async () => {
    if (actionBusy) return;
    setActionBusy(true);
    errorCountRef.current = 0;
    setErrorCount(0);
    setRetryWaiting(false);
    setRetryStamp(Date.now());
    setImgError(false);
    setActionError(null);
    try {
      await enableCamera(camera.id);
      qc.setQueryData<Camera[]>(["cameras"], (prev) =>
        Array.isArray(prev)
          ? prev.map((c) => (c.id === camera.id ? { ...c, observed_state: "STREAMING" } : c))
          : prev,
      );
      await qc.invalidateQueries({ queryKey: ["cameras"] });
      await qc.invalidateQueries({ queryKey: ["camera-health", camera.id] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Resume camera failed.");
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, camera.id, qc]);

  const handleDelete = useCallback(async () => {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    void qc.cancelQueries({ queryKey: ["camera-playback", camera.id] });
    void qc.cancelQueries({ queryKey: ["camera-observations", camera.id] });
    void qc.cancelQueries({ queryKey: ["camera-health", camera.id] });
    try {
      await deleteCamera(camera.id);
      qc.removeQueries({ queryKey: ["camera-playback", camera.id] });
      qc.removeQueries({ queryKey: ["camera-observations", camera.id] });
      qc.removeQueries({ queryKey: ["camera-health", camera.id] });
      qc.setQueryData<Camera[]>(["cameras"], (prev) =>
        Array.isArray(prev) ? prev.filter((c) => c.id !== camera.id) : prev,
      );
      await qc.invalidateQueries({ queryKey: ["cameras"] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Remove camera failed.");
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, camera.id, qc]);

  // Hook for fence drawing interactions
  const {
    hoverCoords,
    handleFenceMouseMove,
    handleFenceMouseLeave,
    handleFenceClick,
    fencePointsStr,
  } = useFenceDrawing({
    fencePoints,
    fenceDrawing,
    onFencePoint,
    onRemoveFencePoint,
  });

  // NOTE: no local Backspace/Delete undo handler here — Cockpit owns the fence
  // state and already handles undo. A second handler double-removes (or acts on
  // a stale index depending on listener order).

  // Stream observations polling: 120ms while active, paused when tab hidden or camera disabled/stopped.
  const { data: observations } = useQuery({
    queryKey: ["camera-observations", camera.id],
    queryFn: () => fetchCameraObservations(camera.id),
    refetchInterval: pageVisible && !isDisabled && !stopped ? 120 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 80,
    notifyOnChangeProps: ["data"],
    retry: false,
    enabled: pageVisible && !isDisabled && !stopped,
  });

  // Reset stream error state if camera changes
  useEffect(() => {
    errorCountRef.current = 0;
    setErrorCount(0);
    setRetryWaiting(false);
    setRetryStamp(null);
    setImgError(false);
    clearRetryTimer();
    return clearRetryTimer;
  }, [camera.id, camera.endpoint, camera.stream_epoch, clearRetryTimer]);

  // Measure container size with ResizeObserver (rounded + equality-checked to avoid layout churn)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const nextW = Math.round(entry.contentRect.width);
        const nextH = Math.round(entry.contentRect.height);
        setContainerSize((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        );
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveAspect = videoAspect || observations?.aspect_ratio || 16 / 9;

  const renderedDimensions = useMemo(() => {
    const cw = containerSize.width;
    const ch = containerSize.height;
    if (!cw || !ch) return { width: "100%", height: "100%" };
    const aspect = effectiveAspect;
    if (cw / ch > aspect) {
      const w = ch * aspect;
      return { width: `${Math.round(w)}px`, height: `${Math.round(ch)}px` };
    }
    const w = cw;
    const h = w / aspect;
    return { width: `${Math.round(w)}px`, height: `${Math.round(h)}px` };
  }, [containerSize, effectiveAspect]);

  const tracks = observations?.tracks;
  const detections = observations?.detections;
  const faces = observations?.faces;

  const boxes: Box[] = useMemo(() => {
    if (suppressOverlays) return [];
    const activeKeys = new Set<string>();
    const filtered = tracks ?? detections ?? [];

    const plateByTrackId = new Map<string, string>();
    if (observations?.plates) {
      for (const p of observations.plates) {
        if (p.track_id !== undefined && p.text) {
          plateByTrackId.set(String(p.track_id), p.text);
        }
      }
    }
    const textPlateDetections: NonNullable<typeof observations>["plate_detections"] = [];
    if (observations?.plate_detections) {
      for (const p of observations.plate_detections) {
        if (!p.text) continue;
        textPlateDetections.push(p);
        if (p.track_id !== undefined && !plateByTrackId.has(String(p.track_id))) {
          plateByTrackId.set(String(p.track_id), p.text);
        }
      }
    }

    const result = filtered.map((item, idx) => {
      const rawBbox = item.bbox_norm;
      const trackKey =
        "track_id" in item && item.track_id !== undefined
          ? `track-${item.track_id}`
          : `det-${item.class_name}-${idx}`;
      activeKeys.add(trackKey);
      const prev = smoothedTrackCoordsRef.current.get(trackKey);
      let smoothed = rawBbox;
      if (prev) {
        const alpha = 0.70;
        smoothed = [
          (1 - alpha) * prev[0] + alpha * rawBbox[0],
          (1 - alpha) * prev[1] + alpha * rawBbox[1],
          (1 - alpha) * prev[2] + alpha * rawBbox[2],
          (1 - alpha) * prev[3] + alpha * rawBbox[3],
        ];
      }
      smoothedTrackCoordsRef.current.set(trackKey, smoothed);

      const [x1, y1, x2, y2] = smoothed;
        const width = x2 - x1;
        const tightened = item.class_name === "person" ? width * 0.88 : width;
        const trackItem =
          "track_id" in item
            ? (item as {
                identity?: {
                  name: string;
                  score: number;
                  tier: string;
                  threat_level?: string;
                  locked: boolean;
                } | null;
              })
            : null;
        const identity = trackItem?.identity;
        const isWatchlistMatch = Boolean(identity && identity.name);
        // Trust the backend `intrusion` flag — never recompute intrusion
        // geometry in the frontend (audit ruling).
        const isFenceIntrusion = "intrusion" in item && Boolean((item as { intrusion?: boolean }).intrusion);

        const threatLevel = identity?.threat_level?.toUpperCase();
        const isCritical = threatLevel === "CRITICAL" || identity?.tier === "RED";
        const targetName = identity?.name;

        const rawClass = item.class_name?.toLowerCase() ?? "";
        const isVehicle = ["car", "truck", "bus", "motorcycle"].includes(rawClass);
        const trackIdStr = "track_id" in item && item.track_id !== undefined ? String(item.track_id) : undefined;

        let plateText = (trackItem as { plate?: string | null })?.plate || null;
        if (!plateText && trackIdStr) {
          plateText = plateByTrackId.get(trackIdStr) ?? null;
        }
        if (!plateText && isVehicle && textPlateDetections.length > 0) {
          const matched = textPlateDetections.find((p) => {
            if (!p.text || !p.bbox_norm) return false;
            const [px1, py1, px2, py2] = p.bbox_norm;
            const pcx = (px1 + px2) / 2;
            const pcy = (py1 + py2) / 2;
            return pcx >= x1 && pcx <= x2 && pcy >= y1 && pcy <= y2;
          });
          if (matched?.text) plateText = matched.text;
        }

        const hasPlate = Boolean(plateText);
        const vehicleName = item.class_name
          ? `${item.class_name.charAt(0).toUpperCase()}${item.class_name.slice(1).toLowerCase()}`
          : "Vehicle";
        const vehiclePlateLabel = hasPlate
          ? isVehicle
            ? `${vehicleName} ${plateText!.toUpperCase()}`
            : plateText!.toUpperCase()
          : undefined;

        const displayLabel = isFenceIntrusion
          ? (isWatchlistMatch
              ? `ROI INTRUDER: [${targetName}]`
              : vehiclePlateLabel
              ? `ROI INTRUDER: [${vehiclePlateLabel}]`
              : "ROI INTRUDER")
          : isWatchlistMatch
          ? (isCritical ? `CRITICAL: [${targetName}]` : `TARGET: [${targetName}]`)
          : vehiclePlateLabel
          ? vehiclePlateLabel
          : item.class_name;

        return {
          x: x1 + (width - tightened) / 2,
          y: y1,
          w: tightened,
          h: y2 - y1,
          label: displayLabel,
          confidence: isWatchlistMatch ? identity?.score : item.confidence,
          trackId: trackIdStr,
          isAlert: isWatchlistMatch || isFenceIntrusion,
          isFenceIntrusion,
          targetName: targetName,
          threatLevel: threatLevel,
          isCritical: isCritical,
          isPlate: hasPlate,
          plateText: plateText || undefined,
          vehicleClass: isVehicle ? item.class_name : undefined,
          rawClass,
        };
      });

    if (smoothedTrackCoordsRef.current.size > 50) {
      for (const k of Array.from(smoothedTrackCoordsRef.current.keys())) {
        if (!activeKeys.has(k)) smoothedTrackCoordsRef.current.delete(k);
      }
    }

    return result
      .filter(
        (item) =>
          item.label &&
          (item.isPlate ||
            item.isAlert ||
            ["person", "car", "truck", "bus", "motorcycle", "bicycle"].includes(
              (item.rawClass || item.label).toLowerCase()
            ))
      )
      .sort((a, b) => {
        if (Boolean(a.isCritical) !== Boolean(b.isCritical)) {
          return a.isCritical ? -1 : 1;
        }
        if (Boolean(a.isAlert) !== Boolean(b.isAlert)) {
          return a.isAlert ? -1 : 1;
        }
        return (b.confidence ?? 0) - (a.confidence ?? 0);
      });
  }, [suppressOverlays, tracks, detections, observations?.plates, observations?.plate_detections]);

  const minFaceConf = 0.50;
  const isMinimal = preset === "clean" || mode === "minimal";
  const faceBoxes: Box[] = useMemo(() => {
    if (suppressOverlays || isMinimal) return [];
    const activeFaceKeys = new Set<string>();
    const result = (faces ?? [])
      .filter((face) => (face.confidence ?? 0) >= minFaceConf)
      .map((face, fIdx) => {
        const rawBbox = face.bbox_norm;
        let faceKey =
          face.track_id !== undefined && face.track_id !== null
            ? `face-track-${face.track_id}`
            : "";
        if (!faceKey) {
          const cx = Math.round(((rawBbox[0] + rawBbox[2]) / 2) * 20) / 20;
          const cy = Math.round(((rawBbox[1] + rawBbox[3]) / 2) * 20) / 20;
          faceKey = `face-pos-${cx}-${cy}`;
        }
        activeFaceKeys.add(faceKey);
        const prev = smoothedFaceCoordsRef.current.get(faceKey);
        let smoothed = rawBbox;
        if (prev) {
          const alpha = 0.70;
          smoothed = [
            (1 - alpha) * prev[0] + alpha * rawBbox[0],
            (1 - alpha) * prev[1] + alpha * rawBbox[1],
            (1 - alpha) * prev[2] + alpha * rawBbox[2],
            (1 - alpha) * prev[3] + alpha * rawBbox[3],
          ];
        }
        smoothedFaceCoordsRef.current.set(faceKey, smoothed);

        const [x1, y1, x2, y2] = smoothed;
        const conf = face.confidence ?? 0;
        return {
          x: x1,
          y: y1,
          w: x2 - x1,
          h: y2 - y1,
          label: "Face",
          confidence: conf,
          trackId: face.track_id !== undefined && face.track_id !== null ? String(face.track_id) : undefined,
          isAlert: false,
          isFace: true,
          faceIndex: fIdx,
        };
      });

    if (smoothedFaceCoordsRef.current.size > 50) {
      for (const k of Array.from(smoothedFaceCoordsRef.current.keys())) {
        if (!activeFaceKeys.has(k)) smoothedFaceCoordsRef.current.delete(k);
      }
    }
    return result;
  }, [suppressOverlays, faces, isMinimal]);

  const plateBoxes: Box[] = useMemo(() => {
    if (suppressOverlays) return [];
    // Suppress bumper boxes if the parent vehicle already displays the plate,
    // or if the vehicle is already tracked and rendered in boxes
    const activeVehiclePlates = new Set<string>();
    const activeVehicleTracks = new Set<string>();
    for (const b of boxes) {
      if (b.trackId) activeVehicleTracks.add(b.trackId);
      if (b.plateText) activeVehiclePlates.add(b.plateText.toUpperCase());
      if (b.label) activeVehiclePlates.add(b.label.toUpperCase());
    }

    const detectionsPlates = observations?.plate_detections ?? [];
    const result: Box[] = [];

    for (const d of detectionsPlates) {
      if (!d.bbox_norm) continue;
      const tid = d.track_id !== undefined ? String(d.track_id) : undefined;
      const pText = d.text ? d.text.trim().toUpperCase() : undefined;
      const conf = d.confidence || 0;

      // Filter out invalid/empty/zero-confidence detections:
      // NEVER show 0% confidence boxes or empty "NUMBER PLATE" placeholders!
      if (!pText || conf <= 0 || conf < 0.40) continue;

      // If this plate belongs to a vehicle already tracked and drawn on screen,
      // suppress the duplicate sub-box (the vehicle box itself displays the plate).
      if (tid && activeVehicleTracks.has(tid)) continue;
      if (activeVehiclePlates.has(pText)) continue;

      const [x1, y1, x2, y2] = d.bbox_norm;
      result.push({
        x: x1,
        y: y1,
        w: x2 - x1,
        h: y2 - y1,
        label: pText,
        confidence: conf,
        trackId: tid,
        isAlert: false,
        isPlate: true,
        plateText: d.text,
      });
    }

    return result;
  }, [suppressOverlays, observations?.plate_detections, boxes]);

  const allBoxes = useMemo(() => {
    return [...boxes, ...faceBoxes, ...plateBoxes];
  }, [boxes, faceBoxes, plateBoxes]);

  const activeSelectedBox = useMemo(() => {
    if (!selectedBox) return null;
    if (selectedBox.trackId) {
      const selectedIsFace = selectedBox.label.toLowerCase() === "face";
      const match = allBoxes.find(
        (b) =>
          b.trackId === selectedBox.trackId &&
          Boolean(b.isPlate) === Boolean(selectedBox.isPlate) &&
          (b.label.toLowerCase() === "face") === selectedIsFace,
      );
      if (match) return match;
    }
    return selectedBox;
  }, [selectedBox, allBoxes]);

  const handleSelectBox = useCallback(
    (box: Box) => {
      setSelectedBox(box);
      const img = imgRef.current;
      if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
        try {
          const canvas = document.createElement("canvas");
          const iw = img.naturalWidth;
          const ih = img.naturalHeight;
          const bx = Math.max(0, Math.min(1, box.x));
          const by = Math.max(0, Math.min(1, box.y));
          const bw = Math.max(0.01, Math.min(1 - bx, box.w));
          const bh = Math.max(0.01, Math.min(1 - by, box.h));

          const sx = Math.floor(bx * iw);
          const sy = Math.floor(by * ih);
          const sw = Math.max(1, Math.floor(bw * iw));
          const sh = Math.max(1, Math.floor(bh * ih));

          canvas.width = 160;
          canvas.height = 160;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 160, 160);
            setTargetThumb(canvas.toDataURL("image/jpeg", 0.9));
            return;
          }
        } catch {
          // Fall back to schematic thumbnail
        }
      }
      setTargetThumb(createFallbackThumb(box));
    },
    [],
  );

  const handlePutOnWatchlist = useCallback(() => {
    if (!activeSelectedBox) return;
    const isPlate = Boolean(activeSelectedBox.isPlate || activeSelectedBox.label.startsWith("NUMBER PLATE"));
    let plateText = activeSelectedBox.plateText || null;
    if (!plateText) {
      if (isPlate) {
        const m = activeSelectedBox.label.match(/NUMBER PLATE:\s*([^\s]+)/i);
        if (m?.[1]) plateText = m[1];
        else if (activeSelectedBox.label && activeSelectedBox.label.toUpperCase() !== "NUMBER PLATE") {
          plateText = activeSelectedBox.label;
        }
      } else {
        const m = activeSelectedBox.label.match(/\[([A-Z0-9]+)\]/i);
        if (m?.[1]) plateText = m[1];
      }
    }

    onInspectTarget?.({
      trackId: activeSelectedBox.trackId,
      label: activeSelectedBox.label,
      confidence: activeSelectedBox.confidence,
      thumbnail: targetThumb,
      targetType: isPlate || plateText ? "plate" : "face",
      plateNumber: plateText || undefined,
      vehicleClass: activeSelectedBox.vehicleClass || undefined,
    });
    setSelectedBox(null);
  }, [activeSelectedBox, onInspectTarget, targetThumb]);

  const handleTileClick = useCallback(() => {
    onSelectCamera?.();
  }, [onSelectCamera]);

  const handleTileKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelectCamera?.();
      }
    },
    [onSelectCamera],
  );

  const handleImageLoad = useCallback(() => {
    setImgError(false);
    setRetryWaiting(false);
    errorCountRef.current = 0;
    setErrorCount(0);
    const img = imgRef.current;
    if (img && img.naturalWidth && img.naturalHeight) {
      setVideoAspect(img.naturalWidth / img.naturalHeight);
    }
  }, []);

  // MJPEG onError counter + timed retry with a cache-busted ?_t= timestamp.
  // After MJPEG_MAX_RETRIES the tile goes dead with a manual Reconnect action.
  const handleImageError = useCallback(() => {
    clearRetryTimer();
    errorCountRef.current += 1;
    const count = errorCountRef.current;
    setErrorCount(count);
    if (count <= MJPEG_MAX_RETRIES) {
      setRetryWaiting(true);
      retryTimer.current = window.setTimeout(() => {
        retryTimer.current = null;
        setImgError(false);
        setRetryWaiting(false);
        setRetryStamp(Date.now());
      }, MJPEG_RETRY_DELAY_MS);
    } else {
      setRetryWaiting(false);
      setImgError(true);
    }
  }, [clearRetryTimer]);
  const handleCloseInspector = useCallback(() => setSelectedBox(null), []);

  const runtimeLabel = observations?.runtime?.toUpperCase() || "DIRECTML";
  const nightInfo = observations?.night;
  const nightTitle = useMemo(() => {
    if (!nightInfo?.is_night) return undefined;
    const score = nightInfo.illumination_score ?? 0;
    const pct = score > 1 ? Math.round((score / 255) * 100) : Math.round(score * 100);
    return `Night / IR Mode Active (illumination: ${pct}%, limitation: ${nightInfo.limitation || "none"})`;
  }, [nightInfo]);

  const handleSoloClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onSolo?.();
    },
    [onSolo],
  );

  const visionStyle = useMemo(() => getTacticalFilterStyle(visionMode), [visionMode]);

  const inspectorStyle = useMemo(() => getInspectorStyle(activeSelectedBox), [activeSelectedBox]);

  const sourceUnavailable = camera.observed_state === "OFFLINE" || camera.observed_state === "DISABLED";
  const sourceReconnecting = camera.observed_state === "RECONNECTING" || camera.observed_state === "CONNECTING";
  const retryingStream = errorCount > 0 && !imgError;
  const streamUrl = base(`/api/v1/cameras/${camera.id}/stream?_t=${retryStamp ?? camera.stream_epoch}`);
  const targetCount = suppressOverlays ? 0 : allBoxes.filter((b) => !b.isPlate).length;

  return (
    <div
      data-testid={`live-player-${camera.id}`}
      className={`tile group relative select-none ${
        isSolo ? "ring-2 ring-[var(--accent)]" : ""
      }`}
      tabIndex={0}
      onClick={handleTileClick}
      onKeyDown={handleTileKeyDown}
    >
      {/* Tactical SVG filter definitions (mounted only when Ironbow thermal filter is active) */}
      {visionMode === "ironbow" && <TacticalVisionSVGDefs />}

      {/* Video Top HUD Bar */}
      <div className="absolute top-2.5 left-2.5 right-2.5 flex flex-col gap-1.5 text-xs text-white z-20 pointer-events-none">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="hud-badge pointer-events-auto max-w-full">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                sourceUnavailable
                  ? "bg-[#f57575]"
                  : sourceReconnecting
                  ? "bg-[#f2a74b]"
                  : "bg-[#4ad295]"
              }`}
            />
            <span className="font-semibold text-[#f1f4f3] text-xs tracking-tight truncate max-w-[170px] sm:max-w-[240px]">
              {camera.name}
            </span>
            <span className="text-[11px] text-[#a1aeaa] font-mono shrink-0">
              [{runtimeLabel}]
            </span>
          </div>

          <div className="flex items-center gap-1.5 pointer-events-auto flex-wrap justify-end ml-auto">
            {/* Tactical Vision Enhancement Selector */}
            <TacticalVisionSelector mode={visionMode} onChange={setVisionMode} />

            {nightInfo?.is_night && (
              <div
                className="hud-badge !border-[#6ea8ff]/45 text-[11px] font-mono text-[#c8deff]"
                title={nightTitle}
              >
                <MoonIcon className="w-3 h-3 text-[#6ea8ff]" />
                <span>IR NIGHT</span>
              </div>
            )}

            {observations?.night?.limitation && observations.night.limitation.includes("low visibility") && (
              <div
                className="hud-badge !border-[#f2a74b]/50 text-[11px] font-mono text-[#fcd9a8]"
                title={observations.night.limitation}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[#f2a74b]" />
                <span>LOW LIGHT</span>
              </div>
            )}

            {targetCount > 0 && (
              <div className="hud-badge text-[11px] font-mono text-[#f1f4f3]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#f2a74b]" />
                <span>
                  {targetCount} {targetCount === 1 ? "Target" : "Targets"}
                </span>
              </div>
            )}

            {onSolo && (
              <button
                type="button"
                onClick={handleSoloClick}
                className="transport-button !min-h-7 !px-2"
                title={isSolo ? "Exit Theater Solo Mode" : "Expand to Theater Solo Mode"}
                aria-label={isSolo ? "Exit Theater Solo Mode" : "Expand to Theater Solo Mode"}
              >
                {isSolo ? <CompressIcon className="w-3.5 h-3.5" /> : <ExpandIcon className="w-3.5 h-3.5" />}
              </button>
            )}
          </div>
        </div>

        {/* Transient retry or Fence Drawing status row — never overlaps left/right HUD badges */}
        {fenceDrawing && (
          <div className="self-center pointer-events-none hud-badge !border-[#6ea8ff]/60 text-[#dceaff] text-[11px] font-mono max-w-full truncate">
            {fencePoints.length === 0
              ? "Click video to place Point 1"
              : fencePoints.length === 1
              ? "Point 1 set • Click Point 2 for Line Tripwire"
              : fencePoints.length === 2
              ? "Line Tripwire ready | Click more points for Polygon | Click a point to delete"
              : `Polygon Zone (${fencePoints.length} points) | Click points to add / delete | Save fence`}
          </div>
        )}

        {!fenceDrawing && retryingStream && (
          <div className="self-center pointer-events-none hud-badge !border-[#f2a74b]/60 text-[#fcd9a8] text-[11px] font-mono whitespace-nowrap">
            RETRYING STREAM [{errorCount}/{MJPEG_MAX_RETRIES}]
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="self-center pointer-events-auto hud-badge !border-[#f57575]/70 !bg-[#311719]/95 text-[#ffd8d8] text-[11px] font-mono max-w-full"
          >
            <span className="truncate">{actionError}</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setActionError(null);
              }}
              className="ml-1.5 underline cursor-pointer shrink-0"
              aria-label="Dismiss camera error"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Video Surface & Overlays */}
      <div
        ref={containerRef}
        className="w-full h-full flex items-center justify-center bg-[#060809] relative overflow-hidden"
      >
        <div
          className={`relative flex items-center justify-center select-none ${fenceDrawing ? "cursor-crosshair" : ""}`}
          onMouseMove={handleFenceMouseMove}
          onMouseLeave={handleFenceMouseLeave}
          onClick={handleFenceClick}
          style={renderedDimensions}
        >
          {isDisabled ? (
            <div className="text-[#edf1ef] text-xs p-6 text-center max-w-sm">
              <div className="font-semibold text-sm text-white">Camera feed disabled</div>
              <div className="mt-1 text-[#a1aeaa] text-xs font-mono break-all">
                {camera.endpoint || "Configured endpoint"}
              </div>
              <div className="mt-4 flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleEnable();
                  }}
                  className="rounded-[var(--r-control)] bg-[#6ea8ff] hover:bg-[#88b8ff] disabled:opacity-50 px-3.5 py-1.5 text-xs font-semibold text-[#08111f] transition-colors cursor-pointer"
                  aria-label="Resume camera"
                >
                  {actionBusy ? "Working..." : "Resume feed"}
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDelete();
                  }}
                  className="transport-button transport-button-danger disabled:opacity-50 px-3.5 py-1.5"
                  aria-label="Remove camera"
                >
                  Remove camera
                </button>
              </div>
            </div>
          ) : !imgError && !retryWaiting ? (
            <LiveStreamImage
              imgRef={imgRef}
              streamUrl={streamUrl}
              cameraName={camera.name}
              filterStyle={visionStyle}
              onLoad={handleImageLoad}
              onError={handleImageError}
            />
          ) : !imgError ? (
            <div className="w-full h-full bg-[#060809]" aria-label={`${camera.name} stream reconnecting`} />
          ) : (
            <div className="text-[#edf1ef] text-xs p-6 text-center max-w-sm">
              <div className="font-semibold text-sm text-white">
                {sourceReconnecting ? "Reconnecting to camera" : "Video signal unavailable"}
              </div>
              <div className="mt-1 text-[#a1aeaa] text-xs font-mono break-all">
                {camera.endpoint || "Configured endpoint"}
                {errorCount > 0 && ` (attempt ${errorCount}/${MJPEG_MAX_RETRIES})`}
              </div>
              <div className="mt-3 text-xs text-[#fcd9a8] bg-[#2d2111] border border-[#7c511d] rounded-[var(--r-control)] p-2.5">
                Ensure device is on the same network and stream is active.
              </div>
              <div className="mt-3 flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleReconnect();
                  }}
                  className="rounded-[var(--r-control)] bg-[#6ea8ff] hover:bg-[#88b8ff] disabled:opacity-50 px-3.5 py-1.5 text-xs font-semibold text-[#08111f] transition-colors cursor-pointer"
                  aria-label="Reconnect camera"
                >
                  Reconnect now
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDelete();
                  }}
                  className="transport-button transport-button-danger disabled:opacity-50 px-3.5 py-1.5"
                  aria-label="Remove camera"
                >
                  Remove camera
                </button>
              </div>
            </div>
          )}

          {/* Fence & Tripwire SVG Surface */}
          {(showFence || fenceDrawing) && fencePoints.length >= 1 && (
            <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
              <defs>
                <filter id={fenceGlowId} x="-20%" y="-20%" width="140%" height="140%">
                  <feDropShadow dx="0" dy="0" stdDeviation="0.8" floodColor={fenceDrawing ? "#facc15" : "#a855f7"} floodOpacity="0.85" />
                </filter>
              </defs>

              {(() => {
                const lastPt = fencePoints[fencePoints.length - 1];
                const p0 = fencePoints[0];
                if (!fenceDrawing || !hoverCoords || !lastPt) return null;
                return (
                  <>
                    <line
                      x1={lastPt[0] * 100}
                      y1={lastPt[1] * 100}
                      x2={hoverCoords[0] * 100}
                      y2={hoverCoords[1] * 100}
                      stroke="#facc15"
                      strokeWidth="1.5"
                      strokeDasharray="2,2"
                      opacity="0.75"
                    />
                    {fencePoints.length >= 2 && p0 && (
                      <line
                        x1={hoverCoords[0] * 100}
                        y1={hoverCoords[1] * 100}
                        x2={p0[0] * 100}
                        y2={p0[1] * 100}
                        stroke="#facc15"
                        strokeWidth="1"
                        strokeDasharray="3,3"
                        opacity="0.4"
                      />
                    )}
                  </>
                );
              })()}

              {fencePoints.length >= 3 && (
                <polygon
                  points={fencePointsStr}
                  fill={fenceDrawing ? "rgba(250, 204, 21, 0.12)" : "rgba(168, 85, 247, 0.15)"}
                  stroke={fenceDrawing ? "#facc15" : "#a855f7"}
                  strokeWidth={fenceDrawing ? "2" : "2"}
                  filter={`url(#${fenceGlowId})`}
                />
              )}

              {(() => {
                const fp0 = fencePoints[0];
                const fp1 = fencePoints[1];
                if (fencePoints.length !== 2 || !fp0 || !fp1) return null;
                return (
                  <g>
                    <line
                      x1={fp0[0] * 100}
                      y1={fp0[1] * 100}
                      x2={fp1[0] * 100}
                      y2={fp1[1] * 100}
                      stroke={fenceDrawing ? "#facc15" : "#a855f7"}
                      strokeWidth="2.5"
                      filter={`url(#${fenceGlowId})`}
                    />
                    <text
                      x={((fp0[0] + fp1[0]) / 2) * 100}
                      y={((fp0[1] + fp1[1]) / 2) * 100 - 2}
                      fill={fenceDrawing ? "#fef08a" : "#e9d5ff"}
                      fontSize="2.2"
                      fontWeight="700"
                      textAnchor="middle"
                      fontFamily="ui-monospace, Consolas, monospace"
                    >
                      TRIPWIRE LINE
                    </text>
                  </g>
                );
              })()}

              {fencePoints.map(([x, y], idx) => (
                <g key={idx}>
                  <circle
                    cx={x * 100}
                    cy={y * 100}
                    r={fenceDrawing ? 3.2 : 2.2}
                    fill={idx === 0 && fenceDrawing ? "#22c55e" : fenceDrawing ? "#eab308" : "#c084fc"}
                    stroke="#000"
                    strokeWidth="0.8"
                    className={fenceDrawing && idx < fencePoints.length - 1 ? "pointer-events-auto cursor-pointer" : ""}
                    onClick={
                      fenceDrawing && onRemoveFencePoint && idx < fencePoints.length - 1
                        ? (e) => {
                            e.stopPropagation();
                            if (Date.now() - lastFenceAddAtRef.current < 320) {
                              return;
                            }
                            onRemoveFencePoint(idx);
                          }
                        : undefined
                    }
                  />
                  <text
                    x={x * 100}
                    y={y * 100 + 0.9}
                    fill="#000000"
                    fontSize="2.2"
                    fontWeight="800"
                    textAnchor="middle"
                    fontFamily="ui-monospace, Consolas, monospace"
                    className="pointer-events-none select-none"
                  >
                    {idx + 1}
                  </text>
                </g>
              ))}
            </svg>
          )}

          {/* HUD SVG Overlays */}
          {!suppressOverlays && (
            <OverlayCanvas
              boxes={allBoxes}
              mode={mode}
              preset={preset}
              showPeople={showPeople}
              showFaces={showFaces}
              showLabels={showLabels}
              showConfidence={showConfidence}
              selectedTrackId={activeSelectedBox?.trackId}
              interactive={!fenceDrawing}
              onSelectBox={handleSelectBox}
            />
          )}

          {/* Modular Target Inspector Card */}
          {!suppressOverlays && activeSelectedBox && (
            <TargetInspector
              box={activeSelectedBox}
              thumbnail={targetThumb}
              style={inspectorStyle}
              onClose={handleCloseInspector}
              onPutOnWatchlist={handlePutOnWatchlist}
            />
          )}
        </div>
      </div>

      {/* Video Bottom Status Strip */}
      <div
        data-testid={`tile-bottom-status-${camera.id}`}
        className="absolute bottom-2.5 left-2.5 right-2.5 flex items-center justify-between gap-2 pointer-events-none z-20"
      >
        <TileHealth disabled={isDisabled || stopped} id={camera.id} pageVisible={pageVisible} />
        <div className="flex items-center gap-1.5 shrink-0">
          {isFootage && playback && (
            <span className="hud-badge text-[11px] text-[#edf1ef] font-mono">
              {playback.state.toUpperCase()}
            </span>
          )}
          <span className="hud-badge text-[11px] text-[#c4cdc9] font-mono hidden sm:inline-flex">
            {sourceUnavailable
              ? "OFFLINE"
              : sourceReconnecting
              ? "RECONNECTING"
              : retryingStream
              ? `RETRYING ${errorCount}/${MJPEG_MAX_RETRIES}`
              : "CONNECTED"}
          </span>
        </div>
      </div>

      {/* Modular Playback Scrubber / Transport Controls */}
      {!isDisabled && !stopped && (
        <PlaybackScrubber
          isFootage={isFootage}
          playback={playback}
          transportBusy={transportBusy}
          actionBusy={actionBusy}
          seekError={seekError}
          onTransport={runTransport}
          onSeek={handleSeek}
          onReconnect={handleReconnect}
          onDisable={handleDisable}
        />
      )}
    </div>
  );
});

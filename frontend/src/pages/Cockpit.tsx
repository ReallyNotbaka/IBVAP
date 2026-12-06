import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
} from "@/components/liquid-glass";
import { toast } from "@/components/liquid-glass/glass-toast";
import { deleteCameraFence, setCameraFence, useCameras, useWatchlist, useEvents } from "../lib/api";
import { playTacticalAlert } from "../lib/audio";
import { CameraTile, type TargetInspectData } from "../components/CameraTile";
import { AlertRail } from "../components/AlertRail";
import { HealthBar } from "../components/HealthBar";
import type { OverlayPreset } from "../components/OverlayCanvas";
import {
  CompressIcon,
  UserIcon,
  FaceIcon,
  TagIcon,
  BellIcon,
  CloseIcon,
  PercentIcon,
} from "../components/Icons";
import { TacticalRadarModal } from "../components/TacticalRadarModal";
import { MilitarySitrepModal } from "../components/MilitarySitrepModal";
import { TargetDossierModal } from "../components/TargetDossierModal";

const EMPTY_FENCE: [number, number][] = [];
const SECURITY_EXCLUDE_TYPES = ["target_entered", "target_exited", "target_lost"];

const CockpitTile = memo(function CockpitTile({
  camera,
  preset,
  showPeople,
  showFaces,
  showLabels,
  showConfidence,
  isSolo,
  fencePoints,
  showFence,
  fenceDrawing,
  onInspectTarget,
  onSoloToggle,
  onSelectCamera,
  onFencePoint,
  onRemoveFencePoint,
  onStopped,
}: {
  camera: Parameters<typeof CameraTile>[0]["camera"];
  preset: OverlayPreset;
  showPeople: boolean;
  showFaces: boolean;
  showLabels: boolean;
  showConfidence: boolean;
  isSolo: boolean;
  fencePoints: [number, number][];
  showFence: boolean;
  fenceDrawing: boolean;
  onInspectTarget?: ((target: TargetInspectData) => void) | undefined;
  onSoloToggle: (id: string) => void;
  onSelectCamera: (id: string) => void;
  onFencePoint: (cameraId: string, point: [number, number]) => void;
  onRemoveFencePoint: (cameraId: string, index: number) => void;
  onStopped: () => void;
}) {
  const cameraId = camera.id;
  const handleSolo = useCallback(() => onSoloToggle(cameraId), [onSoloToggle, cameraId]);
  const handleSelect = useCallback(() => onSelectCamera(cameraId), [onSelectCamera, cameraId]);
  const handlePoint = useCallback(
    (point: [number, number]) => onFencePoint(cameraId, point),
    [onFencePoint, cameraId],
  );
  const handleRemovePoint = useCallback(
    (index: number) => onRemoveFencePoint(cameraId, index),
    [onRemoveFencePoint, cameraId],
  );
  return (
    <CameraTile
      camera={camera}
      preset={preset}
      showPeople={showPeople}
      showFaces={showFaces}
      showLabels={showLabels}
      showConfidence={showConfidence}
      isSolo={isSolo}
      onSolo={handleSolo}
      onInspectTarget={onInspectTarget}
      onStopped={onStopped}
      fencePoints={fencePoints}
      showFence={showFence}
      fenceDrawing={fenceDrawing}
      onSelectCamera={handleSelect}
      onFencePoint={handlePoint}
      onRemoveFencePoint={handleRemovePoint}
    />
  );
});

export const Cockpit = memo(function Cockpit({
  modalOpen,
  onOpenWatchlist,
  onInspectTarget,
}: {
  modalOpen?: boolean;
  onOpenWatchlist?: () => void;
  onInspectTarget?: (target: TargetInspectData) => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { data: cameras = [], isFetched: camerasFetched } = useCameras();
  const { data: suspects = [] } = useWatchlist(drawerOpen);
  const { data: events = [], isFetched: eventsFetched } = useEvents({
    limit: 25,
    exclude_types: SECURITY_EXCLUDE_TYPES,
  });

  const [solo, setSolo] = useState<string | null>(null);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(null);

  const [preset, setPreset] = useState<OverlayPreset>("all");
  const [showPeople, setShowPeople] = useState(true);
  const [showFaces, setShowFaces] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [showConfidence, setShowConfidence] = useState(true);

  const [fencePoints, setFencePoints] = useState<Record<string, [number, number][]>>({});
  const [drawingFenceFor, setDrawingFenceFor] = useState<string | null>(null);
  const [showFence, setShowFence] = useState(false);
  const [fenceSaveState, setFenceSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [fenceDeleteError, setFenceDeleteError] = useState("");

  const [radarOpen, setRadarOpen] = useState(false);
  const [sitrepOpen, setSitrepOpen] = useState(false);
  const [dossierOpen, setDossierOpen] = useState(false);

  const n = cameras.length;
  const soloCamera = useMemo(
    () => (solo ? cameras.find((c) => c.id === solo) ?? null : null),
    [solo, cameras],
  );
  const displayedCameras = useMemo(() => (soloCamera ? [soloCamera] : cameras), [soloCamera, cameras]);
  const displayN = soloCamera ? 1 : n;

  const suspectList = useMemo(() => (Array.isArray(suspects) ? suspects : []), [suspects]);
  const eventList = useMemo(
    () =>
      (Array.isArray(events) ? events : []).filter(
        (ev) => !["target_entered", "target_exited", "target_lost"].includes((ev.event_type || "").toLowerCase()),
      ),
    [events],
  );
  const alertCount = eventList.length;
  const suspectSightings = useMemo(
    () => suspectList.filter((s) => (s && s.sight_count ? s.sight_count > 0 : false)),
    [suspectList],
  );

  const seenAlertIdsRef = useRef<Set<string>>(new Set());
  const seededAlertsRef = useRef(false);
  useEffect(() => {
    if (!eventsFetched) return;
    if (!seededAlertsRef.current) {
      seenAlertIdsRef.current = new Set(events.map((ev) => ev.id));
      seededAlertsRef.current = true;
      return;
    }
    if (events.length > 0) {
      let highestAlert: "CRITICAL" | "HIGH" | null = null;
      for (const ev of events) {
        if (seenAlertIdsRef.current.has(ev.id)) continue;
        const threat = (ev.explanation?.threat_level || ev.explanation?.tier || "LOW").toUpperCase();
        const isCritical =
          threat === "CRITICAL" || threat === "RED" || ev.event_type.toLowerCase().includes("watchlist");
        const isHigh = threat === "HIGH" || ev.event_type.toLowerCase().includes("intrusion");
        if (isCritical) {
          highestAlert = "CRITICAL";
          break;
        }
        if (isHigh) {
          highestAlert = "HIGH";
        }
      }
      if (highestAlert) {
        playTacticalAlert(highestAlert);
      }
      seenAlertIdsRef.current = new Set(events.map((ev) => ev.id));
    }
  }, [events, eventsFetched]);

  useEffect(() => {
    if (!camerasFetched) return;
    if (solo && !cameras.some((c) => c.id === solo)) {
      setSolo(null);
    }
    if (selectedCameraId && !cameras.some((c) => c.id === selectedCameraId)) {
      setSelectedCameraId(null);
    }
    if (drawingFenceFor && !cameras.some((c) => c.id === drawingFenceFor)) {
      setDrawingFenceFor(null);
    }
  }, [cameras, camerasFetched, solo, selectedCameraId, drawingFenceFor]);

  const handleSoloToggle = useCallback((id: string) => {
    setSolo((prev) => (prev === id ? null : id));
  }, []);
  const handleSelectCamera = useCallback((id: string) => {
    setSelectedCameraId(id);
  }, []);
  const handleFencePoint = useCallback((cameraId: string, point: [number, number]) => {
    setFencePoints((previous) => {
      const current = previous[cameraId] ?? [];
      if (current.length >= 32) return previous;
      if (current.length > 0) {
        const last = current[current.length - 1];
        if (last && Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.015) {
          return previous;
        }
      }
      return { ...previous, [cameraId]: [...current, point] };
    });
  }, []);
  const handleRemoveFencePoint = useCallback((cameraId: string, index: number) => {
    setFencePoints((previous) => {
      const current = previous[cameraId] ?? [];
      return { ...previous, [cameraId]: current.filter((_, idx) => idx !== index) };
    });
  }, []);
  const handleStopped = useCallback(() => navigate("/"), [navigate]);
  const handleToggleDrawer = useCallback(() => setDrawerOpen((v) => !v), []);
  const handleCloseDrawer = useCallback(() => setDrawerOpen(false), []);
  const handleToggleShowFence = useCallback(() => setShowFence((visible) => !visible), []);
  const handleExitSolo = useCallback(() => setSolo(null), []);

  const tileFencePoints = useMemo(() => {
    const m: Record<string, [number, number][]> = {};
    for (const c of displayedCameras) {
      m[c.id] = fencePoints[c.id] ?? c.fence?.polygon ?? EMPTY_FENCE;
    }
    return m;
  }, [displayedCameras, fencePoints]);

  const tileShowFence = useMemo(() => {
    const m: Record<string, boolean> = {};
    for (const c of displayedCameras) {
      m[c.id] = showFence && Boolean(c.fence?.polygon?.length);
    }
    return m;
  }, [displayedCameras, showFence]);

  const tileDrawing = useMemo(() => {
    const m: Record<string, boolean> = {};
    for (const c of displayedCameras) {
      m[c.id] = drawingFenceFor === c.id;
    }
    return m;
  }, [displayedCameras, drawingFenceFor]);

  useEffect(() => {
    if (!drawingFenceFor) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        setFencePoints((prev) => {
          const pts = prev[drawingFenceFor] ?? [];
          if (pts.length === 0) return prev;
          return { ...prev, [drawingFenceFor]: pts.slice(0, -1) };
        });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [drawingFenceFor]);

  useEffect(() => {
    if (!drawerOpen) return;
    const handleDrawerEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", handleDrawerEscape);
    return () => window.removeEventListener("keydown", handleDrawerEscape);
  }, [drawerOpen]);

  const activeFenceCamera = useMemo(
    () =>
      soloCamera ??
      (drawingFenceFor
        ? cameras.find((c) => c.id === drawingFenceFor) ?? cameras[0]
        : selectedCameraId
          ? cameras.find((c) => c.id === selectedCameraId) ?? cameras[0]
          : cameras[0]),
    [soloCamera, drawingFenceFor, cameras, selectedCameraId],
  );

  return (
    <div className="w-full flex-1 flex flex-col">
      {/* Camera stage with a dedicated perimeter activity rail */}
      <div className="gg-split-workspace">
        <h1 className="visually-hidden">Live Surveillance Cockpit</h1>
        {/* Left Column: Primary Video Stage + Under-Video Control Row */}
        <div className="gg-main-stage">
          <div
            className="cockpit-grid w-full"
            data-n={String(displayN)}
            data-testid="cockpit-grid"
          >
            {displayedCameras.map((c) => (
              <CockpitTile
                key={c.id}
                camera={c}
                preset={preset}
                showPeople={showPeople}
                showFaces={showFaces}
                showLabels={showLabels}
                showConfidence={showConfidence}
                isSolo={Boolean(soloCamera)}
                onInspectTarget={onInspectTarget}
                onSoloToggle={handleSoloToggle}
                onSelectCamera={handleSelectCamera}
                onFencePoint={handleFencePoint}
                onRemoveFencePoint={handleRemoveFencePoint}
                onStopped={handleStopped}
                fencePoints={tileFencePoints[c.id] ?? EMPTY_FENCE}
                showFence={tileShowFence[c.id] ?? false}
                fenceDrawing={tileDrawing[c.id] ?? false}
              />
            ))}
          </div>

          {/* Under-Video Action Bar */}
          {n > 0 && (
            <div className="control-pill-bar">
              {/* Left: Active Sensor, Fence Controls & Tactical Views */}
              <div className="flex items-center gap-2 flex-wrap">
                {soloCamera ? (
                  <GlassButton
                    type="button"
                    size="sm"
                    material="clear"
                    onClick={handleExitSolo}
                    title="Exit Theater Solo Mode"
                    icon={<CompressIcon className="w-3.5 h-3.5" />}
                    iconPosition="start"
                  >
                    Exit Solo ({soloCamera.name})
                  </GlassButton>
                ) : (
                  <span className="inline-flex items-center gap-2 px-2 py-1 text-xs font-semibold text-[var(--ink-strong)]">
                    <span className="h-2 w-2 rounded-full bg-[var(--ok)]" />
                    <span>{activeFenceCamera?.name || `${n} Active`}</span>
                  </span>
                )}

                <div className="h-4 w-px bg-[var(--line)]" />

                {activeFenceCamera && (
                  <>
                    {(activeFenceCamera.fence?.polygon?.length ?? 0) > 0 && !drawingFenceFor && (
                      <GlassButton
                        type="button"
                        size="sm"
                        material={showFence ? "tinted" : "clear"}
                        className={showFence ? "bg-[var(--accent)] text-white" : ""}
                        onClick={handleToggleShowFence}
                      >
                        {showFence ? "Hide fence" : "Show fence"}
                      </GlassButton>
                    )}

                    <GlassButton
                      type="button"
                      size="sm"
                      material={drawingFenceFor === activeFenceCamera.id ? "tinted" : "clear"}
                      className={
                        drawingFenceFor === activeFenceCamera.id ? "bg-[var(--accent)] text-white" : ""
                      }
                      onClick={() => {
                        setFenceSaveState("idle");
                        if (drawingFenceFor === activeFenceCamera.id) {
                          setDrawingFenceFor(null);
                          setFencePoints((previous) => {
                            const next = { ...previous };
                            delete next[activeFenceCamera.id];
                            return next;
                          });
                        } else {
                          setDrawingFenceFor(activeFenceCamera.id);
                          setFencePoints((previous) => ({
                            ...previous,
                            [activeFenceCamera.id]: [],
                          }));
                        }
                      }}
                    >
                      {drawingFenceFor === activeFenceCamera.id
                        ? "Cancel drawing"
                        : (activeFenceCamera.fence?.polygon?.length ?? 0) > 0
                        ? "Redraw fence"
                        : "Draw fence"}
                    </GlassButton>

                    {drawingFenceFor === activeFenceCamera.id && (
                      <>
                        <span className="ui-badge ui-badge-accent">
                          {fencePoints[activeFenceCamera.id]?.length ?? 0} pts
                          {(fencePoints[activeFenceCamera.id]?.length ?? 0) === 2
                            ? " (Line Tripwire)"
                            : (fencePoints[activeFenceCamera.id]?.length ?? 0) >= 3
                            ? " (Polygon Zone)"
                            : ""}
                        </span>

                        <GlassButtonGroup aria-label="Fence point editing" size="sm" material="clear">
                          <GlassButtonGroupItem
                            type="button"
                            onClick={() => {
                              setFencePoints((prev) => {
                                const pts = prev[activeFenceCamera.id] ?? [];
                                return { ...prev, [activeFenceCamera.id]: pts.slice(0, -1) };
                              });
                            }}
                            disabled={(fencePoints[activeFenceCamera.id]?.length ?? 0) === 0}
                          >
                            Undo point
                          </GlassButtonGroupItem>

                          <GlassButtonGroupSeparator />

                          <GlassButtonGroupItem
                            type="button"
                            onClick={() => {
                              setFencePoints((prev) => ({ ...prev, [activeFenceCamera.id]: [] }));
                            }}
                            disabled={(fencePoints[activeFenceCamera.id]?.length ?? 0) === 0}
                          >
                            Clear points
                          </GlassButtonGroupItem>
                        </GlassButtonGroup>

                        {(fencePoints[activeFenceCamera.id]?.length ?? 0) >= 2 && (
                          <GlassButton
                            type="button"
                            size="sm"
                            material="tinted"
                            className="bg-[var(--accent)] text-white"
                            onClick={async () => {
                              const pts = fencePoints[activeFenceCamera.id] ?? [];
                              const fenceType = pts.length === 2 ? "line" : "polygon";
                              setFenceSaveState("saving");
                              try {
                                await setCameraFence(activeFenceCamera.id, pts, true, fenceType);
                                await qc.invalidateQueries({ queryKey: ["cameras"] });
                                setDrawingFenceFor(null);
                                setShowFence(true);
                                setFencePoints((prev) => {
                                  const next = { ...prev };
                                  delete next[activeFenceCamera.id];
                                  return next;
                                });
                                setFenceSaveState("saved");
                                toast.success(
                                  fenceType === "line" ? "Line tripwire saved" : "Polygon zone saved",
                                );
                              } catch {
                                setFenceSaveState("error");
                                toast.error("Failed to save fence");
                              }
                            }}
                            disabled={fenceSaveState === "saving"}
                          >
                            {fenceSaveState === "saving"
                              ? "Saving..."
                              : fenceSaveState === "error"
                              ? "Retry save"
                              : fenceSaveState === "saved"
                              ? "Saved"
                              : (fencePoints[activeFenceCamera.id]?.length ?? 0) === 2
                              ? "Save line fence"
                              : "Save polygon fence"}
                          </GlassButton>
                        )}
                      </>
                    )}

                    {(activeFenceCamera.fence?.polygon?.length ?? 0) > 0 && !drawingFenceFor && (
                      <GlassButton
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--signal)] text-white"
                        onClick={async () => {
                          setFenceDeleteError("");
                          try {
                            await deleteCameraFence(activeFenceCamera.id);
                            setFencePoints((prev) => {
                              const next = { ...prev };
                              delete next[activeFenceCamera.id];
                              return next;
                            });
                            await qc.invalidateQueries({ queryKey: ["cameras"] });
                            toast.info("Fence removed");
                          } catch (err) {
                            setFenceDeleteError(
                              err instanceof Error && err.message
                                ? err.message
                                : "Could not delete fence.",
                            );
                          }
                        }}
                      >
                        Delete fence
                      </GlassButton>
                    )}
                    {fenceDeleteError && (
                      <span role="alert" className="text-[11px] font-medium text-[var(--signal)]">
                        {fenceDeleteError}
                      </span>
                    )}
                  </>
                )}

                <div role="group" aria-label="Tactical modules" className="flex flex-wrap items-center gap-2 max-w-full">
                  <GlassButton type="button" size="sm" material="clear" onClick={() => setRadarOpen(true)}>
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" />
                    <span>BEV Radar</span>
                  </GlassButton>
                  <GlassButton type="button" size="sm" material="clear" onClick={() => setSitrepOpen(true)}>
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
                    <span>Military SITREP</span>
                  </GlassButton>
                  <GlassButton type="button" size="sm" material="clear" onClick={() => setDossierOpen(true)}>
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--warn)]" />
                    <span>Target Dossier</span>
                  </GlassButton>
                </div>
              </div>

              {/* Right: Overlay Presets & Layer Toggles */}
              <div className="flex items-center gap-2 flex-wrap">
                <GlassButtonGroup aria-label="Overlay presets" size="sm" material="clear" className="max-w-full overflow-x-auto">
                  <GlassButtonGroupItem
                    type="button"
                    aria-pressed={preset === "clean"}
                    onClick={() => setPreset("clean")}
                    className={
                      preset === "clean" ? "bg-[var(--accent)] text-white font-semibold" : ""
                    }
                  >
                    Clean
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    type="button"
                    aria-pressed={preset === "all"}
                    onClick={() => setPreset("all")}
                    className={
                      preset === "all" ? "bg-[var(--accent)] text-white font-semibold" : ""
                    }
                  >
                    All Data
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    type="button"
                    aria-pressed={preset === "alerts"}
                    onClick={() => setPreset("alerts")}
                    className={
                      preset === "alerts" ? "bg-[var(--signal)] text-white font-semibold" : ""
                    }
                  >
                    Alerts Only
                  </GlassButtonGroupItem>
                </GlassButtonGroup>

                <GlassButtonGroup aria-label="Overlay layers" size="sm" material="clear" className="max-w-full overflow-x-auto">
                  <GlassButtonGroupItem
                    type="button"
                    onClick={() => setShowPeople((v) => !v)}
                    aria-pressed={showPeople}
                    className={
                      showPeople ? "bg-[var(--accent-soft)] text-[var(--accent)]" : ""
                    }
                  >
                    <UserIcon className="w-3.5 h-3.5" />
                    <span>People</span>
                  </GlassButtonGroupItem>

                  <GlassButtonGroupItem
                    type="button"
                    onClick={() => setShowFaces((v) => !v)}
                    aria-pressed={showFaces}
                    className={
                      showFaces ? "bg-[var(--accent-soft)] text-[var(--accent)]" : ""
                    }
                  >
                    <FaceIcon className="w-3.5 h-3.5" />
                    <span>Faces</span>
                  </GlassButtonGroupItem>

                  <GlassButtonGroupItem
                    type="button"
                    onClick={() => setShowLabels((v) => !v)}
                    aria-pressed={showLabels}
                    className={
                      showLabels ? "bg-[var(--accent-soft)] text-[var(--accent)]" : ""
                    }
                  >
                    <TagIcon className="w-3.5 h-3.5" />
                    <span>Labels</span>
                  </GlassButtonGroupItem>

                  <GlassButtonGroupItem
                    type="button"
                    onClick={() => setShowConfidence((v) => !v)}
                    aria-pressed={showConfidence}
                    className={
                      showConfidence ? "bg-[var(--accent-soft)] text-[var(--accent)]" : ""
                    }
                  >
                    <PercentIcon className="w-3 h-3" />
                    <span>Conf</span>
                  </GlassButtonGroupItem>
                </GlassButtonGroup>

                <GlassButton
                  type="button"
                  size="sm"
                  material={drawerOpen ? "tinted" : "clear"}
                  onClick={handleToggleDrawer}
                  aria-expanded={drawerOpen}
                  className={drawerOpen ? "bg-[var(--accent)] text-white" : ""}
                  icon={<BellIcon className="w-3.5 h-3.5" />}
                  iconPosition="start"
                >
                  <span>Alerts</span>
                  {alertCount > 0 && (
                    <span className="ui-badge ui-badge-signal ml-0.5">{alertCount}</span>
                  )}
                </GlassButton>
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Edge-to-Edge Sidebar */}
        {!soloCamera && (
          <aside className="gg-sidebar-pane">
            <AlertRail limit={10} />
            <HealthBar />
          </aside>
        )}
      </div>

      {/* Slide-Over Alerts & Watchlist Drawer (portaled cleanly above Topbar) */}
      {drawerOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-50 bg-[var(--backdrop)] flex justify-end modal-backdrop-animate"
            onClick={handleCloseDrawer}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="alerts-drawer-title"
              className="drawer-slide-animate w-full max-w-md h-full flex flex-col p-5 overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between pb-3.5 border-b border-[var(--line)]">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-8 w-8 items-center justify-center rounded-[var(--r-control)] border border-[var(--signal-border)] bg-[var(--signal-soft)] text-[var(--signal)]">
                    <BellIcon className="w-4 h-4" />
                  </div>
                  <div>
                    <h2 id="alerts-drawer-title" className="text-sm font-bold text-[var(--ink-strong)]">
                      Alerts &amp; Watchlist
                    </h2>
                    <p className="text-xs text-[var(--ink-muted)]">
                      Recent perimeter activity
                    </p>
                  </div>
                </div>
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  onClick={() => setDrawerOpen(false)}
                  aria-label="Close"
                  className="w-8 !px-0"
                >
                  <CloseIcon className="w-4 h-4" />
                </GlassButton>
              </div>

              <div className="mt-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--ink-muted)]">
                    Watchlist Matches ({suspectSightings.length})
                  </span>
                  {onOpenWatchlist && (
                    <button
                      type="button"
                      onClick={() => {
                        setDrawerOpen(false);
                        onOpenWatchlist();
                      }}
                      className="text-xs text-[var(--accent)] hover:underline font-semibold cursor-pointer"
                    >
                      Manage Watchlist
                    </button>
                  )}
                </div>

                {suspectSightings.length === 0 ? (
                  <div className="ui-well p-4 text-center text-xs text-[var(--ink-subtle)]">
                    No watchlist matches recorded yet
                  </div>
                ) : (
                  suspectSightings.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between rounded-[var(--r-control)] border border-[var(--signal-border)] bg-[var(--signal-soft)] p-3"
                    >
                      <div className="flex items-center gap-3">
                        {s.thumbnail_b64 ? (
                          <img
                            src={`data:image/jpeg;base64,${s.thumbnail_b64}`}
                            alt={s.name}
                            className="h-9 w-9 rounded-[var(--r-badge)] object-cover border border-[var(--signal-border)]"
                          />
                        ) : (
                          <div className="h-9 w-9 rounded-[var(--r-badge)] bg-[var(--bg-elevated)] border border-[var(--signal-border)] flex items-center justify-center text-[var(--signal)]">
                            <UserIcon className="w-4 h-4" />
                          </div>
                        )}
                        <div>
                          <div className="text-xs font-bold text-[var(--ink-strong)]">
                            {s.name}
                          </div>
                          <div className="text-[11px] text-[var(--signal)] font-mono uppercase">
                            {s.threat_level} | {s.sight_count} Sightings
                          </div>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="mt-5 space-y-2.5 flex-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--ink-muted)]">
                    Perimeter Events ({eventList.length})
                  </span>
                </div>

                {eventList.length === 0 ? (
                  <div className="ui-well p-4 text-center text-xs text-[var(--ink-subtle)]">
                    No recent events
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-1">
                    {eventList.map((ev) => {
                      const isIntrusion = ev.event_type.toLowerCase().includes("intrusion");
                      return (
                        <div
                          key={ev.id}
                          className="flex items-center justify-between rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--bg-surface)] p-2.5 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`ui-badge uppercase ${
                                isIntrusion ? "ui-badge-signal" : ""
                              }`}
                            >
                              {ev.event_type.replace(/_/g, " ")}
                            </span>
                            <span className="text-xs text-[var(--ink-muted)] truncate">
                              {ev.zone_id ? `Zone: ${ev.zone_id}` : "Camera FOV"}
                            </span>
                          </div>

                          {ev.confidence !== undefined && (
                            <span className="font-mono text-xs text-[var(--ink-subtle)]">
                              {Math.round(ev.confidence * 100)}%
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="pt-3.5 mt-4 border-t border-[var(--line)]">
                <GlassButton
                  type="button"
                  size="md"
                  material="clear"
                  onClick={() => setDrawerOpen(false)}
                  className="w-full"
                >
                  Close Drawer
                </GlassButton>
              </div>
            </div>
          </div>,
          document.body
        )}

      <TacticalRadarModal
        isOpen={radarOpen}
        onClose={() => setRadarOpen(false)}
        initialCameraId={solo ?? selectedCameraId ?? cameras[0]?.id}
      />
      <MilitarySitrepModal isOpen={sitrepOpen} onClose={() => setSitrepOpen(false)} />
      <TargetDossierModal isOpen={dossierOpen} onClose={() => setDossierOpen(false)} />

      {modalOpen ? <span className="hidden" data-testid="modal-open" /> : null}
    </div>
  );
});

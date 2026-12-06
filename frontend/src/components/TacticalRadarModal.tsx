import { memo, useEffect, useMemo, useState } from "react";
import { useTacticalRadar } from "../lib/api";
import { CrosshairIcon } from "./Icons";
import { RadarCalibrationModal } from "./RadarCalibrationModal";
import { ModalShell } from "./ui/ModalShell";
import { GlassButton } from "@/components/liquid-glass";

export interface TacticalRadarModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialCameraId?: string | undefined;
}

export const TacticalRadarModal = memo(function TacticalRadarModal({
  isOpen,
  onClose,
  initialCameraId,
}: TacticalRadarModalProps) {
  const { data: radarData } = useTacticalRadar(isOpen);
  const [lockedTarget, setLockedTarget] = useState<{ camera_id: string; track_id: number } | null>(null);
  const [calibrationOpen, setCalibrationOpen] = useState(false);

  const blips = radarData?.blips ?? [];
  const cameras = radarData?.cameras ?? [];
  const rangeRings = radarData?.range_rings_m ?? [10, 25, 50, 100];
  const maxRange = radarData?.max_range_m ?? 100;

  useEffect(() => {
    if (!isOpen) {
      setLockedTarget(null);
      setCalibrationOpen(false);
    }
  }, [isOpen]);

  const selectedBlip = useMemo(
    () =>
      lockedTarget
        ? blips.find(
            (b) =>
              b.camera_id === lockedTarget.camera_id &&
              b.track_id === lockedTarget.track_id,
          ) ?? null
        : null,
    [blips, lockedTarget],
  );

  // Radar Center & Radius in SVG units
  const cx = 250;
  const cy = 250;
  const radarRadius = 220;

  // Map meters to SVG distance from center
  const metersToRadius = (m: number) => (m / maxRange) * radarRadius;

  // Convert (x_m, y_m) to SVG (cx + dx, cy - dy) (North is up: +Y is North, +X is East)
  const toSvgCoords = (x_m: number, y_m: number) => {
    const scale = radarRadius / maxRange;
    return {
      x: cx + x_m * scale,
      y: cy - y_m * scale,
    };
  };

  const threatCounts = useMemo(() => {
    let critical = 0;
    let high = 0;
    let normal = 0;
    for (const b of blips) {
      if (b.is_intrusion || b.threat_level === "CRITICAL") critical++;
      else if (b.threat_level === "HIGH" || b.threat_level === "MEDIUM") high++;
      else normal++;
    }
    return { critical, high, normal, total: blips.length };
  }, [blips]);

  if (!isOpen) return null;

  return (
    <>
      <ModalShell
        isOpen={isOpen}
        onClose={onClose}
        title="Tactical 2D Bird's-Eye-View (BEV) Radar"
        subtitle={`Real-time Planar Ground Coordinate Projection · Range ${maxRange}m`}
        icon={<CrosshairIcon className="w-5 h-5" />}
        iconTone="ok"
        badge={<span className="ui-badge ui-badge-ok">Homography Coord Mapping</span>}
        maxWidth="64rem"
        headerActions={
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="hidden md:flex items-center gap-1.5 text-[11px] font-mono">
              <span className="ui-badge ui-badge-signal">{threatCounts.critical} BREACH</span>
              <span className="ui-badge ui-badge-warn">{threatCounts.high} SUSPECT</span>
              <span className="ui-badge ui-badge-ok">{threatCounts.total} BLIPS</span>
            </div>
            <GlassButton
              type="button"
              size="sm"
              material="clear"
              icon={<CrosshairIcon className="w-3.5 h-3.5 text-[var(--accent)]" />}
              onClick={() => setCalibrationOpen(true)}
              title="Calibrate 4-point homography for radar"
            >
              Calibrate Camera
            </GlassButton>
          </div>
        }
      >
        {/* Content: Radar Screen (Left/Center) + Blip Dossier List (Right) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-center">
          {/* Circular Optical Radar Scope */}
          <div className="lg:col-span-7 flex justify-center items-center relative py-2">
            <div className="relative w-[320px] h-[320px] sm:w-[460px] sm:h-[460px] rounded-full border-2 border-[var(--line-strong)] bg-[var(--bg-well)] flex items-center justify-center overflow-hidden">
              {/* Radar Rotating Sweep Line */}
              <div className="absolute inset-0 rounded-full pointer-events-none motion-safe:animate-spin [animation-duration:4s] [animation-timing-function:linear]">
                <div className="w-1/2 h-1/2 ml-auto origin-bottom-left bg-gradient-to-br from-emerald-500/25 via-emerald-500/5 to-transparent clip-radar-wedge" />
                <div className="w-1/2 h-[2px] ml-auto origin-bottom-left bg-emerald-400/80" />
              </div>

              {/* Radar SVG Grid, Rings, Sectors, and Blips */}
              <svg className="absolute inset-0 w-full h-full" viewBox="0 0 500 500">
                {/* Crosshairs */}
                <line x1={cx} y1={20} x2={cx} y2={480} stroke="#1b4d3e" strokeWidth="1" strokeDasharray="3,3" />
                <line x1={20} y1={cy} x2={480} y2={cy} stroke="#1b4d3e" strokeWidth="1" strokeDasharray="3,3" />

                {/* Range Rings */}
                {rangeRings.map((r) => {
                  const rad = metersToRadius(r);
                  return (
                    <g key={r}>
                      <circle cx={cx} cy={cy} r={rad} fill="none" stroke="#16654a" strokeWidth="1" opacity="0.55" />
                      <text x={cx + 4} y={cy - rad + 12} fill="#4ad295" fontSize="9" fontFamily="monospace" opacity="0.85">
                        {r}m
                      </text>
                    </g>
                  );
                })}

                {/* Cardinal Markers */}
                <text x={cx} y={16} fill="#4ad295" fontSize="11" fontWeight="bold" fontFamily="monospace" textAnchor="middle">
                  N (000°)
                </text>
                <text x={492} y={cy + 4} fill="#4ad295" fontSize="11" fontWeight="bold" fontFamily="monospace" textAnchor="end">
                  E (090°)
                </text>
                <text x={cx} y={493} fill="#4ad295" fontSize="11" fontWeight="bold" fontFamily="monospace" textAnchor="middle">
                  S (180°)
                </text>
                <text x={8} y={cy + 4} fill="#4ad295" fontSize="11" fontWeight="bold" fontFamily="monospace" textAnchor="start">
                  W (270°)
                </text>

                {/* Camera FOV Sector Cones */}
                {cameras.map((cam) => {
                  const azRad = (cam.azimuth_deg - 90) * (Math.PI / 180);
                  const halfFovRad = (cam.fov_deg / 2) * (Math.PI / 180);
                  const startAngle = azRad - halfFovRad;
                  const endAngle = azRad + halfFovRad;
                  const coneR = metersToRadius(cam.range_m || 80);

                  const x1 = cx + coneR * Math.cos(startAngle);
                  const y1 = cy + coneR * Math.sin(startAngle);
                  const x2 = cx + coneR * Math.cos(endAngle);
                  const y2 = cy + coneR * Math.sin(endAngle);

                  return (
                    <g key={cam.camera_id} opacity="0.35">
                      <path
                        d={`M ${cx} ${cy} L ${x1} ${y1} A ${coneR} ${coneR} 0 0 1 ${x2} ${y2} Z`}
                        fill="rgba(74, 210, 149, 0.08)"
                        stroke="#4ad295"
                        strokeWidth="1"
                        strokeDasharray="2,2"
                      />
                      <text x={(x1 + x2) / 2} y={(y1 + y2) / 2} fill="#8ce3b9" fontSize="9" fontFamily="monospace" textAnchor="middle">
                        {cam.name}
                      </text>
                    </g>
                  );
                })}

                {/* Tactical Target Blips */}
                {blips.map((blip) => {
                  const { x, y } = toSvgCoords(blip.x_m, blip.y_m);
                  const isSelected =
                    selectedBlip?.camera_id === blip.camera_id &&
                    selectedBlip?.track_id === blip.track_id;
                  const isCrit = blip.is_intrusion || blip.threat_level === "CRITICAL";
                  const isHigh = blip.threat_level === "HIGH" || blip.threat_level === "MEDIUM";

                  const blipColor = isCrit ? "#ef4444" : isHigh ? "#f59e0b" : "#4ad295";

                  return (
                    <g
                      key={`${blip.camera_id}-${blip.track_id}`}
                      className="cursor-pointer"
                      onClick={() =>
                        setLockedTarget({ camera_id: blip.camera_id, track_id: blip.track_id })
                      }
                    >
                      <circle
                        cx={x}
                        cy={y}
                        r={isSelected ? 11 : 7}
                        fill="none"
                        stroke={blipColor}
                        strokeWidth={isSelected ? 1.5 : 1}
                        opacity={isCrit || isSelected ? 0.85 : 0.45}
                      />
                      <circle
                        cx={x}
                        cy={y}
                        r={isSelected ? 5 : 4}
                        fill={blipColor}
                        stroke="#ffffff"
                        strokeWidth={isSelected ? 2 : 1}
                      />
                      <text
                        x={x + 8}
                        y={y - 4}
                        fill={blipColor}
                        fontSize="9"
                        fontWeight="bold"
                        fontFamily="monospace"
                      >
                        #{blip.track_id} {blip.identity || blip.class_name.toUpperCase()}
                      </text>
                    </g>
                  );
                })}
              </svg>

              {/* Center Tower Sensor Dot */}
              <div className="absolute w-3 h-3 rounded-full bg-[#4ad295] border-2 border-[#060809] z-10" />
            </div>
          </div>

          {/* Right Panel: Active Blip Target Telemetry List */}
          <div className="lg:col-span-5 flex flex-col gap-3 h-full max-h-[460px] overflow-hidden">
            <div className="flex items-center justify-between text-xs font-mono text-[var(--ink-muted)] border-b border-[var(--line)] pb-2">
              <span>TARGET DIRECTORY ({blips.length})</span>
              <span>RANGE / AZIMUTH</span>
            </div>

            <div className="flex-1 overflow-y-auto pr-1 space-y-2">
              {blips.length === 0 ? (
                <div className="ui-panel p-8 text-center text-[var(--ink-muted)] font-mono text-xs">
                  No active contacts inside calibrated radar perimeter sector.
                </div>
              ) : (
                blips.map((blip) => {
                  const isCrit = blip.is_intrusion || blip.threat_level === "CRITICAL";
                  const isSelected =
                    selectedBlip?.camera_id === blip.camera_id &&
                    selectedBlip?.track_id === blip.track_id;

                  return (
                    <button
                      type="button"
                      key={`${blip.camera_id}-${blip.track_id}`}
                      onClick={() =>
                        setLockedTarget({ camera_id: blip.camera_id, track_id: blip.track_id })
                      }
                      className={`w-full text-left p-3 rounded-[var(--r-panel)] border transition-colors cursor-pointer font-mono text-xs ${
                        isSelected
                          ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--ink-strong)]"
                          : isCrit
                          ? "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--ink-strong)]"
                          : "bg-[var(--bg-surface)] border-[var(--line)] text-[var(--ink)] hover:border-[var(--line-strong)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`w-2 h-2 shrink-0 rounded-full ${
                              isCrit ? "bg-[var(--signal)]" : "bg-[var(--ok)]"
                            }`}
                          />
                          <span className="font-bold truncate">
                            #{blip.track_id} {blip.identity || blip.class_name.toUpperCase()}
                          </span>
                        </div>
                        <span className={`ui-badge ${isCrit ? "ui-badge-signal" : ""}`}>
                          {blip.threat_level}
                        </span>
                      </div>

                      <div className="grid grid-cols-2 gap-2 mt-2 text-[11px] text-[var(--ink-muted)]">
                        <div>
                          Range: <span className="text-[var(--ink-strong)] font-semibold">{blip.distance_m}m</span>
                        </div>
                        <div>
                          Bearing: <span className="text-[var(--ink-strong)] font-semibold">{blip.bearing_deg}°</span>
                        </div>
                        <div>
                          Cartesian: <span className="text-[var(--ink-strong)]">X:{blip.x_m}m Y:{blip.y_m}m</span>
                        </div>
                        <div className="truncate">
                          Sensor: <span className="text-[var(--ink-strong)]">{blip.camera_name}</span>
                        </div>
                      </div>

                      {blip.is_intrusion && (
                        <div className="mt-2 ui-badge ui-badge-signal">
                          GEOFENCE / TRIPWIRE BREACH DETECTED
                        </div>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {selectedBlip && (
              <div className="ui-panel-elevated p-3 border-[var(--ok-border)] flex items-center justify-between gap-2 text-xs">
                <div>
                  <div className="font-mono text-[var(--ok)] font-bold">
                    LOCKED: #{selectedBlip.track_id} ({selectedBlip.class_name.toUpperCase()})
                  </div>
                  <div className="text-[11px] text-[var(--ink-muted)] font-mono">
                    Bearing {selectedBlip.bearing_deg}° @ {selectedBlip.distance_m}m
                  </div>
                </div>
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  onClick={() => setLockedTarget(null)}
                >
                  Clear Lock
                </GlassButton>
              </div>
            )}
          </div>
        </div>
      </ModalShell>

      <RadarCalibrationModal
        isOpen={calibrationOpen}
        onClose={() => setCalibrationOpen(false)}
        initialCameraId={initialCameraId}
      />
    </>
  );
});

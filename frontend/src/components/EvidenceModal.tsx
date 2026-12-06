import { memo, useEffect, useState } from "react";
import { type EventItem, base } from "../lib/api";
import { DownloadIcon, CrosshairIcon, VideoIcon, UserIcon } from "./Icons";
import type { TargetInspectData } from "./CameraTile";
import { ModalShell } from "./ui/ModalShell";
import { MetricCell } from "./ui/MetricStrip";
import { GlassButton, GlassButtonGroup, GlassButtonGroupItem } from "@/components/liquid-glass";

export interface EvidenceModalProps {
  isOpen: boolean;
  onClose: () => void;
  event: EventItem | null;
  cameraName?: string | undefined;
  onInspectTarget?: ((data: TargetInspectData) => void) | undefined;
}

export const EvidenceModal = memo(function EvidenceModal({
  isOpen,
  onClose,
  event,
  cameraName,
  onInspectTarget,
}: EvidenceModalProps) {
  const snapshotSrc = event?.snapshot_url ? base(event.snapshot_url) : null;
  const cropSrc = event?.crop_url ? base(event.crop_url) : null;
  const [activeView, setActiveView] = useState<"crop" | "snapshot">(cropSrc ? "crop" : "snapshot");
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
    setActiveView(cropSrc ? "crop" : "snapshot");
  }, [isOpen, event?.id, cropSrc]);

  if (!isOpen || !event) return null;

  const isCritical =
    event.event_type.includes("watchlist") ||
    event.explanation?.threat_level === "CRITICAL" ||
    event.explanation?.tier === "RED";
  const isIntrusion = event.event_type.includes("intrusion") || event.event_type.includes("crossing");

  const effectiveView = activeView === "crop" && cropSrc ? "crop" : "snapshot";
  const currentImage = effectiveView === "crop" ? cropSrc : snapshotSrc;

  const dtgTime = event.created_at
    ? new Date(event.created_at * 1000).toLocaleString()
    : "Recent Incident";

  const handleEnrollTarget = () => {
    if (!onInspectTarget) return;
    const plate = event.explanation?.plate;
    const suspectName = event.explanation?.suspect_name;
    if (plate) {
      onInspectTarget({
        label: `Vehicle [${plate}]`,
        confidence: event.confidence,
        thumbnail: cropSrc || snapshotSrc,
        targetType: "plate",
        plateNumber: plate,
        vehicleClass: "car",
      });
    } else {
      onInspectTarget({
        label: suspectName || `Suspect Track #${event.track_id || ""}`,
        confidence: event.confidence,
        thumbnail: cropSrc || snapshotSrc,
        targetType: "face",
      });
    }
    onClose();
  };

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Incident Evidence Dossier"
      subtitle={`Event ID: ${event.id} · ${dtgTime}`}
      icon={<CrosshairIcon className="w-5 h-5" />}
      iconTone={isCritical || isIntrusion ? "signal" : "accent"}
      badge={
        <span
          className={`ui-badge ${
            isCritical || isIntrusion ? "ui-badge-signal" : "ui-badge-accent"
          }`}
        >
          {event.event_type.replace(/_/g, " ")}
        </span>
      }
      maxWidth="54rem"
      footer={
        <>
          {onInspectTarget ? (
            <GlassButton
              type="button"
              size="md"
              material="clear"
              icon={<UserIcon className="w-3.5 h-3.5 text-[var(--accent)]" />}
              onClick={handleEnrollTarget}
            >
              Enroll Target in Watchlist
            </GlassButton>
          ) : (
            <div />
          )}

          <GlassButton
            type="button"
            size="md"
            material="tinted"
            className="bg-[var(--accent)] text-white"
            onClick={onClose}
          >
            Close Dossier
          </GlassButton>
        </>
      }
    >
      <div className="space-y-4">
        {/* View Switcher & Download Row */}
        {(cropSrc || snapshotSrc) && (
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <GlassButtonGroup size="sm" material="clear" aria-label="Evidence image view">
              {cropSrc && (
                <GlassButtonGroupItem
                  type="button"
                  onClick={() => {
                    setImgError(false);
                    setActiveView("crop");
                  }}
                  aria-pressed={effectiveView === "crop"}
                  className={effectiveView === "crop" ? "font-semibold text-[var(--accent)]" : "text-[var(--ink-muted)]"}
                >
                  Target Focal Crop
                </GlassButtonGroupItem>
              )}
              {snapshotSrc && (
                <GlassButtonGroupItem
                  type="button"
                  onClick={() => {
                    setImgError(false);
                    setActiveView("snapshot");
                  }}
                  aria-pressed={effectiveView === "snapshot"}
                  className={effectiveView === "snapshot" ? "font-semibold text-[var(--accent)]" : "text-[var(--ink-muted)]"}
                >
                  Full Frame Snapshot
                </GlassButtonGroupItem>
              )}
            </GlassButtonGroup>

            {currentImage && (
              <GlassButton
                asChild
                size="sm"
                material="clear"
                icon={<DownloadIcon className="w-3.5 h-3.5 text-[var(--ink-muted)]" />}
              >
                <a
                  href={currentImage}
                  download={`evidence_${event.id}_${effectiveView}.jpg`}
                  title="Download high-resolution forensic image"
                >
                  Save JPEG
                </a>
              </GlassButton>
            )}
          </div>
        )}

        {/* Optical Evidence Viewport */}
        <div className="ui-optical-well relative min-h-[260px] max-h-[440px] overflow-hidden flex items-center justify-center p-2">
          {currentImage && !imgError ? (
            <div className="relative w-full h-full flex items-center justify-center">
              <img
                src={currentImage}
                alt="Tactical incident evidence"
                onError={() => setImgError(true)}
                className="max-h-[420px] max-w-full rounded-[var(--r-control)] object-contain"
              />
              <div className="absolute bottom-3 left-3 bg-black/80 px-2.5 py-1 rounded-[var(--r-badge)] text-[11px] font-mono text-[#f1f4f3] border border-white/15 pointer-events-none">
                {cameraName || `Camera ${event.camera_id.slice(0, 8)}`} · {effectiveView.toUpperCase()}
              </div>
            </div>
          ) : (
            <div className="text-center p-8 space-y-2">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[var(--r-control)] bg-[#14191c] border border-[#283237] text-[#a1aeaa]">
                <CrosshairIcon className="w-5 h-5" />
              </div>
              <p className="text-sm font-mono text-[#dae1de]">
                {imgError ? "Evidence image expired or unreachable" : "Generating forensic snapshot..."}
              </p>
              <p className="text-xs text-[#879590] font-mono">
                Event logged at epoch {Math.round(event.created_at || Date.now() / 1000)}
              </p>
            </div>
          )}
        </div>

        {/* Forensic Metadata Grid */}
        <div className="ui-ruled-grid grid-cols-2 sm:grid-cols-4">
          <MetricCell
            label="Camera Source"
            value={
              <span className="inline-flex items-center gap-1.5 text-xs font-mono">
                <VideoIcon className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0" />
                <span className="truncate">{cameraName || event.camera_id.slice(0, 12)}</span>
              </span>
            }
          />

          <MetricCell
            label="Track / Target"
            value={
              <span className="text-xs font-mono">
                {event.track_id !== undefined ? `Track #${event.track_id}` : "Perimeter Sector"}
              </span>
            }
          />

          <MetricCell
            label="Model Confidence"
            tone={event.confidence ? "ok" : "default"}
            value={
              <span className="text-xs font-mono">
                {event.confidence ? `${Math.round(event.confidence * 100)}%` : "Confirmed Rule"}
              </span>
            }
          />

          <MetricCell
            label="Detection Engine"
            tone="accent"
            value={
              <span className="text-xs font-mono truncate">
                {event.model_id || "YOLO26 + YuNet"}
              </span>
            }
          />
        </div>

        {/* Description / Explanation Banner */}
        {event.explanation && (
          <div className="ui-panel p-3.5 text-xs font-mono text-[var(--ink)]">
            {event.explanation.suspect_name ? (
              <span className="text-[var(--signal)] font-bold block mb-1">
                TARGET IDENTIFIED: [{event.explanation.suspect_name}] (Threat Tier:{" "}
                {event.explanation.threat_level || event.explanation.tier || "CRITICAL"})
              </span>
            ) : null}
            <span>{event.explanation.observed || event.explanation.rule || "Perimeter event observed"}</span>
            {event.zone_id && <span className="text-[var(--ink-muted)]"> · Zone: {event.zone_id}</span>}
          </div>
        )}
      </div>
    </ModalShell>
  );
});

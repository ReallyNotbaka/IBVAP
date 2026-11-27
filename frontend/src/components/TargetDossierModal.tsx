import { memo, useEffect, useState } from "react";
import { useTargetDossiers } from "../lib/api";
import { UserIcon } from "./Icons";
import { ModalShell } from "./ui/ModalShell";

export interface TargetDossierModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const TargetDossierModal = memo(function TargetDossierModal({
  isOpen,
  onClose,
}: TargetDossierModalProps) {
  const { data: dossiers = [], isLoading } = useTargetDossiers(isOpen);
  const [selectedDossierId, setSelectedDossierId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setSelectedDossierId(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const activeDossier =
    (selectedDossierId ? dossiers.find((d) => d.dossier_id === selectedDossierId) : null) ??
    dossiers[0] ??
    null;

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Cross-Camera Target Handover & Dossiers"
      subtitle="Correlated subject journeys and handover trajectories across multi-camera perimeters"
      badge={<span className="ui-badge ui-badge-accent">Spatio-Temporal Re-ID</span>}
      maxWidth="60rem"
    >
      <div className="grid grid-cols-1 md:grid-cols-12 gap-5 min-h-[360px]">
        {/* Left Column: Dossier Index */}
        <div className="md:col-span-4 md:border-r md:border-[var(--line)] md:pr-4 flex flex-col gap-2">
          <span className="text-xs font-mono font-semibold text-[var(--ink-muted)]">
            Tracked Dossiers ({dossiers.length})
          </span>

          {isLoading ? (
            <div className="text-xs text-[var(--ink-muted)] font-mono p-4">Scanning cameras...</div>
          ) : dossiers.length === 0 ? (
            <div className="ui-panel text-xs text-[var(--ink-muted)] font-mono p-5 text-center">
              No active cross-camera subject handovers detected.
            </div>
          ) : (
            dossiers.map((d) => {
              const isSelected = activeDossier?.dossier_id === d.dossier_id;
              const isCrit = d.threat_level === "CRITICAL";
              const isHigh = d.threat_level === "HIGH";

              return (
                <button
                  type="button"
                  key={d.dossier_id}
                  onClick={() => setSelectedDossierId(d.dossier_id)}
                  className={`text-left p-3 rounded-[var(--r-panel)] border transition-colors cursor-pointer font-mono text-xs ${
                    isSelected
                      ? "bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--ink-strong)]"
                      : "bg-[var(--bg-surface)] border-[var(--line)] text-[var(--ink)] hover:border-[var(--line-strong)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-[var(--ink-strong)] truncate">{d.label}</span>
                    <span
                      className={`ui-badge ${
                        isCrit
                          ? "ui-badge-signal"
                          : isHigh
                          ? "ui-badge-warn"
                          : ""
                      }`}
                    >
                      {d.threat_level}
                    </span>
                  </div>

                  <div className="text-[11px] text-[var(--ink-muted)] mt-1 flex items-center justify-between">
                    <span>ID: {d.dossier_id}</span>
                    <span>
                      {d.cameras_visited.length}{" "}
                      {d.cameras_visited.length === 1 ? "Camera" : "Cameras"}
                    </span>
                  </div>

                  {d.plate && (
                    <div className="mt-1.5 ui-badge ui-badge-warn w-fit">
                      PLATE: {d.plate}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Right Column: Selected Subject Dossier & Cross-Camera Timeline */}
        <div className="md:col-span-8 flex flex-col gap-4">
          {activeDossier ? (
            <>
              <div className="ui-panel-elevated p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-11 h-11 shrink-0 rounded-[var(--r-control)] bg-[var(--bg-recessed)] border border-[var(--line)] flex items-center justify-center text-[var(--ink-muted)]">
                    <UserIcon className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono font-bold text-sm text-[var(--ink-strong)]">
                        {activeDossier.label}
                      </span>
                      <span className="ui-badge">{activeDossier.dossier_id}</span>
                    </div>
                    <div className="text-xs text-[var(--ink-muted)] font-mono mt-0.5 truncate">
                      Class: {activeDossier.subject_type.toUpperCase()} · Cameras:{" "}
                      {activeDossier.cameras_visited.join(" → ")}
                    </div>
                  </div>
                </div>

                <span
                  className={`ui-badge ${
                    activeDossier.threat_level === "CRITICAL"
                      ? "ui-badge-signal"
                      : activeDossier.threat_level === "HIGH"
                      ? "ui-badge-warn"
                      : ""
                  }`}
                >
                  THREAT: {activeDossier.threat_level}
                </span>
              </div>

              <div>
                <h3 className="text-xs font-mono font-bold text-[var(--ink-muted)] uppercase tracking-wider mb-3">
                  Chronological Sighting & Handover Timeline
                </h3>

                <div className="relative pl-6 space-y-3.5 before:absolute before:left-2 before:top-2 before:bottom-2 before:w-0.5 before:bg-[var(--line-strong)]">
                  {activeDossier.sightings.map((s, idx) => {
                    const dt = new Date(s.timestamp * 1000);
                    const timeStr = dt.toLocaleTimeString();

                    return (
                      <div key={idx} className="relative font-mono text-xs">
                        <div
                          className={`absolute -left-[21px] top-1.5 w-3 h-3 rounded-full border-2 border-[var(--bg-elevated)] ${
                            s.is_intrusion ? "bg-[var(--signal)]" : "bg-[var(--accent)]"
                          }`}
                        />

                        <div className="ui-panel p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-[var(--ink-strong)]">
                              Sighted at [{s.camera_name}]
                            </span>
                            <span className="text-[11px] text-[var(--ink-muted)]">{timeStr}</span>
                          </div>

                          <div className="text-[11px] text-[var(--ink-muted)] mt-1 flex items-center gap-3 flex-wrap">
                            <span>Track #{s.track_id ?? "--"}</span>
                            <span>Confidence: {Math.round(s.confidence * 100)}%</span>
                            {s.plate && (
                              <span className="ui-badge ui-badge-warn">
                                PLATE: {s.plate}
                              </span>
                            )}
                          </div>

                          {s.is_intrusion && (
                            <div className="mt-2 ui-badge ui-badge-signal">
                              PERIMETER BREACH RECORDED AT THIS SENSOR
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            <div className="ui-panel flex items-center justify-center h-64 text-[var(--ink-muted)] font-mono text-xs p-6 text-center">
              Select a dossier from the index to inspect cross-camera trajectory.
            </div>
          )}
        </div>
      </div>
    </ModalShell>
  );
});

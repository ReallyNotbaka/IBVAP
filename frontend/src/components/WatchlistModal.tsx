import React, { useId, useState, useEffect, useRef } from "react";
import {
  useWatchlist,
  enrollSuspect,
  enrollPlateTarget,
  deleteSuspect,
  type ThreatLevel,
  type WatchlistEntry,
} from "../lib/api";
import { useQueryClient } from "@tanstack/react-query";
import {
  CrosshairIcon,
  CloseIcon,
  UserIcon,
  CameraIcon,
  EyeIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  LicensePlateIcon,
} from "./Icons";
import { ModalShell } from "./ui/ModalShell";
import { handleTabListKeyDown } from "../lib/a11y";

const WATCHLIST_TABS = ["list", "enroll"] as const;

interface WatchlistModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTarget?: {
    trackId?: string | undefined;
    label?: string | undefined;
    confidence?: number | undefined;
    thumbnail?: string | null | undefined;
    targetType?: "face" | "plate" | undefined;
    plateNumber?: string | undefined;
    vehicleClass?: string | undefined;
  } | null;
}

// Revoke only blob: object URLs we created (never data-URLs or remote URLs).
function revokeObjectUrls(urls: string[]) {
  for (const u of urls) {
    if (u.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        // ignore double-revoke / invalid URL errors
      }
    }
  }
}

export function WatchlistModal({ isOpen, onClose, initialTarget }: WatchlistModalProps) {
  const qc = useQueryClient();
  const tabListId = useId();
  const tabEnrollId = useId();
  const panelListId = useId();
  const panelEnrollId = useId();
  const faceNameId = useId();
  const faceThreatId = useId();
  const faceNotesId = useId();
  const facePhotosId = useId();
  const plateNumberId = useId();
  const plateThreatId = useId();
  const plateAliasId = useId();
  const plateDescId = useId();
  const plateNotesId = useId();

  const { data: suspects = [], isLoading } = useWatchlist();
  const [activeTab, setActiveTab] = useState<"list" | "enroll">("list");
  const [listFilter, setListFilter] = useState<"all" | "face" | "plate">("all");

  // Form State
  const [targetType, setTargetType] = useState<"face" | "plate">("face");
  const [name, setName] = useState("");
  const [plateNumber, setPlateNumber] = useState("");
  const [vehicleDescription, setVehicleDescription] = useState("");
  const [threatLevel, setThreatLevel] = useState<ThreatLevel>("HIGH");
  const [notes, setNotes] = useState("");
  const [photos, setPhotos] = useState<File[]>([]);
  const [photoPreviews, setPhotoPreviews] = useState<string[]>([]);
  const previewsRef = useRef<string[]>([]);
  useEffect(() => {
    previewsRef.current = photoPreviews;
  }, [photoPreviews]);

  // Revoke any lingering object URLs on unmount (leak guard).
  useEffect(() => {
    return () => {
      revokeObjectUrls(previewsRef.current);
    };
  }, []);

  // The modal stays mounted while closed (returns null): revoke previews and
  // reset transient state on close so hidden blob URLs and prior form fields reset cleanly.
  const wasOpenRef = useRef(isOpen);
  useEffect(() => {
    if (wasOpenRef.current && !isOpen) {
      revokeObjectUrls(previewsRef.current);
      setActiveTab("list");
      setListFilter("all");
      setTargetType("face");
      setName("");
      setPlateNumber("");
      setVehicleDescription("");
      setThreatLevel("HIGH");
      setNotes("");
      setPhotos([]);
      setPhotoPreviews([]);
      setPlateThumbnail(null);
      setErrorMessage("");
      setSuccessMessage("");
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);
  const [plateThumbnail, setPlateThumbnail] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [successMessage, setSuccessMessage] = useState("");

  // Handle auto-population from 1-click Quick Inspector
  useEffect(() => {
    if (isOpen && initialTarget) {
      setActiveTab("enroll");
      const isPlateTarget =
        initialTarget.targetType === "plate" ||
        Boolean(initialTarget.plateNumber) ||
        Boolean(initialTarget.label?.toLowerCase().includes("plate"));

      if (isPlateTarget) {
        setTargetType("plate");
        const cleanPlate = (
          initialTarget.plateNumber ||
          (initialTarget.label ? initialTarget.label.replace(/^NUMBER PLATE:\s*/i, "").trim() : "")
        ).toUpperCase();
        setPlateNumber(cleanPlate);
        setName(
          initialTarget.vehicleClass
            ? `${initialTarget.vehicleClass.toUpperCase()} [${cleanPlate}]`
            : `Vehicle [${cleanPlate}]`
        );
        setVehicleDescription(
          initialTarget.vehicleClass ? initialTarget.vehicleClass.toUpperCase() : ""
        );
        setNotes(
          `Flagged from ANPR camera stream (Track #${initialTarget.trackId || "N/A"})${
            initialTarget.confidence
              ? ` - ${Math.round(initialTarget.confidence * 100)}% OCR confidence`
              : ""
          }`
        );
        if (initialTarget.thumbnail) {
          setPlateThumbnail(initialTarget.thumbnail);
        }
      } else {
        setTargetType("face");
        const cleanLabel = initialTarget.label
          ? initialTarget.label.replace(/^(MATCH|SUSPECT|WATCHLIST|TARGET|CRITICAL):\s*/i, "").trim()
          : "";
        const isGeneric = !cleanLabel || cleanLabel.toLowerCase() === "face" || cleanLabel.toLowerCase() === "person";
        const defaultName = !isGeneric
          ? cleanLabel
          : initialTarget.trackId
          ? `Person #${initialTarget.trackId}`
          : "Subject";
        setName(defaultName);
        setNotes(
          `Flagged from source feed (Track #${initialTarget.trackId || "N/A"})${
            initialTarget.confidence
              ? ` - ${Math.round(initialTarget.confidence * 100)}% detection confidence`
              : ""
          }`
        );
        if (initialTarget.thumbnail) {
          setPhotoPreviews([initialTarget.thumbnail]);
          try {
            const parts = initialTarget.thumbnail.split(",");
            const headerPart = parts[0];
            const b64Part = parts[1];
            if (parts.length === 2 && headerPart && b64Part) {
              const mime = headerPart.match(/:(.*?);/)?.[1] || "image/jpeg";
              const byteChars = atob(b64Part);
              const byteNumbers = new Uint8Array(byteChars.length);
              for (let i = 0; i < byteChars.length; i++) {
                byteNumbers[i] = byteChars.charCodeAt(i);
              }
              const blob = new Blob([byteNumbers], { type: mime });
              const file = new File(
                [blob],
                `target_${initialTarget.trackId || "snapshot"}.jpg`,
                { type: mime }
              );
              setPhotos([file]);
            } else {
              throw new Error("Not data URL");
            }
          } catch {
            fetch(initialTarget.thumbnail)
              .then((res) => res.blob())
              .then((blob) => {
                const file = new File(
                  [blob],
                  `target_${initialTarget.trackId || "snapshot"}.jpg`,
                  { type: "image/jpeg" }
                );
                setPhotos([file]);
              })
              .catch((err) => console.warn("Thumbnail blob creation failed", err));
          }
        }
      }
    }
  }, [isOpen, initialTarget]);

  if (!isOpen) return null;

  const handlePhotoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    const files = Array.from(e.target.files);
    const combined = [...photos, ...files].slice(0, 5);
    setPhotos(combined);

    // Revoke previous previews before replacing (object-URL leak fix).
    revokeObjectUrls(photoPreviews);
    // Generate object URLs for preview
    const urls = combined.map((f) => URL.createObjectURL(f));
    setPhotoPreviews(urls);
    setErrorMessage("");
  };

  const handleRemovePhoto = (index: number) => {
    // Revoke the removed preview; keep existing URLs for retained photos
    // (do NOT regenerate object URLs for files we already have).
    revokeObjectUrls(photoPreviews.slice(index, index + 1));
    const updated = photos.filter((_, i) => i !== index);
    setPhotos(updated);
    setPhotoPreviews(photoPreviews.filter((_, i) => i !== index));
  };

  const handleEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage("");
    setSuccessMessage("");

    if (targetType === "face") {
      if (!name.trim()) {
        setErrorMessage("Subject name is required.");
        return;
      }
      if (photos.length === 0) {
        setErrorMessage("Please select at least 1 facial reference photo.");
        return;
      }

      setSubmitting(true);
      try {
        const formData = new FormData();
        formData.append("name", name.trim());
        formData.append("threat_level", threatLevel);
        formData.append("notes", notes.trim());
        for (const p of photos) {
          formData.append("photos", p);
        }

        await enrollSuspect(formData);
        await qc.invalidateQueries({ queryKey: ["watchlist"] });
        setSuccessMessage(`Successfully enrolled profile "${name}".`);
        setName("");
        setNotes("");
        setPhotos([]);
        revokeObjectUrls(photoPreviews);
        setPhotoPreviews([]);
        setTimeout(() => {
          setActiveTab("list");
          setSuccessMessage("");
        }, 1200);
      } catch (err: unknown) {
        setErrorMessage(err instanceof Error ? err.message : "Enrollment failed.");
      } finally {
        setSubmitting(false);
      }
    } else {
      // Plate enrollment
      const cleanPlate = plateNumber.trim().toUpperCase();
      if (!cleanPlate) {
        setErrorMessage("License plate number is required.");
        return;
      }

      setSubmitting(true);
      try {
        const profileName = name.trim() || `Vehicle [${cleanPlate}]`;
        let b64: string | undefined = undefined;
        if (plateThumbnail) {
          const match = plateThumbnail.match(/^data:image\/[^;]+;base64,(.+)$/);
          b64 = match ? match[1] : undefined;
        }

        const vehDesc = vehicleDescription.trim();
        const trimmedNotes = notes.trim();
        await enrollPlateTarget({
          name: profileName,
          plate_number: cleanPlate,
          threat_level: threatLevel,
          ...(vehDesc ? { vehicle_description: vehDesc } : {}),
          ...(trimmedNotes ? { notes: trimmedNotes } : {}),
          ...(b64 ? { thumbnail_b64: b64 } : {}),
        });

        await qc.invalidateQueries({ queryKey: ["watchlist"] });
        setSuccessMessage(`Successfully enrolled vehicle hotlist target "${cleanPlate}".`);
        setName("");
        setPlateNumber("");
        setVehicleDescription("");
        setNotes("");
        setPlateThumbnail(null);
        // Clear any face-flow photo leftovers so their object URLs are freed
        // when switching between enroll tabs.
        revokeObjectUrls(photoPreviews);
        setPhotos([]);
        setPhotoPreviews([]);
        setTimeout(() => {
          setActiveTab("list");
          setSuccessMessage("");
        }, 1200);
      } catch (err: unknown) {
        setErrorMessage(err instanceof Error ? err.message : "Plate enrollment failed.");
      } finally {
        setSubmitting(false);
      }
    }
  };

  const handleDelete = async (id: string, suspectName: string) => {
    if (!confirm(`Are you sure you want to remove "${suspectName}" from the watchlist?`)) {
      return;
    }
    setErrorMessage("");
    try {
      await deleteSuspect(id);
      await qc.invalidateQueries({ queryKey: ["watchlist"] });
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to remove subject from watchlist",
      );
    }
  };

  const getThreatBadge = (level: ThreatLevel) => {
    switch (level) {
      case "CRITICAL":
        return "ui-badge ui-badge-signal";
      case "HIGH":
        return "ui-badge ui-badge-warn";
      case "MEDIUM":
        return "ui-badge ui-badge-accent";
      default:
        return "ui-badge";
    }
  };

  const filteredSuspects = suspects.filter((s: WatchlistEntry) => {
    const isPlate = s.target_type === "plate" || Boolean(s.plate_number);
    if (listFilter === "plate") return isPlate;
    if (listFilter === "face") return !isPlate;
    return true;
  });

  const faceCount = suspects.filter((s) => s.target_type !== "plate" && !s.plate_number).length;
  const plateCount = suspects.filter((s) => s.target_type === "plate" || Boolean(s.plate_number)).length;

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Biometric Watchlist & Hotlist Registry"
      subtitle="Register persons of interest and vehicle license plate hotlists across all camera streams"
      icon={<CrosshairIcon className="w-5 h-5" />}
      iconTone="signal"
      maxWidth="44rem"
      tabs={
        <div
          role="tablist"
          aria-label="Watchlist views"
          onKeyDown={(e) =>
            handleTabListKeyDown(e, WATCHLIST_TABS, activeTab, (next) => {
              setErrorMessage("");
              setActiveTab(next);
            })
          }
          className="ui-tabs border-b-0"
        >
          <button
            type="button"
            role="tab"
            id={tabListId}
            aria-selected={activeTab === "list"}
            aria-controls={panelListId}
            tabIndex={activeTab === "list" ? 0 : -1}
            onClick={() => {
              setErrorMessage("");
              setActiveTab("list");
            }}
            className={`ui-tab ${activeTab === "list" ? "active" : ""}`}
          >
            Targets Enrolled ({suspects.length})
          </button>
          <button
            type="button"
            role="tab"
            id={tabEnrollId}
            aria-selected={activeTab === "enroll"}
            aria-controls={panelEnrollId}
            tabIndex={activeTab === "enroll" ? 0 : -1}
            onClick={() => {
              setErrorMessage("");
              setActiveTab("enroll");
            }}
            className={`ui-tab ${activeTab === "enroll" ? "active" : ""}`}
          >
            + Enroll New Target
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        {activeTab === "list" ? (
          <div role="tabpanel" id={panelListId} aria-labelledby={tabListId} className="space-y-3">
            {errorMessage && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-[var(--r-control)] border border-[var(--signal-border)] bg-[var(--signal-soft)] px-3.5 py-2.5 text-xs text-[var(--signal)] font-medium"
              >
                <span>{errorMessage}</span>
                <button
                  type="button"
                  onClick={() => setErrorMessage("")}
                  className="underline cursor-pointer shrink-0"
                >
                  Dismiss
                </button>
              </div>
            )}
            {/* Category Filter Pills */}
            <div className="ui-segment">
              <button
                type="button"
                onClick={() => setListFilter("all")}
                className={`ui-segment-btn ${listFilter === "all" ? "active" : ""}`}
              >
                All ({suspects.length})
              </button>
              <button
                type="button"
                onClick={() => setListFilter("face")}
                className={`ui-segment-btn ${listFilter === "face" ? "active" : ""}`}
              >
                <UserIcon className="w-3.5 h-3.5" />
                <span>Faces ({faceCount})</span>
              </button>
              <button
                type="button"
                onClick={() => setListFilter("plate")}
                className={`ui-segment-btn ${listFilter === "plate" ? "active" : ""}`}
              >
                <LicensePlateIcon className="w-3.5 h-3.5" />
                <span>Plates ({plateCount})</span>
              </button>
            </div>

            {isLoading ? (
              <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                Loading watchlist entries...
              </div>
            ) : filteredSuspects.length === 0 ? (
              <div className="ui-panel py-10 px-6 text-center space-y-3">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--bg-recessed)] text-[var(--ink-muted)]">
                  {listFilter === "plate" ? (
                    <LicensePlateIcon className="w-5 h-5 text-[var(--warn)]" />
                  ) : (
                    <UserIcon className="w-5 h-5" />
                  )}
                </div>
                <div className="text-sm font-semibold text-[var(--ink-strong)]">
                  {listFilter === "plate"
                    ? "No vehicle plates enrolled on hotlist"
                    : listFilter === "face"
                    ? "No facial profiles currently enrolled"
                    : "No targets currently enrolled"}
                </div>
                <p className="text-xs text-[var(--ink-muted)] max-w-xs mx-auto">
                  {listFilter === "plate"
                    ? "Add a vehicle license plate number to trigger automatic ANPR hotlist alarms."
                    : "Add reference photos of a person to begin tracking them across camera feeds."}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    if (listFilter === "plate") setTargetType("plate");
                    if (listFilter === "face") setTargetType("face");
                    setActiveTab("enroll");
                  }}
                  className="ui-btn-primary"
                >
                  + Enroll Target
                </button>
              </div>
            ) : (
              filteredSuspects.map((s: WatchlistEntry) => {
                const isPlate = s.target_type === "plate" || Boolean(s.plate_number);
                return (
                  <div
                    key={s.id}
                    className="ui-panel flex items-center justify-between gap-3 p-3.5 hover:border-[var(--line-strong)] transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      {s.thumbnail_b64 ? (
                        <img
                          src={`data:image/jpeg;base64,${s.thumbnail_b64}`}
                          alt={s.name}
                          className="h-12 w-12 shrink-0 rounded-[var(--r-control)] object-cover border border-[var(--line)] bg-[var(--bg-well)]"
                        />
                      ) : isPlate ? (
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[var(--r-control)] bg-[var(--warn-soft)] border border-[var(--warn-border)] text-[var(--warn)]">
                          <LicensePlateIcon className="w-6 h-6" />
                        </div>
                      ) : (
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[var(--r-control)] bg-[var(--bg-recessed)] border border-[var(--line)] text-[var(--ink-muted)]">
                          <UserIcon className="w-6 h-6" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-semibold text-[var(--ink-strong)]">
                            {s.name}
                          </span>
                          {isPlate && s.plate_number && (
                            <span className="ui-badge ui-badge-warn tracking-widest">
                              {s.plate_number}
                            </span>
                          )}
                          <span className={getThreatBadge(s.threat_level || "MEDIUM")}>
                            {s.threat_level || "MEDIUM"}
                          </span>
                        </div>
                        <div className="flex items-center gap-2.5 mt-1 text-[11px] text-[var(--ink-muted)] flex-wrap">
                          {isPlate ? (
                            <span className="inline-flex items-center gap-1">
                              <LicensePlateIcon className="w-3.5 h-3.5 text-[var(--warn)]" />
                              <span>ANPR Hotlist</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1">
                              <CameraIcon className="w-3.5 h-3.5" />
                              <span>{s.photo_count ?? 0} angles</span>
                            </span>
                          )}
                          <span>·</span>
                          <span className="inline-flex items-center gap-1">
                            <EyeIcon className="w-3.5 h-3.5" />
                            <span>Sighted {s.sight_count ?? 0} times</span>
                          </span>
                          {s.vehicle_description && (
                            <>
                              <span>·</span>
                              <span className="text-[var(--ink)] font-medium">
                                {s.vehicle_description}
                              </span>
                            </>
                          )}
                          {s.notes && (
                            <>
                              <span>·</span>
                              <span className="truncate max-w-[200px] text-[var(--ink-subtle)]">
                                {s.notes}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDelete(s.id, s.name)}
                      className="ui-btn-danger ui-btn-compact shrink-0"
                    >
                      Remove
                    </button>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <form role="tabpanel" id={panelEnrollId} aria-labelledby={tabEnrollId} onSubmit={handleEnroll} className="space-y-4">
            {errorMessage && (
              <div role="alert" className="flex items-center gap-2 rounded-[var(--r-control)] border border-[var(--signal-border)] bg-[var(--signal-soft)] p-3 text-xs text-[var(--signal)]">
                <AlertTriangleIcon className="w-4 h-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}
            {successMessage && (
              <div role="status" className="flex items-center gap-2 rounded-[var(--r-control)] border border-[var(--ok-border)] bg-[var(--ok-soft)] p-3 text-xs text-[var(--ok)]">
                <CheckCircleIcon className="w-4 h-4 shrink-0" />
                <span>{successMessage}</span>
              </div>
            )}

            {/* Target Type Selector Segment */}
            <div role="group" aria-label="Target enrollment type" className="ui-segment w-full">
              <button
                type="button"
                aria-pressed={targetType === "face"}
                onClick={() => setTargetType("face")}
                className={`ui-segment-btn flex-1 py-2 ${targetType === "face" ? "active" : ""}`}
              >
                <UserIcon className="w-4 h-4 text-[var(--signal)]" />
                <span>Person / Facial Target</span>
              </button>
              <button
                type="button"
                aria-pressed={targetType === "plate"}
                onClick={() => setTargetType("plate")}
                className={`ui-segment-btn flex-1 py-2 ${targetType === "plate" ? "active" : ""}`}
              >
                <LicensePlateIcon className="w-4 h-4 text-[var(--warn)]" />
                <span>Vehicle / License Plate Hotlist</span>
              </button>
            </div>

            {targetType === "face" ? (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor={faceNameId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      Subject / Profile Name *
                    </label>
                    <input
                      id={faceNameId}
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. John Doe / Subject #401"
                      className="ui-input"
                      required
                    />
                  </div>

                  <div>
                    <label htmlFor={faceThreatId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      Priority Level
                    </label>
                    <select
                      id={faceThreatId}
                      value={threatLevel}
                      onChange={(e) => setThreatLevel(e.target.value as ThreatLevel)}
                      className="ui-select w-full cursor-pointer"
                    >
                      <option value="LOW">LOW — Routine Profile</option>
                      <option value="MEDIUM">MEDIUM — Watchlist Alert</option>
                      <option value="HIGH">HIGH — Priority Alert</option>
                      <option value="CRITICAL">CRITICAL — Urgent Security Alert</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label htmlFor={faceNotesId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                    Operational & Subject Notes
                  </label>
                  <input
                    id={faceNotesId}
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="e.g. Last seen at North Gate, wearing dark jacket"
                    className="ui-input"
                  />
                </div>

                {/* Multi-Photo Dropzone */}
                <div>
                  <label htmlFor={facePhotosId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                    Facial Reference Photos (1 to 5 images) *
                  </label>
                  <div className="ui-dropzone relative rounded-[var(--r-panel)] border-2 border-dashed border-[var(--line-strong)] bg-[var(--bg-recessed)] p-4 text-center hover:border-[var(--accent)] transition-colors">
                    <input
                      id={facePhotosId}
                      type="file"
                      multiple
                      accept="image/*"
                      onChange={handlePhotoSelect}
                      className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
                      disabled={photos.length >= 5}
                    />
                    <div className="space-y-1 pointer-events-none">
                      <CameraIcon className="w-7 h-7 text-[var(--ink-muted)] mx-auto" />
                      <div className="text-xs font-semibold text-[var(--ink-strong)]">
                        Drag & drop multiple photos or click to browse
                      </div>
                      <div className="text-[11px] text-[var(--ink-muted)]">
                        Tip: Multiple angles (frontal and profile) improve match accuracy across varied lighting and orientations.
                      </div>
                    </div>
                  </div>

                  {photoPreviews.length > 0 && (
                    <div className="grid grid-cols-5 gap-2 mt-3">
                      {photoPreviews.map((src, i) => (
                        <div
                          key={i}
                          className="relative group rounded-[var(--r-control)] overflow-hidden border border-[var(--line)] bg-[var(--bg-well)]"
                        >
                          <img src={src} alt={`Selected facial reference ${i + 1}`} className="h-20 w-full object-cover" />
                          <button
                            type="button"
                            onClick={() => handleRemovePhoto(i)}
                            aria-label={`Remove photo ${i + 1}`}
                            className="absolute top-1 right-1 h-5 w-5 rounded-full bg-[var(--signal)] text-white flex items-center justify-center opacity-90 sm:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer"
                          >
                            <CloseIcon className="w-3 h-3 text-white" />
                          </button>
                          <div className="bg-[var(--bg-well)] text-[10px] font-mono text-center text-[#dae1de] py-0.5 border-t border-[var(--line)]">
                            Photo {i + 1}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor={plateNumberId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      License Plate Number *
                    </label>
                    <div className="relative">
                      <input
                        id={plateNumberId}
                        type="text"
                        value={plateNumber}
                        onChange={(e) => setPlateNumber(e.target.value.toUpperCase())}
                        placeholder="e.g. DL01AB1234 / KA05MH9988"
                        autoCorrect="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        className="ui-input pr-8 font-mono font-bold tracking-wider uppercase"
                        required
                      />
                      <div className="absolute right-2.5 top-2.5 text-[var(--warn)] pointer-events-none">
                        <LicensePlateIcon className="w-4 h-4" />
                      </div>
                    </div>
                    <p className="text-[11px] text-[var(--ink-muted)] mt-1">
                      ANPR OCR fuzzy matching will automatically match similar characters (0/O, 1/I, 8/B).
                    </p>
                  </div>

                  <div>
                    <label htmlFor={plateThreatId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      Priority Threat Level
                    </label>
                    <select
                      id={plateThreatId}
                      value={threatLevel}
                      onChange={(e) => setThreatLevel(e.target.value as ThreatLevel)}
                      className="ui-select w-full cursor-pointer"
                    >
                      <option value="LOW">LOW — Routine Sighting Log</option>
                      <option value="MEDIUM">MEDIUM — Watchlist Alert</option>
                      <option value="HIGH">HIGH — High Threat Alert</option>
                      <option value="CRITICAL">CRITICAL — Immediate Intercept / BOLOS</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor={plateAliasId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      Target / Owner / Alias (Optional)
                    </label>
                    <input
                      id={plateAliasId}
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. Suspect Getaway Car / Jane Smith"
                      className="ui-input"
                    />
                  </div>

                  <div>
                    <label htmlFor={plateDescId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      Vehicle Description (Make / Model / Color)
                    </label>
                    <input
                      id={plateDescId}
                      type="text"
                      value={vehicleDescription}
                      onChange={(e) => setVehicleDescription(e.target.value)}
                      placeholder="e.g. Silver Toyota Fortuner / White Hyundai i20"
                      className="ui-input"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor={plateNotesId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                    Incident / BOLOS / Case Notes
                  </label>
                  <input
                    id={plateNotesId}
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="e.g. Wanted for perimeter trespassing near sector 4 gate"
                    className="ui-input"
                  />
                </div>

                {plateThumbnail && (
                  <div>
                    <label className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                      Detection Reference Snapshot
                    </label>
                    <div className="ui-optical-well relative inline-block overflow-hidden">
                      <img src={plateThumbnail} alt="Plate crop" className="h-24 object-contain" />
                      <button
                        type="button"
                        onClick={() => setPlateThumbnail(null)}
                        className="absolute top-1 right-1 h-5 w-5 rounded-full bg-[var(--signal)] text-white flex items-center justify-center cursor-pointer"
                        title="Remove snapshot"
                      >
                        <CloseIcon className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-[var(--line)]">
              <button
                type="button"
                onClick={() => setActiveTab("list")}
                className="ui-btn"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || (targetType === "face" && photos.length === 0) || (targetType === "plate" && !plateNumber.trim())}
                className="ui-btn-primary"
              >
                {submitting
                  ? "Enrolling Target..."
                  : targetType === "plate"
                  ? "Enroll License Plate Hotlist"
                  : "Enroll in Watchlist"}
              </button>
            </div>
          </form>
        )}
      </div>
    </ModalShell>
  );
}

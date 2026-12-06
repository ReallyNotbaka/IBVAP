import React, { memo, useCallback, useId, useState, useEffect, useMemo } from "react";
import {
  useModels,
  activateModel,
  startModelDownload,
  fetchDownloadProgress,
  uploadModel,
  deleteModelWeights,
  type ModelItem,
  type DownloadProgress,
} from "../lib/api";
import { useQueryClient } from "@tanstack/react-query";
import {
  CpuIcon,
  SparkIcon,
  CrosshairIcon,
  AlertTriangleIcon,
  DownloadIcon,
  UploadIcon,
  TrashIcon,
} from "./Icons";
import { ModalShell } from "./ui/ModalShell";
import { GlassTabBar } from "./ui/GlassTabBar";
import { GlassButton } from "@/components/liquid-glass";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { toast } from "@/components/liquid-glass/glass-toast";

const MODEL_ARCH_OPTIONS = [
  { value: "yolo26n", label: "YOLO26 Nano (yolo26n.onnx)" },
  { value: "yolo26s", label: "YOLO26 Small (yolo26s.onnx)" },
  { value: "yolo26m", label: "YOLO26 Medium (yolo26m.onnx)" },
  { value: "yolo26l", label: "YOLO26 Large (yolo26l.onnx)" },
  { value: "yolo26x", label: "YOLO26 Extra-Large (yolo26x.onnx)" },
];

interface ModelSelectorModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ModelSelectorModal = memo(function ModelSelectorModal({ isOpen, onClose }: ModelSelectorModalProps) {
  const qc = useQueryClient();
  const tabModelsId = useId();
  const tabUsbId = useId();
  const panelModelsId = useId();
  const panelUsbId = useId();
  const usbFileId = useId();
  const { data: modelData, isLoading } = useModels(isOpen);
  const activeModel = modelData?.active_model || "yolo26m";

  const [activeTab, setActiveTab] = useState<"models" | "usb">("models");
  const [selectedForDownload, setSelectedForDownload] = useState<ModelItem | null>(null);
  const [downloadingModel, setDownloadingModel] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [actionError, setActionError] = useState("");
  const [activating, setActivating] = useState(false);
  const [deletingModel, setDeletingModel] = useState<string | null>(null);

  // USB Upload state
  const [uploadTargetVariant, setUploadTargetVariant] = useState("yolo26s");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  // Polling for download progress
  useEffect(() => {
    if (!isOpen) {
      setSelectedForDownload(null);
      setDownloadingModel(null);
      setDownloadProgress(null);
      setActionError("");
    }
  }, [isOpen]);

  useEffect(() => {
    if (!downloadingModel) return;

    const interval = setInterval(async () => {
      try {
        const prog = await fetchDownloadProgress(downloadingModel);
        setDownloadProgress(prog);

        if (prog.status === "ready") {
          clearInterval(interval);
          try {
            await activateModel(downloadingModel);
            toast.success(`${downloadingModel} downloaded and activated`);
          } catch (err: unknown) {
            setActionError(
              err instanceof Error ? err.message : "Downloaded weights could not be activated.",
            );
          }
          setDownloadingModel(null);
          await qc.invalidateQueries({ queryKey: ["models"] });
        } else if (prog.status === "failed") {
          clearInterval(interval);
          setDownloadingModel(null);
          setActionError(`Download failed: ${prog.error_message || "Unknown error"}`);
        }
      } catch {
        // network blip, continue
      }
    }, 400);

    return () => clearInterval(interval);
  }, [downloadingModel, qc]);

  const modelsList = useMemo(() => modelData?.models || [], [modelData?.models]);

  const handleSelectModel = useCallback(
    async (model: ModelItem) => {
      setActionError("");
      if (model.is_active) return;

      if (model.is_installed) {
        // Installed: Activate immediately
        setActivating(true);
        try {
          await activateModel(model.name);
          await qc.invalidateQueries({ queryKey: ["models"] });
          toast.success(`Switched active model to ${model.name}`);
        } catch (err: unknown) {
          setActionError(err instanceof Error ? err.message : "Failed to activate model");
        } finally {
          setActivating(false);
        }
      } else {
        // Not installed: Prompt confirmation workflow
        setSelectedForDownload(model);
      }
    },
    [qc],
  );

  const confirmDownload = useCallback(async () => {
    if (!selectedForDownload) return;
    const modelName = selectedForDownload.name;
    setSelectedForDownload(null);
    setDownloadingModel(modelName);
    setActionError("");

    try {
      await startModelDownload(modelName);
    } catch (err: unknown) {
      setDownloadingModel(null);
      setActionError(err instanceof Error ? err.message : "Failed to start download");
    }
  }, [selectedForDownload]);

  const handleDeleteWeights = useCallback(
    async (model: ModelItem) => {
      if (model.name === "yolo26m") {
        setActionError("Base default model 'yolo26m' cannot be deleted.");
        return;
      }
      if (model.is_active) {
        setActionError("Cannot delete active model weights. Switch to another model first.");
        return;
      }
      if (!confirm(`Are you sure you want to delete downloaded weights for ${model.name}?`)) {
        return;
      }

      setDeletingModel(model.name);
      setActionError("");
      try {
        await deleteModelWeights(model.name);
        await qc.invalidateQueries({ queryKey: ["models"] });
        toast.info(`Deleted cached weights for ${model.name}`);
      } catch (err: unknown) {
        setActionError(err instanceof Error ? err.message : "Failed to delete model weights");
      } finally {
        setDeletingModel(null);
      }
    },
    [qc],
  );

  const handleUsbUpload = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!uploadFile) {
        setActionError("Please choose an ONNX weight file to upload.");
        return;
      }

      setUploading(true);
      setActionError("");

      try {
        await uploadModel(uploadTargetVariant, uploadFile);
        await qc.invalidateQueries({ queryKey: ["models"] });
        toast.success(`Imported ${uploadTargetVariant} weights`);
        setUploadFile(null);
        setActiveTab("models");
      } catch (err: unknown) {
        setActionError(err instanceof Error ? err.message : "Model file upload failed.");
      } finally {
        setUploading(false);
      }
    },
    [uploadFile, uploadTargetVariant, qc],
  );
  const handleCancelDownload = useCallback(() => setSelectedForDownload(null), []);

  if (!isOpen) return null;

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="Dynamic YOLO26 Neural Model Switcher"
      subtitle="Switch neural network architectures with zero pipeline downtime"
      icon={<CpuIcon className="w-5 h-5" />}
      maxWidth="44rem"
      tabs={
        <GlassTabBar
          value={activeTab}
          onValueChange={setActiveTab}
          ariaLabel="Model selector views"
          size="sm"
          options={[
            { value: "models", label: "Available Models", id: tabModelsId, controls: panelModelsId },
            { value: "usb", label: "Air-Gapped / USB Weight Import", id: tabUsbId, controls: panelUsbId },
          ]}
        />
      }
    >
      <div className="space-y-4">
        {actionError && (
          <div className="flex items-center gap-2 rounded-[var(--r-control)] border border-[var(--signal-border)] bg-[var(--signal-soft)] p-3 text-xs text-[var(--signal)]">
            <AlertTriangleIcon className="w-4 h-4 shrink-0" />
            <span>{actionError}</span>
          </div>
        )}

        {/* Active Download Progress Widget */}
        {downloadingModel && (
          <div className="ui-panel p-4 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--ink-strong)] flex items-center gap-2">
                <span className="inline-block h-2 w-2 rounded-full bg-[var(--accent)]" />
                Downloading {downloadingModel}...
              </span>
              <span className="font-mono font-bold text-[var(--ink-strong)]">
                {downloadProgress ? `${downloadProgress.progress_percent}%` : "0%"}
              </span>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-recessed)] border border-[var(--line)]">
              <div
                className="h-full bg-[var(--accent)] transition-all duration-300"
                style={{
                  width: `${downloadProgress ? downloadProgress.progress_percent : 0}%`,
                }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)] font-mono">
              <span>
                Speed:{" "}
                {downloadProgress?.speed_mbps
                  ? `${downloadProgress.speed_mbps} MB/s`
                  : "--"}
              </span>
              <span>
                ETA:{" "}
                {downloadProgress?.eta_seconds
                  ? `${downloadProgress.eta_seconds}s`
                  : "--"}
              </span>
            </div>
          </div>
        )}

        {activeTab === "models" ? (
          <div role="tabpanel" id={panelModelsId} aria-labelledby={tabModelsId} className="space-y-3">
            {isLoading ? (
              <div className="py-12 text-center text-xs text-[var(--ink-muted)]">
                Loading model catalog...
              </div>
            ) : modelsList.length === 0 ? (
              <div className="ui-panel py-10 px-6 text-center text-xs text-[var(--ink-muted)]">
                No neural models reported in catalog. Connect backend inference service or import custom weights via USB.
              </div>
            ) : (
              modelsList.map((m: ModelItem) => {
                const isActive = m.name === activeModel;
                return (
                  <div
                    key={m.name}
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-[var(--r-panel)] border p-4 transition-colors ${
                      isActive
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                        : "border-[var(--line)] bg-[var(--bg-surface)] hover:border-[var(--line-strong)]"
                    }`}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-[var(--ink-strong)] uppercase tracking-wide">
                          {m.name}
                        </span>
                        {isActive && (
                          <span className="ui-badge ui-badge-accent">
                            Active Engine
                          </span>
                        )}
                        {m.is_installed ? (
                          <span className="ui-badge ui-badge-ok">
                            Ready ({m.size_mb} MB)
                          </span>
                        ) : (
                          <span className="ui-badge">
                            {m.size_mb} MB (On-Demand)
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[var(--ink-muted)]">
                        {m.description}
                      </p>
                      <div className="flex items-center gap-4 text-[11px] text-[var(--ink-muted)] font-mono flex-wrap">
                        <span className="inline-flex items-center gap-1">
                          <SparkIcon className="w-3.5 h-3.5 text-[var(--warn)]" />
                          <span>Est. Latency: ~{m.est_latency_ms}ms</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <CrosshairIcon className="w-3.5 h-3.5 text-[var(--signal)]" />
                          <span>Precision: {m.mAP_val} mAP</span>
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isActive ? (
                        <GlassButton
                          type="button"
                          size="sm"
                          material="clear"
                          disabled
                          className="cursor-default"
                        >
                          Active
                        </GlassButton>
                      ) : m.is_installed ? (
                        <>
                          <GlassButton
                            type="button"
                            size="sm"
                            material="clear"
                            onClick={() => handleSelectModel(m)}
                            disabled={activating || deletingModel === m.name}
                          >
                            {activating ? "Switching..." : "Activate"}
                          </GlassButton>
                          {m.name !== "yolo26m" && (
                            <GlassButton
                              type="button"
                              size="sm"
                              material="clear"
                              icon={<TrashIcon className="w-3.5 h-3.5" />}
                              onClick={() => handleDeleteWeights(m)}
                              disabled={deletingModel === m.name || activating}
                              data-testid={`delete-weights-${m.name}`}
                              title={`Delete downloaded weights for ${m.name}`}
                              className="text-[var(--signal)]"
                            >
                              {deletingModel === m.name ? "Deleting..." : "Delete Weights"}
                            </GlassButton>
                          )}
                        </>
                      ) : (
                        <GlassButton
                          type="button"
                          size="sm"
                          material="tinted"
                          className="bg-[var(--accent)] text-white"
                          onClick={() => handleSelectModel(m)}
                          disabled={downloadingModel !== null}
                        >
                          Download & Switch
                        </GlassButton>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <form role="tabpanel" id={panelUsbId} aria-labelledby={tabUsbId} onSubmit={handleUsbUpload} className="space-y-4">
            <div className="ui-well p-3.5 text-xs text-[var(--ink-muted)] space-y-1">
              <div className="font-semibold text-[var(--ink-strong)]">
                Air-Gapped / USB Weight Installation
              </div>
              <p>
                For installations without internet connectivity, copy verified{" "}
                <code className="font-mono text-[var(--ink-strong)]">.onnx</code> weights from your USB storage device and upload them directly.
              </p>
            </div>

            <div>
              <GlassSelect
                label="Target Model Architecture"
                value={uploadTargetVariant}
                onValueChange={(v) => {
                  if (v) setUploadTargetVariant(v);
                }}
                options={MODEL_ARCH_OPTIONS}
                className="w-full"
              />
            </div>

            <div>
              <span className="block text-xs font-semibold text-[var(--ink-strong)] mb-1">
                ONNX Weight File
              </span>
              <label
                htmlFor={usbFileId}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) {
                    if (!file.name.toLowerCase().endsWith(".onnx")) {
                      setActionError("Only .onnx model files are supported.");
                      return;
                    }
                    setUploadFile(file);
                    setActionError("");
                    const lower = file.name.toLowerCase();
                    if (lower.includes("yolo26n")) setUploadTargetVariant("yolo26n");
                    else if (lower.includes("yolo26s")) setUploadTargetVariant("yolo26s");
                    else if (lower.includes("yolo26m")) setUploadTargetVariant("yolo26m");
                    else if (lower.includes("yolo26l")) setUploadTargetVariant("yolo26l");
                    else if (lower.includes("yolo26x")) setUploadTargetVariant("yolo26x");
                  }
                }}
                className={`ui-dropzone relative block border-2 border-dashed rounded-[var(--r-panel)] p-6 text-center transition-colors cursor-pointer ${
                  isDragging
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                    : uploadFile
                    ? "border-[var(--ok-border)] bg-[var(--ok-soft)]"
                    : "border-[var(--line-strong)] bg-[var(--bg-recessed)] hover:border-[var(--accent)]"
                }`}
              >
                <input
                  id={usbFileId}
                  type="file"
                  accept=".onnx"
                  className="visually-hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      if (!file.name.toLowerCase().endsWith(".onnx")) {
                        setActionError("Only .onnx model files are supported.");
                        return;
                      }
                      setUploadFile(file);
                      setActionError("");
                      const lower = file.name.toLowerCase();
                      if (lower.includes("yolo26n")) setUploadTargetVariant("yolo26n");
                      else if (lower.includes("yolo26s")) setUploadTargetVariant("yolo26s");
                      else if (lower.includes("yolo26m")) setUploadTargetVariant("yolo26m");
                      else if (lower.includes("yolo26l")) setUploadTargetVariant("yolo26l");
                      else if (lower.includes("yolo26x")) setUploadTargetVariant("yolo26x");
                    }
                  }}
                />
                <div className="flex flex-col items-center gap-2">
                  <div className="flex h-10 w-10 items-center justify-center rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--bg-elevated)] text-[var(--ink-strong)]">
                    <UploadIcon className="w-5 h-5" />
                  </div>
                  {uploadFile ? (
                    <div>
                      <p className="text-xs font-semibold text-[var(--ok)]">
                        {uploadFile.name}
                      </p>
                      <p className="text-[11px] text-[var(--ink-muted)]">
                        {(uploadFile.size / (1024 * 1024)).toFixed(2)} MB — Click or drop another to replace
                      </p>
                    </div>
                  ) : (
                    <div>
                      <p className="text-xs font-semibold text-[var(--ink-strong)]">
                        Click to select or drag & drop USB .onnx weights here
                      </p>
                      <p className="text-[11px] text-[var(--ink-muted)]">
                        Supported architectures: YOLO26n, YOLO26s, YOLO26m, YOLO26l, YOLO26x
                      </p>
                    </div>
                  )}
                </div>
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-[var(--line)]">
              <GlassButton
                type="button"
                size="md"
                material="clear"
                onClick={() => setActiveTab("models")}
              >
                Back
              </GlassButton>
              <GlassButton
                type="submit"
                size="md"
                material="tinted"
                className="bg-[var(--accent)] text-white"
                disabled={uploading || !uploadFile}
              >
                {uploading ? "Importing Weights..." : "Import Model Weights"}
              </GlassButton>
            </div>
          </form>
        )}
      </div>

      {/* Confirmation Overlay for Undownloaded Model */}
      {selectedForDownload && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--backdrop)] p-4">
          <div className="ui-panel-elevated w-full max-w-sm border-[var(--line-strong)] p-5 shadow-[var(--shadow-overlay)] space-y-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--r-control)] bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent)]">
                <DownloadIcon className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-[var(--ink-strong)]">
                  Install Model Weights?
                </h2>
                <p className="text-xs font-mono text-[var(--ink-muted)]">
                  {selectedForDownload.name} ({selectedForDownload.size_mb} MB)
                </p>
              </div>
            </div>

            <p className="text-xs text-[var(--ink)] leading-relaxed">
              This neural model is not cached locally yet. Would you like to download and activate{" "}
              <strong className="text-[var(--ink-strong)]">{selectedForDownload.name}</strong> now?
            </p>

            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--line)]">
              <GlassButton
                type="button"
                size="md"
                material="clear"
                onClick={handleCancelDownload}
              >
                Cancel
              </GlassButton>
              <GlassButton
                type="button"
                size="md"
                material="tinted"
                className="bg-[var(--accent)] text-white"
                onClick={confirmDownload}
              >
                Yes, Download
              </GlassButton>
            </div>
          </div>
        </div>
      )}
    </ModalShell>
  );
});

import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { GlassActionButton, GlassButton } from "@/components/liquid-glass";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { toast } from "@/components/liquid-glass/glass-toast";
import { createCamera, deleteUpload, finalizeUpload, uploadFootage } from "../lib/api";
import { UploadIcon, VideoIcon } from "../components/Icons";

export function UseFootage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [customPath, setCustomPath] = useState("");
  const [status, setStatus] = useState("Select a video file or enter a local file path to analyze.");
  const [statusKind, setStatusKind] = useState<"info" | "error">("info");
  const [isBusy, setIsBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  async function handleUseFootage() {
    const cleanPath = customPath.trim().replace(/^["']|["']$/g, "").trim();
    if (!file && !cleanPath) {
      setStatusKind("error");
      setStatus("Please choose a video file or enter a file path.");
      throw new Error("Please choose a video file or enter a file path.");
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    if (cleanPath) {
      const supportedExtension = /\.(mp4|mov|avi|mkv|webm)$/i.test(cleanPath);
      if (!supportedExtension) {
        abortRef.current = null;
        setStatusKind("error");
        setStatus("Enter a path to an MP4, MOV, AVI, MKV, or WEBM file.");
        throw new Error("Unsupported video extension.");
      }
      setIsBusy(true);
      setStatusKind("info");
      setStatus("Configuring footage source...");
      try {
        const name = cleanPath.split(/[/\\]/).pop() || cleanPath;
        await createCamera({
          name,
          site_id: "00000000-0000-0000-0000-000000000001",
          source_type: "video_footage",
          protocol: "file",
          endpoint: cleanPath,
          site_cidr_allowlist: [],
          temporary: true,
          signal: ctrl.signal,
        });
        await queryClient.invalidateQueries({ queryKey: ["cameras"] });
        toast.success("Footage source ready");
        navigate("/");
      } catch (error) {
        if (ctrl.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return;
        }
        const message =
          error instanceof Error && error.message ? error.message : "Unable to use the selected footage.";
        setStatusKind("error");
        setStatus(message);
        throw error;
      } finally {
        if (abortRef.current === ctrl) abortRef.current = null;
        setIsBusy(false);
      }
      return;
    }

    const supportedExtension = /\.(mp4|mov|avi|mkv|webm)$/i.test(file!.name);
    if (!supportedExtension) {
      abortRef.current = null;
      setStatusKind("error");
      setStatus("Choose an MP4, MOV, AVI, MKV, or WEBM file.");
      throw new Error("Unsupported video extension.");
    }

    setIsBusy(true);
    setStatusKind("info");
    setStatus("Uploading footage...");

    let uploadedId: string | null = null;
    try {
      const upload = await uploadFootage(file!, ctrl.signal);
      uploadedId = upload.upload_id;
      setStatus("Finalizing footage...");
      const finalized = await finalizeUpload(upload.upload_id, ctrl.signal);
      setStatus("Configuring footage source...");

      await createCamera({
        name: file!.name,
        site_id: "00000000-0000-0000-0000-000000000001",
        source_type: "video_footage",
        protocol: "file",
        endpoint: finalized.path,
        site_cidr_allowlist: [],
        temporary: true,
        signal: ctrl.signal,
      });

      await queryClient.invalidateQueries({ queryKey: ["cameras"] });
      toast.success("Footage uploaded and ready");
      navigate("/");
    } catch (error) {
      if (uploadedId) {
        void deleteUpload(uploadedId).catch(() => {});
      }
      if (ctrl.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        return;
      }
      const message =
        error instanceof Error && error.message ? error.message : "Unable to use the selected footage.";
      setStatusKind("error");
      setStatus(message);
      throw error;
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setIsBusy(false);
    }
  }

  return (
    <div className="flex-1 flex flex-col items-center justify-center min-h-[calc(100vh-5.5rem)] p-4 w-full">
      <div className="ui-panel-elevated w-full max-w-[460px] p-7 sm:p-8">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--r-control)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]">
            <VideoIcon className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-[-0.025em] text-[var(--ink-strong)] leading-tight">
              Use video footage
            </h1>
          </div>
        </div>

        <p className="mt-2.5 text-sm text-[var(--ink-muted)] leading-relaxed">
          Upload a recorded clip or point the pipeline to a local video path for timeline scrubbing and rule playback.
        </p>

        <label className={`ui-dropzone relative mt-5 block rounded-[var(--r-control)] border border-dashed border-[var(--line-control)] bg-[var(--bg-recessed)] p-4 text-xs text-[var(--ink)] transition-colors ${isBusy ? "opacity-60 cursor-not-allowed" : "cursor-pointer hover:border-[var(--accent)]"}`}>
          <input
            type="file"
            accept=".mp4,.mov,.avi,.mkv,.webm,video/*"
            disabled={isBusy}
            className="visually-hidden"
            onChange={(event) => {
              const nextFile = event.target.files?.[0];
              if (!nextFile) return;
              setFile(nextFile);
              setCustomPath("");
              setStatusKind("info");
              setStatus("Ready to upload.");
            }}
          />
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <UploadIcon className="w-4 h-4 text-[var(--ink-muted)] shrink-0" />
              <span className="truncate font-medium">
                {file ? file.name : "Choose a video file (MP4, MOV, MKV, AVI)"}
              </span>
            </div>
            <span className="ui-btn ui-btn-compact shrink-0">Browse</span>
          </div>
        </label>

        <div className="my-4 flex items-center gap-3">
          <div className="flex-1 border-t border-[var(--line)]" />
          <span className="text-xs font-medium text-[var(--ink-subtle)]">or local path</span>
          <div className="flex-1 border-t border-[var(--line)]" />
        </div>

        <div>
          <label htmlFor="footage-local-path" className="block text-xs font-semibold text-[var(--ink)] mb-1.5">
            Local file path
          </label>
          <GlassInput
            id="footage-local-path"
            size="md"
            type="text"
            disabled={isBusy}
            placeholder="path/to/footage.mp4"
            value={customPath}
            onValueChange={(next) => {
              setCustomPath(next);
              if (next) setFile(null);
              setStatusKind("info");
              setStatus("Ready to configure footage.");
            }}
            className="w-full font-mono"
            inputClassName="text-xs"
          />
        </div>

        <div
          role="status"
          aria-live="polite"
          className={`mt-4 rounded-[var(--r-control)] border px-3.5 py-2.5 text-xs leading-relaxed ${
            statusKind === "error"
              ? "border-[var(--signal-border)] bg-[var(--signal-soft)] text-[var(--signal)] font-medium"
              : "border-[var(--line)] bg-[var(--bg-surface)] text-[var(--ink-muted)]"
          }`}
        >
          {status}
        </div>

        <div className="mt-5 pt-4 border-t border-[var(--line)] flex items-center justify-end gap-2">
          <GlassButton
            type="button"
            size="md"
            material="clear"
            onClick={() => {
              abortRef.current?.abort();
              abortRef.current = null;
              navigate("/");
            }}
          >
            Cancel
          </GlassButton>
          <GlassActionButton
            type="button"
            size="md"
            material="tinted"
            className="bg-[var(--accent)] text-white"
            pendingLabel="Processing"
            successLabel="Ready"
            errorLabel="Try again"
            disabled={(!file && !customPath.trim()) || isBusy}
            onAction={handleUseFootage}
          >
            Use footage
          </GlassActionButton>
        </div>
      </div>
    </div>
  );
}

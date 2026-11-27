import { useState } from "react";
import { Link } from "react-router-dom";
import { CameraIcon, VideoIcon } from "../components/Icons";

export function EmptyState({
  onConnect,
}: {
  onConnect?: () => void;
}) {
  const [otherOpen, setOtherOpen] = useState(false);

  return (
    <div className="flex-1 flex flex-col items-center justify-center min-h-[calc(100vh-5.5rem)] p-4 w-full">
      <div className="ui-panel-elevated w-full max-w-[460px] overflow-hidden">
        <div className="p-7 sm:p-8">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--r-control)] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]">
              <CameraIcon className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-2xl font-bold tracking-[-0.025em] text-[var(--ink-strong)] leading-tight">
                Connect a video source
              </h1>
            </div>
          </div>

          <p className="mt-3 text-sm leading-relaxed text-[var(--ink-muted)]">
            Stream live from a phone IP camera, connect an RTSP CCTV feed, or load recorded video footage for offline perimeter analysis.
          </p>

          <div className="mt-6 grid gap-2.5">
            {onConnect ? (
              <button
                type="button"
                onClick={onConnect}
                data-testid="cta-connect-phone"
                className="ui-btn-primary ui-btn-lg w-full"
              >
                <CameraIcon className="w-4 h-4" />
                <span>Connect phone / CCTV camera</span>
              </button>
            ) : (
              <Link
                to="/connect/phone"
                data-testid="cta-connect-phone"
                className="ui-btn-primary ui-btn-lg w-full"
              >
                <CameraIcon className="w-4 h-4" />
                <span>Connect phone / CCTV camera</span>
              </Link>
            )}

            <Link
              to="/use/footage"
              data-testid="cta-use-footage"
              className="ui-btn ui-btn-lg w-full"
            >
              <VideoIcon className="w-4 h-4 text-[var(--ink-muted)]" />
              <span>Use video footage</span>
            </Link>
          </div>

          <div className="mt-4 flex justify-center">
            <button
              type="button"
              onClick={() => setOtherOpen((v) => !v)}
              aria-expanded={otherOpen}
              data-testid="cta-other-ip"
              className="ui-btn ui-btn-ghost ui-btn-compact text-xs"
            >
              {otherOpen ? "Hide supported protocols" : "Other IP camera options"}
            </button>
          </div>

          {otherOpen && (
            <div
              data-testid="other-ip-panel"
              className="mt-3 ui-well p-3.5 text-xs text-[var(--ink)] leading-relaxed"
            >
              Supports <span className="font-mono font-semibold">RTSP/RTSPS (:554)</span>,{" "}
              <span className="font-mono font-semibold">IP Webcam (:8080/video)</span>, and{" "}
              <span className="font-mono font-semibold">DroidCam (:4747/video)</span> over local Wi-Fi or hotspot.
            </div>
          )}
        </div>

        <div className="ui-ruled-grid grid-cols-3 rounded-none border-x-0 border-b-0">
          <div className="ui-ruled-cell py-3 px-3.5">
            <div className="text-[11px] font-semibold text-[var(--ink-muted)]">Streams</div>
            <div className="mt-0.5 font-mono text-xs font-bold text-[var(--ink-strong)]">RTSP / HTTP</div>
          </div>
          <div className="ui-ruled-cell py-3 px-3.5">
            <div className="text-[11px] font-semibold text-[var(--ink-muted)]">Spatial Rules</div>
            <div className="mt-0.5 font-mono text-xs font-bold text-[var(--ink-strong)]">Fence / Line</div>
          </div>
          <div className="ui-ruled-cell py-3 px-3.5">
            <div className="text-[11px] font-semibold text-[var(--ink-muted)]">Pipeline</div>
            <div className="mt-0.5 font-mono text-xs font-bold text-[var(--ink-strong)]">Face &amp; ANPR</div>
          </div>
        </div>
      </div>
    </div>
  );
}

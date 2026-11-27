import { useEffect, useState } from "react";
import { base, fetchCameras, fetchEvents, type Camera, type EventItem } from "../lib/api";
import { PageHeader } from "../components/ui/PageHeader";
import { VideoIcon } from "../components/Icons";

export function Monitor() {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [overlay, setOverlay] = useState<"minimal" | "operational" | "diagnostic">("operational");

  useEffect(() => {
    fetchEvents(20).then(setEvents).catch(() => {});
    fetchCameras().then(setCameras).catch(() => {});
  }, []);

  const activeCam = cameras[0];
  const streamUrl = activeCam ? base(`/api/v1/cameras/${activeCam.id}/stream`) : "";

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 p-2 sm:p-4">
      <PageHeader
        title="Monitoring Workspace"
        subtitle="Single-feed legacy diagnostics and recent event log"
        icon={<VideoIcon className="w-5 h-5" />}
        iconTone="accent"
        badge={
          <span className="ui-badge ui-badge-ok">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" />
            {activeCam ? "Connected" : "Standby"}
          </span>
        }
        actions={
          <div className="flex items-center gap-2">
            <label htmlFor="legacy-overlay-mode" className="text-xs font-semibold text-[var(--ink-muted)]">
              Overlay
            </label>
            <select
              id="legacy-overlay-mode"
              value={overlay}
              onChange={(e) => setOverlay(e.target.value as typeof overlay)}
              className="ui-select !w-auto text-xs font-semibold"
            >
              <option value="minimal">Minimal</option>
              <option value="operational">Operational</option>
              <option value="diagnostic">Diagnostic</option>
            </select>
          </div>
        }
      />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 space-y-2.5">
          <div
            data-testid="live-player"
            className="ui-optical-well aspect-video relative grid place-items-center overflow-hidden"
          >
            {streamUrl ? (
              <img
                src={streamUrl}
                alt={activeCam?.name || "Camera feed"}
                className="w-full h-full object-contain"
              />
            ) : (
              <div className="text-center p-6">
                <div className="text-sm font-semibold text-white">No camera signal</div>
                <div className="mt-1 text-xs text-white/70">
                  Connect a camera or return to the main overview cockpit.
                </div>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-[var(--ink-muted)]">
            <span>
              Camera: {activeCam?.name || "--"} • {activeCam?.observed_state || "OFFLINE"} • epoch{" "}
              {activeCam?.stream_epoch ?? "--"}
            </span>
            <span>Mode: {overlay}</span>
          </div>
        </div>

        <aside className="ui-panel-elevated flex flex-col overflow-hidden">
          <div className="border-b border-[var(--line)] bg-[var(--bg-surface)] px-4 py-3">
            <h2 className="text-sm font-semibold text-[var(--ink-strong)]">Recent events</h2>
          </div>
          <div className="flex-1 overflow-y-auto p-3 space-y-2 max-h-96">
            {events.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--ink-subtle)]">
                No operational events detected
              </div>
            ) : (
              events.slice(0, 8).map((ev) => (
                <div
                  key={ev.id}
                  className="rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--bg-surface)] p-3 text-xs"
                >
                  <div className="font-semibold text-[var(--ink-strong)]">
                    {ev.event_type.replace(/_/g, " ")}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-[var(--ink-muted)]">
                    {ev.camera_id} • zone {ev.zone_id ?? "--"}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

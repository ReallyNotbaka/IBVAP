import { useQuery } from "@tanstack/react-query";
import { fetchHealth } from "../lib/api";

export function HealthBar() {
  const { data } = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    retry: 1,
  });

  if (!data) {
    return (
      <div className="border-t border-[var(--line)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs text-[var(--ink-subtle)]">
        System health — loading…
      </div>
    );
  }

  const storage =
    data.checks?.storage_pressure ??
    (data as { storage_pressure?: string }).storage_pressure ??
    "Normal";
  const drops = (data as { queue_drops?: number | null }).queue_drops ?? null;
  const ocrTimeouts = (data as { ocr_timeouts?: number | null }).ocr_timeouts ?? null;
  const isEmergency = storage.toLowerCase().includes("emergency");

  return (
    <div
      className={`border-t px-3.5 py-2.5 text-xs flex items-center justify-between gap-2 shrink-0 ${
        isEmergency
          ? "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--signal)]"
          : "bg-[var(--bg-surface)] border-[var(--line)] text-[var(--ink-muted)]"
      }`}
    >
      <span className="font-mono text-[11px] font-medium truncate">
        Health • drops {drops ?? "--"}
        {ocrTimeouts !== null ? ` • ocr ${ocrTimeouts}` : ""} •{" "}
        {(data as { status?: string }).status ?? "ok"}
      </span>
      <span className={`ui-badge shrink-0 ${isEmergency ? "ui-badge-signal" : "ui-badge-ok"}`}>
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            isEmergency ? "bg-[var(--signal)]" : "bg-[var(--ok)]"
          }`}
        />
        {storage}
      </span>
    </div>
  );
}

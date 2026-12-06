import { useState, useMemo } from "react";
import {
  GlassButton,
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
} from "@/components/liquid-glass";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { Checkbox } from "@/components/liquid-glass/controls/Checkbox";
import {
  useEvents,
  clearEvents,
  acknowledgeEvents,
  useCameras,
  usePlateSightings,
  enrollPlateTarget,
  type EventItem,
  type PlateSighting,
  base,
} from "../lib/api";
import { useQueryClient } from "@tanstack/react-query";
import {
  BellIcon,
  CrosshairIcon,
  AlertTriangleIcon,
  ShieldCheckIcon,
  VideoIcon,
  SparkIcon,
  DownloadIcon,
  SettingsIcon,
  ImageIcon,
} from "../components/Icons";
import { EvidenceModal } from "../components/EvidenceModal";
import { SettingsModal } from "../components/SettingsModal";
import { PageHeader } from "../components/ui/PageHeader";
import { GlassTabBar } from "../components/ui/GlassTabBar";

type AlertTab = "all" | "watchlist" | "intrusions" | "exits" | "anpr" | "system";

const NOISY_FOV_TYPES_LIST = ["target_entered", "target_exited", "target_lost"];
const NOISY_FOV_TYPES = new Set(NOISY_FOV_TYPES_LIST);

function getEffectiveThreat(ev: EventItem): string {
  const explicit = ev.explanation?.threat_level || ev.explanation?.tier;
  if (explicit) return explicit.toUpperCase();
  const etype = (ev.event_type || "").toLowerCase();
  if (etype.includes("watchlist") || etype.includes("suspect")) return "CRITICAL";
  if (
    etype.includes("intrusion") ||
    etype.includes("line") ||
    etype.includes("loiter") ||
    etype.includes("suspicious") ||
    etype.includes("stopped_vehicle") ||
    etype.includes("night")
  ) {
    return "HIGH";
  }
  return "INFO";
}

// CSV cell escape: quote every field, double embedded quotes, and guard
// formula injection by prefixing cells starting with = + - @ (or tab/CR)
// with a single quote so spreadsheets treat them as text. Leading whitespace
// is ignored for the trigger test (Excel trims it before evaluating).
export function csvEscape(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const guarded = /^[=+\-@\t\r]/.test(raw.replace(/^\s+/, "")) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

export function Alerts() {
  const qc = useQueryClient();
  const [activeTab, setActiveTab] = useState<AlertTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCamera, setSelectedCamera] = useState<string>("all");
  const [threatFilter, setThreatFilter] = useState<string>("all");
  const [dedupEnabled, setDedupEnabled] = useState(true);
  const [showAcknowledged, setShowAcknowledged] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [acknowledgedIds, setAcknowledgedIds] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState("");
  const [selectedEvidenceEvent, setSelectedEvidenceEvent] = useState<EventItem | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [flaggedPlate, setFlaggedPlate] = useState("");

  const { data: rawEvents = [], isLoading, isError, refetch } = useEvents({
    limit: 100,
    exclude_types: NOISY_FOV_TYPES_LIST,
    include_acknowledged: showAcknowledged,
  });
  const plateFilter = activeTab === "anpr" ? searchQuery.trim() : "";
  const camFilter = activeTab === "anpr" && selectedCamera !== "all" ? selectedCamera : "";
  const {
    data: anprSightings = [],
    isLoading: anprLoading,
    isError: anprError,
    refetch: refetchAnpr,
  } = usePlateSightings({
    ...(plateFilter ? { plate: plateFilter } : {}),
    ...(camFilter ? { camera_id: camFilter } : {}),
    limit: 100,
  });
  const { data: cameras = [] } = useCameras();

  const cameraMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cameras) {
      map.set(c.id, c.name || `Camera ${c.id.slice(0, 8)}`);
    }
    return map;
  }, [cameras]);

  // Tab categorization helper
  const getEventCategory = (ev: EventItem): AlertTab => {
    const type = (ev.event_type || "").toLowerCase();
    if (type.includes("watchlist") || type.includes("suspect")) return "watchlist";
    if (type.includes("intrusion")) return "intrusions";
    if (type.includes("exit")) return "exits";
    if (type.includes("system") || type.includes("low_vis") || type.includes("offline") || type.includes("reconnect")) return "system";
    return "all";
  };

  // Grouping & deduplication of rapid boundary crossing / exit events
  const processedEvents = useMemo(() => {
    // Exclude acknowledged events (unless reviewing acknowledged history) and noisy FOV routine events
    const active = rawEvents
      .filter((ev) => showAcknowledged || (!ev.acknowledged && !acknowledgedIds.has(ev.id)))
      .filter((ev) => !NOISY_FOV_TYPES.has((ev.event_type || "").toLowerCase()));

    if (!dedupEnabled) {
      return active.map((ev) => ({
        event: ev,
        ids: [ev.id],
        count: 1,
        latestTime: ev.created_at || Date.now() / 1000,
      }));
    }

    const grouped: Array<{ event: EventItem; ids: string[]; count: number; latestTime: number }> = [];
    for (const ev of active) {
      const evTime = ev.created_at || Date.now() / 1000;
      // Match with last group if same camera, zone, event_type, and track within 20 seconds
      const existing = grouped.find((g) => {
        const prev = g.event;
        const timeDiff = Math.abs(g.latestTime - evTime);
        return (
          prev.camera_id === ev.camera_id &&
          prev.event_type === ev.event_type &&
          prev.zone_id === ev.zone_id &&
          prev.track_id === ev.track_id &&
          timeDiff <= 20
        );
      });

      if (existing) {
        existing.count += 1;
        existing.ids.push(ev.id);
        if (evTime > existing.latestTime) {
          existing.latestTime = evTime;
          existing.event = ev;
        }
      } else {
        grouped.push({ event: ev, ids: [ev.id], count: 1, latestTime: evTime });
      }
    }
    return grouped;
  }, [rawEvents, acknowledgedIds, dedupEnabled, showAcknowledged]);

  // Counts per tab
  const tabCounts = useMemo(() => {
    const counts = { all: 0, watchlist: 0, intrusions: 0, exits: 0, anpr: anprSightings.length, system: 0 };
    for (const item of processedEvents) {
      counts.all += 1;
      const cat = getEventCategory(item.event);
      if (cat in counts && cat !== "anpr") {
        counts[cat] += 1;
      }
    }
    return counts;
  }, [processedEvents, anprSightings.length]);

  // Filter by tab, search, camera, threat level
  const filteredEvents = useMemo(() => {
    return processedEvents.filter(({ event: ev }) => {
      // Tab filter
      if (activeTab !== "all") {
        const cat = getEventCategory(ev);
        if (cat !== activeTab) return false;
      }

      // Camera filter
      if (selectedCamera !== "all" && ev.camera_id !== selectedCamera) {
        return false;
      }

      // Threat filter
      if (threatFilter !== "all") {
        const rawThreat = getEffectiveThreat(ev);
        const normalizedThreat =
          rawThreat === "RED"
            ? "CRITICAL"
            : rawThreat === "MEDIUM"
            ? "AMBER"
            : rawThreat;
        if (normalizedThreat !== threatFilter && rawThreat !== threatFilter) return false;
      }

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const camName = (cameraMap.get(ev.camera_id) || "").toLowerCase();
        const suspect = (ev.explanation?.suspect_name || "").toLowerCase();
        const zone = (ev.zone_id || "").toLowerCase();
        const rule = (ev.explanation?.rule || "").toLowerCase();
        const type = (ev.event_type || "").toLowerCase();
        const plate = (ev.explanation?.plate || "").toLowerCase();
        const observed = (ev.explanation?.observed || "").toLowerCase();
        const trackStr = ev.track_id !== undefined ? String(ev.track_id) : "";

        return (
          camName.includes(q) ||
          suspect.includes(q) ||
          plate.includes(q) ||
          observed.includes(q) ||
          zone.includes(q) ||
          rule.includes(q) ||
          type.includes(q) ||
          trackStr.includes(q)
        );
      }

      return true;
    });
  }, [processedEvents, activeTab, selectedCamera, threatFilter, searchQuery, cameraMap]);

  const handleClearAll = async () => {
    if (confirm("Clear all operational alerts from log?")) {
      setActionError("");
      setIsClearing(true);
      try {
        await clearEvents();
        setAcknowledgedIds(new Set());
        await qc.invalidateQueries({ queryKey: ["events"] });
      } catch (err) {
        setActionError("Alerts could not be cleared. Try again.");
      } finally {
        setIsClearing(false);
      }
    }
  };

  const handleAcknowledge = async (ids: string[]) => {
    setActionError("");
    setAcknowledgedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        next.add(id);
      }
      return next;
    });
    try {
      await acknowledgeEvents(ids);
      await qc.invalidateQueries({ queryKey: ["events"] });
    } catch (err) {
      setAcknowledgedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          next.delete(id);
        }
        return next;
      });
      setActionError(err instanceof Error ? err.message : "Failed to acknowledge alert.");
    }
  };

  const handleFlagPlate = async (s: PlateSighting) => {
    setActionError("");
    setFlaggedPlate("");
    try {
      await enrollPlateTarget({
        name: `Flagged ${s.plate_text}`,
        plate_number: s.plate_text,
        threat_level: "HIGH",
        vehicle_description: s.vehicle_class,
      });
      setFlaggedPlate(s.plate_text);
      await qc.invalidateQueries({ queryKey: ["watchlist"] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not flag license plate.");
    }
  };

  const handleExportCSV = () => {
    if (activeTab === "anpr") {
      if (anprSightings.length === 0) return;
      const headers = ["Timestamp", "ISO_Time", "Camera_ID", "Camera_Name", "Plate_Text", "Vehicle_Class", "Confidence_Pct", "Sight_Count"];
      const rows = anprSightings.map((s) =>
        [
          csvEscape(s.timestamp),
          csvEscape(new Date(s.timestamp * 1000).toISOString()),
          csvEscape(s.camera_id),
          csvEscape(cameraMap.get(s.camera_id) || s.camera_id),
          csvEscape(s.plate_text),
          csvEscape(s.vehicle_class),
          csvEscape(Math.round(s.confidence * 100)),
          csvEscape(s.sight_count),
        ].join(","),
      );
      const csvData = [headers.map(csvEscape).join(","), ...rows].join("\n");
      const blob = new Blob([csvData], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ibvap_anpr_sightings_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    if (filteredEvents.length === 0) return;
    const headers = [
      "Timestamp",
      "ISO_Time",
      "Camera_ID",
      "Camera_Name",
      "Event_Type",
      "Threat_Level",
      "Track_ID",
      "Zone_ID",
      "Suspect_or_Target",
      "Confidence_Pct",
      "Occurrences",
    ];

    const rows = filteredEvents.map(({ event: ev, count, latestTime }) => {
      const isoTime = latestTime ? new Date(latestTime * 1000).toISOString() : "";
      const camName = cameraMap.get(ev.camera_id) || ev.camera_id;
      const threat = getEffectiveThreat(ev);
      const target = ev.explanation?.suspect_name || ev.explanation?.plate || ev.explanation?.rule || "";
      const conf = ev.confidence !== undefined ? Math.round(ev.confidence * 100) : "";

      return [
        csvEscape(latestTime),
        csvEscape(isoTime),
        csvEscape(ev.camera_id),
        csvEscape(camName),
        csvEscape(ev.event_type),
        csvEscape(threat),
        csvEscape(ev.track_id !== undefined ? ev.track_id : ""),
        csvEscape(ev.zone_id || ""),
        csvEscape(target),
        csvEscape(conf),
        csvEscape(count),
      ].join(",");
    });

    const csvData = [headers.map(csvEscape).join(","), ...rows].join("\n");
    const blob = new Blob([csvData], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ibvap_incidents_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const formatTime = (epochSeconds?: number) => {
    if (!epochSeconds) return "Recent";
    const diff = Math.floor(Date.now() / 1000 - epochSeconds);
    if (diff < 5) return "Just now";
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    return new Date(epochSeconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  };

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto w-full space-y-5">
      <PageHeader
        title="Operational Alerts Console"
        subtitle="Watchlist matches, boundary crossing telemetry, and system incident stream"
        icon={<BellIcon className="w-5 h-5" />}
        iconTone={tabCounts.all > 0 ? "signal" : "default"}
        badge={
          tabCounts.all > 0 ? (
            <span className="ui-badge ui-badge-signal">{tabCounts.all} Active</span>
          ) : undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Checkbox
              checked={dedupEnabled}
              onChange={setDedupEnabled}
              label="Debounce Rapid Events"
              size="sm"
            />

            <GlassButtonGroup aria-label="Alert actions" size="sm" material="clear">
              <GlassButtonGroupItem
                type="button"
                onClick={() => {
                  setActionError("");
                  if (activeTab === "anpr") {
                    void refetchAnpr();
                  } else {
                    void refetch();
                  }
                }}
              >
                Refresh
              </GlassButtonGroupItem>

              <GlassButtonGroupSeparator />

              <GlassButtonGroupItem
                type="button"
                onClick={handleExportCSV}
                disabled={activeTab === "anpr" ? anprSightings.length === 0 : filteredEvents.length === 0}
                title="Export filtered alerts to CSV incident report"
              >
                <DownloadIcon className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                <span>Export CSV</span>
              </GlassButtonGroupItem>

              <GlassButtonGroupSeparator />

              <GlassButtonGroupItem
                type="button"
                onClick={() => setSettingsOpen(true)}
                title="Configure C2 Webhook Relay & Sensitivity Parameters"
              >
                <SettingsIcon className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                <span>C2 &amp; Settings</span>
              </GlassButtonGroupItem>
            </GlassButtonGroup>

            <GlassButton
              type="button"
              size="sm"
              material="tinted"
              className="bg-[var(--signal)] text-white"
              onClick={handleClearAll}
              disabled={isClearing || processedEvents.length === 0}
            >
              {isClearing ? "Clearing..." : "Clear Alerts"}
            </GlassButton>
          </div>
        }
      />

      {actionError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-[var(--r-panel)] border border-[var(--signal-border)] bg-[var(--signal-soft)] px-3.5 py-2.5 text-xs text-[var(--signal)]"
        >
          <span className="font-medium">{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError("")}
            className="font-semibold underline underline-offset-2 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {flaggedPlate && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-[var(--r-panel)] border border-[var(--ok-border)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-xs text-[var(--ok)]"
        >
          <span className="font-medium">
            Added plate <span className="font-mono font-bold">{flaggedPlate}</span> to active vehicle watchlist.
          </span>
          <button
            type="button"
            onClick={() => setFlaggedPlate("")}
            className="font-semibold underline underline-offset-2 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Categorized Tabs Bar */}
      <GlassTabBar
        ariaLabel="Alert categories"
        size="md"
        value={activeTab}
        onValueChange={setActiveTab}
        options={[
          {
            value: "all" as const,
            id: "alerts-tab-all",
            controls: "alerts-tabpanel",
            icon: <BellIcon className="w-3.5 h-3.5" />,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <span>All Alerts</span>
                <span className="ui-badge">{tabCounts.all}</span>
              </span>
            ),
          },
          {
            value: "watchlist" as const,
            id: "alerts-tab-watchlist",
            controls: "alerts-tabpanel",
            icon: <CrosshairIcon className="w-3.5 h-3.5" />,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <span>Watchlist Matches</span>
                <span className="ui-badge">{tabCounts.watchlist}</span>
              </span>
            ),
          },
          {
            value: "intrusions" as const,
            id: "alerts-tab-intrusions",
            controls: "alerts-tabpanel",
            icon: <AlertTriangleIcon className="w-3.5 h-3.5" />,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <span>Intrusions</span>
                <span className="ui-badge">{tabCounts.intrusions}</span>
              </span>
            ),
          },
          {
            value: "exits" as const,
            id: "alerts-tab-exits",
            controls: "alerts-tabpanel",
            icon: <ShieldCheckIcon className="w-3.5 h-3.5" />,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <span>Exits</span>
                <span className="ui-badge">{tabCounts.exits}</span>
              </span>
            ),
          },
          {
            value: "anpr" as const,
            id: "alerts-tab-anpr",
            controls: "alerts-tabpanel",
            icon: <VideoIcon className="w-3.5 h-3.5" />,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <span>ANPR Sightings</span>
                <span className="ui-badge">{tabCounts.anpr}</span>
              </span>
            ),
          },
          {
            value: "system" as const,
            id: "alerts-tab-system",
            controls: "alerts-tabpanel",
            icon: <SparkIcon className="w-3.5 h-3.5" />,
            label: (
              <span className="inline-flex items-center gap-1.5">
                <span>System</span>
                <span className="ui-badge">{tabCounts.system}</span>
              </span>
            ),
          },
        ]}
      />

      {/* Filter and Search Bar */}
      <search aria-label="Filter and search alerts" className="ui-panel p-3 flex flex-col md:flex-row md:items-center gap-2.5">
        <div className="flex-1 min-w-[200px]">
          <GlassInput
            size="md"
            type="search"
            aria-label="Search alerts by suspect, track ID, camera, or rule"
            placeholder="Search alerts by suspect, track ID, camera, or rule..."
            value={searchQuery}
            onValueChange={setSearchQuery}
            className="w-full"
          />
        </div>

        <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap shrink-0">
          <select
            value={selectedCamera}
            onChange={(e) => setSelectedCamera(e.target.value)}
            aria-label="Filter by camera feed"
            className="ui-select !h-10 !rounded-full !w-auto min-w-[160px] cursor-pointer"
          >
            <option value="all">All Cameras ({cameras.length})</option>
            {cameras.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name || `Camera ${c.id.slice(0, 8)}`}
              </option>
            ))}
          </select>

          <select
            value={threatFilter}
            onChange={(e) => setThreatFilter(e.target.value)}
            aria-label="Filter by threat priority"
            className="ui-select !h-10 !rounded-full !w-auto min-w-[140px] cursor-pointer"
          >
            <option value="all">All Priorities</option>
            <option value="CRITICAL">Critical Only</option>
            <option value="HIGH">High</option>
            <option value="AMBER">Amber / Medium</option>
            <option value="LOW">Low</option>
          </select>

          <Checkbox
            checked={showAcknowledged}
            onChange={setShowAcknowledged}
            label="Show Acknowledged"
            size="sm"
          />
        </div>
      </search>

      {/* Events or ANPR Sightings List */}
      <div
        role="tabpanel"
        id="alerts-tabpanel"
        aria-labelledby={`alerts-tab-${activeTab}`}
        className="space-y-2.5"
      >
        {activeTab === "anpr" ? (
          anprLoading ? (
            <div className="ui-panel py-16 text-center text-xs text-[var(--ink-muted)] font-medium">
              Loading historical ANPR vehicle sightings...
            </div>
          ) : anprError ? (
            <div className="ui-panel border-[var(--warn-border)] bg-[var(--warn-soft)] p-10 text-center">
              <h2 className="text-sm font-semibold text-[var(--ink-strong)]">ANPR sightings are unavailable</h2>
              <button type="button" onClick={() => void refetchAnpr()} className="ui-btn ui-btn-sm mt-4">
                Try again
              </button>
            </div>
          ) : anprSightings.length === 0 ? (
            <div className="ui-panel py-16 px-4 text-center space-y-2">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--bg-elevated)] text-[var(--ink-muted)]">
                <VideoIcon className="w-5 h-5" />
              </div>
              <h2 className="text-sm font-bold text-[var(--ink-strong)]">No ANPR plate sightings logged yet</h2>
              <p className="text-xs text-[var(--ink-muted)] max-w-sm mx-auto">
                {searchQuery
                  ? `No captured number plates match "${searchQuery}".`
                  : "Vehicle license plate captures from active camera feeds will appear here automatically."}
              </p>
            </div>
          ) : (
            anprSightings.map((s) => {
              const camName = cameraMap.get(s.camera_id) || `Camera ${s.camera_id.slice(0, 8)}`;
              return (
                <div
                  key={s.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-[var(--r-panel)] border border-[var(--line)] bg-[var(--bg-surface)] p-3.5"
                >
                  <div className="flex items-center gap-3.5 flex-wrap min-w-0">
                    <span className="inline-flex items-center rounded-[var(--r-control)] border border-[var(--accent)]/40 bg-[var(--bg-recessed)] px-2.5 py-1 font-mono text-xs font-bold tracking-wider text-[var(--ink-strong)]">
                      {s.plate_text}
                    </span>
                    <span className="ui-badge uppercase">{s.vehicle_class || "vehicle"}</span>
                    <span className="text-xs font-semibold text-[var(--ink-strong)] inline-flex items-center gap-1">
                      <VideoIcon className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                      {camName}
                    </span>
                    <span className="ui-badge">Seen ×{s.sight_count}</span>
                    <span className="text-[11px] font-mono text-[var(--ink-muted)]">
                      OCR {Math.round(s.confidence * 100)}%
                    </span>
                  </div>

                  <div className="flex items-center justify-between sm:justify-end gap-2.5 pt-2 sm:pt-0 border-t sm:border-t-0 border-[var(--line)] shrink-0">
                    <span className="text-xs font-mono text-[var(--ink-muted)] whitespace-nowrap">
                      {formatTime(s.timestamp)}
                    </span>
                    <GlassButton
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={() => void handleFlagPlate(s)}
                      title="Enroll this vehicle plate onto the active security watchlist"
                      icon={<CrosshairIcon className="w-3.5 h-3.5 text-[var(--signal)]" />}
                      iconPosition="start"
                    >
                      Flag Watchlist
                    </GlassButton>
                  </div>
                </div>
              );
            })
          )
        ) : isLoading ? (
          <div className="ui-panel py-16 text-center text-xs text-[var(--ink-muted)] font-medium">
            Loading operational activity feed...
          </div>
        ) : isError ? (
          <div className="ui-panel border-[var(--warn-border)] bg-[var(--warn-soft)] p-10 text-center">
            <h2 className="text-sm font-semibold text-[var(--ink-strong)]">Alerts are unavailable</h2>
            <p className="mx-auto mt-2 max-w-sm text-xs text-[var(--ink)]">
              The activity feed could not be loaded. Your filters are still here.
            </p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="ui-btn-primary mt-4"
            >
              Try again
            </button>
          </div>
        ) : filteredEvents.length === 0 ? (
          <div className="ui-panel p-12 text-center space-y-2">
            <div className="inline-flex h-10 w-10 items-center justify-center rounded-[var(--r-control)] bg-[var(--ok-soft)] text-[var(--ok)] mb-1 border border-[var(--ok-border)]">
              <ShieldCheckIcon className="w-5 h-5" />
            </div>
            <h2 className="text-sm font-semibold text-[var(--ink-strong)]">
              No Matching Events
            </h2>
            <p className="text-xs text-[var(--ink-muted)] max-w-sm mx-auto">
              {activeTab === "all"
                ? "No events match the current view."
                : `No events currently match the selected "${activeTab}" filter.`}
            </p>
          </div>
        ) : (
          filteredEvents.map(({ event: ev, ids, count, latestTime }) => {
            const rawType = (ev.event_type || "").toLowerCase();
            const isWatchlist = rawType.includes("watchlist") || rawType.includes("suspect");
            const isIntrusion = rawType.includes("intrusion");
            const isExit = rawType.includes("exit");
            const isNight = rawType.includes("night");
            const isCritical =
              ev.explanation?.threat_level === "CRITICAL" ||
              ev.explanation?.tier === "RED" ||
              (isWatchlist && ev.confidence && ev.confidence >= 0.70);

            const camName = cameraMap.get(ev.camera_id) || `Camera ${ev.camera_id.slice(0, 8)}`;

            const rowTone = isCritical
              ? "border-[var(--signal-border)] bg-[var(--bg-elevated)]"
              : isIntrusion
              ? "border-[var(--signal-border)] bg-[var(--bg-surface)]"
              : isExit || isNight
              ? "border-[var(--warn-border)] bg-[var(--bg-surface)]"
              : "border-[var(--line)] bg-[var(--bg-surface)]";

            const badgeTone = isCritical || isIntrusion
              ? "ui-badge-signal"
              : isExit || isNight
              ? "ui-badge-warn"
              : "";

            const indicatorTone = isCritical || isIntrusion
              ? "bg-[var(--signal)]"
              : isExit || isNight
              ? "bg-[var(--warn)]"
              : "bg-[var(--ink-subtle)]";

            return (
              <div
                key={ev.id}
                className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-[var(--r-panel)] border p-3.5 transition-colors ${rowTone}`}
              >
                <div className="flex items-start gap-3.5 min-w-0">
                  <div className="mt-1.5 shrink-0">
                    <span className={`inline-block h-2.5 w-2.5 rounded-full ${indicatorTone}`} />
                  </div>

                  {(ev.crop_url || ev.snapshot_url) && (
                    <button
                      type="button"
                      onClick={() => setSelectedEvidenceEvent(ev)}
                      className="ui-optical-well group relative shrink-0 h-12 w-12 cursor-pointer hover:border-[var(--accent)] transition-colors"
                      title="Inspect Forensic Evidence"
                    >
                      <img
                        src={base(ev.crop_url || ev.snapshot_url!)}
                        alt="Evidence thumbnail"
                        className="h-full w-full object-cover"
                      />
                      <div className="absolute inset-0 bg-black/45 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity text-white">
                        <ImageIcon className="w-3.5 h-3.5" />
                      </div>
                    </button>
                  )}

                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`ui-badge ${badgeTone}`}>
                        {(ev.event_type || "incident").replace(/_/g, " ")}
                      </span>

                      {count > 1 && (
                        <span className="ui-badge">
                          ×{count} occurrences
                        </span>
                      )}

                      <span className="text-xs font-semibold text-[var(--ink-strong)] inline-flex items-center gap-1">
                        <VideoIcon className="w-3.5 h-3.5 text-[var(--ink-muted)]" />
                        {camName}
                      </span>

                      {ev.zone_id && (
                        <span className="ui-badge">
                          Zone: {ev.zone_id}
                        </span>
                      )}

                      {ev.track_id !== undefined && (
                        <span className="ui-badge">
                          Track #{ev.track_id}
                        </span>
                      )}
                    </div>

                    <div className="text-xs text-[var(--ink)]">
                      {isWatchlist && ev.explanation?.suspect_name ? (
                        <span className="font-bold text-[var(--signal)] text-[13px]">
                          TARGET IDENTIFIED: [{ev.explanation.suspect_name}]
                        </span>
                      ) : (
                        <span>{ev.explanation?.observed || ev.explanation?.rule || "Perimeter event observed"}</span>
                      )}
                    </div>

                    {ev.explanation && (
                      <div className="flex items-center gap-3 text-[11px] text-[var(--ink-muted)] font-mono">
                        {ev.confidence !== undefined && (
                          <span>Confidence: {Math.round(ev.confidence * 100)}%</span>
                        )}
                        {ev.model_id && <span>Model: {ev.model_id}</span>}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-2.5 pt-2 sm:pt-0 border-t sm:border-t-0 border-[var(--line)] shrink-0">
                  <span className="text-xs font-mono text-[var(--ink-muted)] whitespace-nowrap">
                    {formatTime(latestTime)}
                  </span>

                  {(ev.snapshot_url || ev.crop_url) && (
                    <GlassButton
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={() => setSelectedEvidenceEvent(ev)}
                      title="View forensic snapshots and target crop"
                      icon={<ImageIcon className="w-3.5 h-3.5 text-[var(--accent)]" />}
                      iconPosition="start"
                    >
                      Evidence
                    </GlassButton>
                  )}

                  {ev.acknowledged ? (
                    <span className="ui-badge text-[var(--ok)] border-[var(--ok-border)]">
                      Acknowledged
                    </span>
                  ) : (
                    <GlassButton
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={() => void handleAcknowledge(ids)}
                      title="Acknowledge and persist alert dismissal"
                    >
                      Acknowledge
                    </GlassButton>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <EvidenceModal
        isOpen={Boolean(selectedEvidenceEvent)}
        onClose={() => setSelectedEvidenceEvent(null)}
        event={selectedEvidenceEvent}
        cameraName={selectedEvidenceEvent ? cameraMap.get(selectedEvidenceEvent.camera_id) : undefined}
      />

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}

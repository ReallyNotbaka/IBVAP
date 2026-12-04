import { memo, useState, useEffect, useId, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_ALLOWED_STREAM_PORTS,
  fetchSystemSettings,
  updateSystemSettings,
  testC2Webhook,
  type SystemSettings,
} from "../lib/api";
import { SettingsIcon, SlidersIcon, SparkIcon } from "./Icons";
import { ModalShell } from "./ui/ModalShell";
import { PortAllowlistField } from "./ui/PortAllowlistField";
import { handleTabListKeyDown } from "../lib/a11y";
import {
  getThemePreference,
  setThemePreference,
  subscribeThemeChange,
  type ThemePreference,
} from "../lib/theme";

const SETTINGS_TABS = ["c2", "engine"] as const;

function validateWebhookUrlInput(raw: string, enabled: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return enabled ? "Enter an http:// or https:// webhook URL when relay is active." : null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "Webhook URL must begin with http:// or https://.";
    }
    return null;
  } catch {
    return "Enter a valid http:// or https:// webhook URL.";
  }
}

export interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SettingsModal = memo(function SettingsModal({ isOpen, onClose }: SettingsModalProps) {
  const qc = useQueryClient();
  const tabC2Id = useId();
  const tabEngineId = useId();
  const panelC2Id = useId();
  const panelEngineId = useId();
  const webhookInputId = useId();
  const webhookErrorId = useId();
  const relayActiveId = useId();
  const severitySelectId = useId();
  const confRangeId = useId();
  const loiterRangeId = useId();
  const webhookInputRef = useRef<HTMLInputElement | null>(null);

  const { data: settings } = useQuery({
    queryKey: ["system-settings"],
    queryFn: fetchSystemSettings,
    enabled: isOpen,
  });

  const [activeTab, setActiveTab] = useState<"c2" | "engine">("c2");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const [minSeverity, setMinSeverity] = useState<"ALL" | "HIGH" | "CRITICAL">("HIGH");
  const [confThreshold, setConfThreshold] = useState(0.45);
  const [loiterCooldown, setLoiterCooldown] = useState(10.0);
  const [allowedPorts, setAllowedPorts] = useState<number[]>(DEFAULT_ALLOWED_STREAM_PORTS);
  const [themePref, setThemePref] = useState<ThemePreference>(() => getThemePreference());

  useEffect(() => {
    return subscribeThemeChange((pref) => {
      setThemePref(pref);
    });
  }, []);

  const [testResult, setTestResult] = useState<{
    loading: boolean;
    success?: boolean;
    message?: string;
  } | null>(null);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [saveIsError, setSaveIsError] = useState(false);
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOpen) {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      setSaveStatus(null);
      setSaveIsError(false);
      setWebhookError(null);
      setTestResult(null);
    }
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (settings) {
      setWebhookUrl(settings.c2_webhook_url || "");
      setWebhookEnabled(settings.c2_webhook_enabled);
      setMinSeverity(settings.c2_min_severity);
      setConfThreshold(settings.detection_confidence_threshold);
      setLoiterCooldown(settings.loiter_cooldown_seconds);
      if (settings.allowed_stream_ports) {
        setAllowedPorts(settings.allowed_stream_ports);
      }
    }
  }, [settings]);

  const saveMutation = useMutation({
    mutationFn: (data: Partial<SystemSettings>) => updateSystemSettings(data),
    onSuccess: () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      qc.invalidateQueries({ queryKey: ["system-settings"] });
      setSaveIsError(false);
      setSaveStatus("Settings saved successfully.");
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        setSaveStatus(null);
      }, 2500);
    },
    onError: (err: any) => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      setSaveIsError(true);
      setSaveStatus(`Failed to save: ${err.message}`);
    },
  });

  const handleSave = () => {
    setSaveIsError(false);
    setSaveStatus(null);
    const urlErr = validateWebhookUrlInput(webhookUrl, webhookEnabled);
    if (urlErr) {
      setWebhookError(urlErr);
      setSaveIsError(true);
      setSaveStatus(urlErr);
      setActiveTab("c2");
      requestAnimationFrame(() => webhookInputRef.current?.focus());
      return;
    }
    setWebhookError(null);
    saveMutation.mutate({
      c2_webhook_url: webhookUrl.trim() || null,
      c2_webhook_enabled: webhookEnabled,
      c2_min_severity: minSeverity,
      detection_confidence_threshold: confThreshold,
      loiter_cooldown_seconds: loiterCooldown,
      allowed_stream_ports: allowedPorts,
      ...(settings?.evidence_retention_days !== undefined
        ? { evidence_retention_days: settings.evidence_retention_days }
        : {}),
    });
  };

  const handleTestWebhook = async () => {
    const urlErr = validateWebhookUrlInput(webhookUrl, true);
    if (urlErr) {
      setWebhookError(urlErr);
      setTestResult({ loading: false, success: false, message: urlErr });
      webhookInputRef.current?.focus();
      return;
    }
    setWebhookError(null);
    setTestResult({ loading: true });
    try {
      const res = await testC2Webhook(webhookUrl.trim());
      setTestResult({
        loading: false,
        success: res.success,
        message: res.message,
      });
    } catch (e: any) {
      setTestResult({
        loading: false,
        success: false,
        message: e.message || "Failed to reach webhook.",
      });
    }
  };

  if (!isOpen) return null;

  return (
    <ModalShell
      isOpen={isOpen}
      onClose={onClose}
      title="System & C2 Dispatch Configuration"
      subtitle="Command & Control integrations, alert thresholds, and engine parameters"
      icon={<SettingsIcon className="w-5 h-5" />}
      maxWidth="42rem"
      tabs={
        <div
          role="tablist"
          aria-label="Configuration sections"
          onKeyDown={(e) => handleTabListKeyDown(e, SETTINGS_TABS, activeTab, setActiveTab)}
          className="ui-tabs border-b-0"
        >
          <button
            type="button"
            role="tab"
            id={tabC2Id}
            aria-selected={activeTab === "c2"}
            aria-controls={panelC2Id}
            tabIndex={activeTab === "c2" ? 0 : -1}
            onClick={() => setActiveTab("c2")}
            className={`ui-tab ${activeTab === "c2" ? "active" : ""}`}
          >
            <SparkIcon className="w-3.5 h-3.5 text-[var(--signal)]" />
            <span>C2 Webhook Relay</span>
          </button>

          <button
            type="button"
            role="tab"
            id={tabEngineId}
            aria-selected={activeTab === "engine"}
            aria-controls={panelEngineId}
            tabIndex={activeTab === "engine" ? 0 : -1}
            onClick={() => setActiveTab("engine")}
            className={`ui-tab ${activeTab === "engine" ? "active" : ""}`}
          >
            <SlidersIcon className="w-3.5 h-3.5 text-[var(--accent)]" />
            <span>Detection Parameters</span>
          </button>
        </div>
      }
      footer={
        <>
          <div
            role="status"
            className={`text-xs font-mono ${saveIsError ? "text-[var(--signal)]" : "text-[var(--ok)]"}`}
          >
            {saveStatus || ""}
          </div>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="ui-btn"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saveMutation.isPending}
              className="ui-btn-primary"
            >
              {saveMutation.isPending ? "Saving..." : "Save Settings"}
            </button>
          </div>
        </>
      }
    >
      {activeTab === "c2" ? (
        <div role="tabpanel" id={panelC2Id} aria-labelledby={tabC2Id} className="space-y-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={webhookInputId} className="text-xs font-semibold text-[var(--ink-strong)]">
                C2 Webhook Endpoint
              </label>
              <label htmlFor={relayActiveId} className="flex items-center gap-2 text-xs text-[var(--ink-muted)] cursor-pointer select-none">
                <input
                  id={relayActiveId}
                  type="checkbox"
                  checked={webhookEnabled}
                  onChange={(e) => {
                    setWebhookEnabled(e.target.checked);
                    if (!e.target.checked) setWebhookError(null);
                  }}
                  className="h-3.5 w-3.5 cursor-pointer"
                />
                <span>Relay Active</span>
              </label>
            </div>
            <input
              ref={webhookInputRef}
              id={webhookInputId}
              type="url"
              value={webhookUrl}
              onChange={(e) => {
                setWebhookUrl(e.target.value);
                if (webhookError) setWebhookError(null);
                setTestResult(null);
                setSaveStatus(null);
              }}
              onBlur={() => {
                const err = validateWebhookUrlInput(webhookUrl, webhookEnabled);
                setWebhookError(err);
              }}
              aria-invalid={webhookError ? "true" : "false"}
              aria-describedby={webhookError ? webhookErrorId : undefined}
              placeholder="https://discord.com/api/webhooks/... or https://c2.defense.gov/api/v1/alerts"
              className="ui-input font-mono"
            />
            {webhookError && (
              <p id={webhookErrorId} role="alert" className="text-[11px] font-medium text-[var(--signal)]">
                {webhookError}
              </p>
            )}
            <p className="text-[11px] text-[var(--ink-muted)]">
              Dispatches JSON incident notifications with forensic snapshot links directly to command centers.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor={severitySelectId} className="text-xs font-semibold text-[var(--ink-strong)]">
                Minimum Dispatch Severity
              </label>
              <select
                id={severitySelectId}
                value={minSeverity}
                onChange={(e) => setMinSeverity(e.target.value as any)}
                className="ui-select w-full cursor-pointer"
              >
                <option value="CRITICAL">CRITICAL ONLY (Watchlist Matches)</option>
                <option value="HIGH">HIGH & CRITICAL (Intrusions + Watchlist)</option>
                <option value="ALL">ALL INCIDENTS (Including Loitering)</option>
              </select>
            </div>

            <div className="flex flex-col justify-end">
              <button
                type="button"
                onClick={handleTestWebhook}
                disabled={testResult?.loading || !webhookUrl}
                className="ui-btn w-full"
              >
                {testResult?.loading ? "Sending Test Ping..." : "Send Test Dispatch Ping"}
              </button>
            </div>
          </div>

          {testResult && (
            <div
              role="status"
              className={`rounded-[var(--r-control)] border p-3 text-xs font-mono ${
                testResult.success
                  ? "bg-[var(--ok-soft)] border-[var(--ok-border)] text-[var(--ok)]"
                  : "bg-[var(--signal-soft)] border-[var(--signal-border)] text-[var(--signal)]"
              }`}
            >
              {testResult.success ? "✓ " : "✗ "}
              {testResult.message}
            </div>
          )}
        </div>
      ) : (
        <div role="tabpanel" id={panelEngineId} aria-labelledby={tabEngineId} className="space-y-5">
          <div className="ui-panel p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-[var(--ink-strong)]">Interface Color Scheme</div>
              <p className="text-[11px] text-[var(--ink-muted)]">
                Match your OS appearance or override light/dark mode across tabs.
              </p>
            </div>
            <div role="group" aria-label="Color scheme preference" className="ui-segment">
              {(["system", "light", "dark"] as const).map((opt) => (
                <button
                  key={opt}
                  type="button"
                  data-testid={`theme-pref-${opt}`}
                  aria-pressed={themePref === opt}
                  onClick={() => setThemePreference(opt)}
                  className={`ui-segment-btn capitalize ${themePref === opt ? "active" : ""}`}
                >
                  {opt}
                </button>
              ))}
            </div>
          </div>

          <div className="ui-panel p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor={confRangeId} className="font-semibold text-[var(--ink-strong)]">
                Object Detection Confidence
              </label>
              <span className="font-mono font-bold text-[var(--accent)]">
                {Math.round(confThreshold * 100)}%
              </span>
            </div>
            <input
              id={confRangeId}
              type="range"
              min="0.2"
              max="0.85"
              step="0.05"
              value={confThreshold}
              onChange={(e) => setConfThreshold(parseFloat(e.target.value))}
              className="w-full cursor-pointer"
            />
            <p className="text-[11px] text-[var(--ink-muted)]">
              Lower values increase sensitivity on distant intruders; higher values reduce false alarms.
            </p>
          </div>

          <div className="ui-panel p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor={loiterRangeId} className="font-semibold text-[var(--ink-strong)]">
                Loitering Cooldown Window
              </label>
              <span className="font-mono font-bold text-[var(--accent)]">
                {loiterCooldown}s
              </span>
            </div>
            <input
              id={loiterRangeId}
              type="range"
              min="5"
              max="60"
              step="5"
              value={loiterCooldown}
              onChange={(e) => setLoiterCooldown(parseFloat(e.target.value))}
              className="w-full cursor-pointer"
            />
            <p className="text-[11px] text-[var(--ink-muted)]">
              Minimum stationary dwelling duration in seconds before triggering suspicious loitering alarms.
            </p>
          </div>

          <PortAllowlistField
            ports={allowedPorts}
            defaultPorts={settings?.default_allowed_stream_ports ?? DEFAULT_ALLOWED_STREAM_PORTS}
            onChangePorts={async (next) => {
              const res = await updateSystemSettings({ allowed_stream_ports: next });
              setAllowedPorts(res.settings.allowed_stream_ports ?? next);
              qc.setQueryData<SystemSettings | undefined>(["system-settings"], (prev) => ({
                ...(prev ?? res.settings),
                ...res.settings,
              }));
              await qc.invalidateQueries({ queryKey: ["system-settings"] });
            }}
          />
        </div>
      )}
    </ModalShell>
  );
});

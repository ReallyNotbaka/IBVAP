import { memo, useState, useEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  fetchSystemSettings,
  updateSystemSettings,
  testC2Webhook,
  type SystemSettings,
} from "../lib/api";
import { SettingsIcon, SlidersIcon, SparkIcon } from "./Icons";
import { ModalShell } from "./ui/ModalShell";

export interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SettingsModal = memo(function SettingsModal({ isOpen, onClose }: SettingsModalProps) {
  const qc = useQueryClient();
  const { data: settings } = useQuery({
    queryKey: ["system-settings"],
    queryFn: fetchSystemSettings,
    enabled: isOpen,
  });

  const [activeTab, setActiveTab] = useState<"c2" | "engine">("c2");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [minSeverity, setMinSeverity] = useState<"ALL" | "HIGH" | "CRITICAL">("HIGH");
  const [confThreshold, setConfThreshold] = useState(0.45);
  const [loiterCooldown, setLoiterCooldown] = useState(10.0);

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
    saveMutation.mutate({
      c2_webhook_url: webhookUrl.trim() || null,
      c2_webhook_enabled: webhookEnabled,
      c2_min_severity: minSeverity,
      detection_confidence_threshold: confThreshold,
      loiter_cooldown_seconds: loiterCooldown,
      ...(settings?.evidence_retention_days !== undefined
        ? { evidence_retention_days: settings.evidence_retention_days }
        : {}),
    });
  };

  const handleTestWebhook = async () => {
    if (!webhookUrl) {
      setTestResult({ loading: false, success: false, message: "Enter a webhook URL first." });
      return;
    }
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
        <div className="ui-tabs border-b-0">
          <button
            type="button"
            onClick={() => setActiveTab("c2")}
            className={`ui-tab ${activeTab === "c2" ? "active" : ""}`}
          >
            <SparkIcon className="w-3.5 h-3.5 text-[var(--signal)]" />
            <span>C2 Webhook Relay</span>
          </button>

          <button
            type="button"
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
          <div className={`text-xs font-mono ${saveIsError ? "text-[var(--signal)]" : "text-[var(--ok)]"}`}>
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
        <div className="space-y-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold text-[var(--ink-strong)]">
                C2 Webhook Endpoint
              </label>
              <label className="flex items-center gap-2 text-xs text-[var(--ink-muted)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={webhookEnabled}
                  onChange={(e) => setWebhookEnabled(e.target.checked)}
                  className="h-3.5 w-3.5 cursor-pointer"
                />
                <span>Relay Active</span>
              </label>
            </div>
            <input
              type="text"
              value={webhookUrl}
              onChange={(e) => {
                setWebhookUrl(e.target.value);
                setTestResult(null);
                setSaveStatus(null);
              }}
              placeholder="https://discord.com/api/webhooks/... or https://c2.defense.gov/api/v1/alerts"
              className="ui-input font-mono"
            />
            <p className="text-[11px] text-[var(--ink-muted)]">
              Dispatches JSON incident notifications with forensic snapshot links directly to command centers.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-[var(--ink-strong)]">
                Minimum Dispatch Severity
              </label>
              <select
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
        <div className="space-y-5">
          <div className="ui-panel p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--ink-strong)]">Object Detection Confidence</span>
              <span className="font-mono font-bold text-[var(--accent)]">
                {Math.round(confThreshold * 100)}%
              </span>
            </div>
            <input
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
              <span className="font-semibold text-[var(--ink-strong)]">Loitering Cooldown Window</span>
              <span className="font-mono font-bold text-[var(--accent)]">
                {loiterCooldown}s
              </span>
            </div>
            <input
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
        </div>
      )}
    </ModalShell>
  );
});

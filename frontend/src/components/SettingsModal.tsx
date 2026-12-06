import { memo, useState, useEffect, useId, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { GlassButton, GlassButtonGroup, GlassButtonGroupItem } from "@/components/liquid-glass";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { Switch } from "@/components/liquid-glass/controls/Switch";
import { RangeSlider } from "@/components/liquid-glass/controls/RangeSlider";
import { toast } from "@/components/liquid-glass/glass-toast";
import {
  DEFAULT_ALLOWED_STREAM_PORTS,
  fetchSystemSettings,
  updateSystemSettings,
  testC2Webhook,
  type SystemSettings,
} from "../lib/api";
import { SettingsIcon, SlidersIcon, SparkIcon } from "./Icons";
import { ModalShell } from "./ui/ModalShell";
import { GlassTabBar } from "./ui/GlassTabBar";
import { PortAllowlistField } from "./ui/PortAllowlistField";
import {
  getThemePreference,
  resolveIsDark,
  setThemePreference,
  subscribeThemeChange,
  type ThemePreference,
} from "../lib/theme";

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
  const [isDark, setIsDark] = useState<boolean>(() => resolveIsDark(getThemePreference()));

  useEffect(() => {
    return subscribeThemeChange((pref, nextDark) => {
      setThemePref(pref);
      setIsDark(nextDark);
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
      toast.success("Settings saved");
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
      requestAnimationFrame(() => document.getElementById(webhookInputId)?.focus());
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
      document.getElementById(webhookInputId)?.focus();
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
        <GlassTabBar
          ariaLabel="Configuration sections"
          size="md"
          value={activeTab}
          onValueChange={setActiveTab}
          options={[
            {
              value: "c2" as const,
              id: tabC2Id,
              controls: panelC2Id,
              icon: <SparkIcon className="w-3.5 h-3.5 text-[var(--signal)]" />,
              label: "C2 Webhook Relay",
            },
            {
              value: "engine" as const,
              id: tabEngineId,
              controls: panelEngineId,
              icon: <SlidersIcon className="w-3.5 h-3.5 text-[var(--accent)]" />,
              label: "Detection Parameters",
            },
          ]}
        />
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
            <GlassButton type="button" size="md" material="clear" onClick={onClose}>
              Cancel
            </GlassButton>
            <GlassButton
              type="button"
              size="md"
              material="tinted"
              className="bg-[var(--accent)] text-white"
              onClick={handleSave}
              disabled={saveMutation.isPending}
            >
              {saveMutation.isPending ? "Saving..." : "Save Settings"}
            </GlassButton>
          </div>
        </>
      }
    >
      {activeTab === "c2" ? (
        <div role="tabpanel" id={panelC2Id} aria-labelledby={tabC2Id} className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={webhookInputId} className="text-xs font-semibold text-[var(--ink-strong)]">
                C2 Webhook Endpoint
              </label>
              <Switch
                checked={webhookEnabled}
                onChange={(next) => {
                  setWebhookEnabled(next);
                  if (!next) setWebhookError(null);
                }}
                label="Relay Active"
                size="sm"
                labelSide="left"
                color={isDark ? "#3898ff" : "#0077ed"}
                theme={isDark ? "dark" : "light"}
              />
            </div>
            <GlassInput
              id={webhookInputId}
              size="md"
              type="url"
              value={webhookUrl}
              onValueChange={(next) => {
                setWebhookUrl(next);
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
              className="w-full font-mono"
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

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-end">
            <GlassSelect
              label="Minimum Dispatch Severity"
              value={minSeverity}
              onValueChange={(v) => {
                if (v) setMinSeverity(v as "ALL" | "HIGH" | "CRITICAL");
              }}
              className="w-full"
              options={[
                { value: "CRITICAL", label: "CRITICAL ONLY (Watchlist Matches)" },
                { value: "HIGH", label: "HIGH & CRITICAL (Intrusions + Watchlist)" },
                { value: "ALL", label: "ALL INCIDENTS (Including Loitering)" },
              ]}
            />

            <GlassButton
              type="button"
              size="lg"
              material="clear"
              onClick={handleTestWebhook}
              disabled={testResult?.loading || !webhookUrl}
              className="w-full"
            >
              {testResult?.loading ? "Sending Test Ping..." : "Send Test Dispatch Ping"}
            </GlassButton>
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
        <div role="tabpanel" id={panelEngineId} aria-labelledby={tabEngineId} className="space-y-4">
          <div className="ui-panel p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-[var(--ink-strong)]">Interface Color Scheme</div>
              <p className="text-[11px] text-[var(--ink-muted)]">
                Match your OS appearance or override light/dark mode across tabs.
              </p>
            </div>
            <GlassButtonGroup aria-label="Color scheme preference" size="sm" material="clear">
              {(["system", "light", "dark"] as const).map((opt) => (
                <GlassButtonGroupItem
                  key={opt}
                  type="button"
                  data-testid={`theme-pref-${opt}`}
                  aria-pressed={themePref === opt}
                  onClick={() => setThemePreference(opt)}
                  className={`capitalize ${
                    themePref === opt ? "bg-[var(--accent)] text-white font-semibold" : ""
                  }`}
                >
                  {opt}
                </GlassButtonGroupItem>
              ))}
            </GlassButtonGroup>
          </div>

          <div className="ui-panel p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--ink-strong)]">Object Detection Confidence</span>
              <span className="font-mono font-bold text-[var(--accent)]">
                {Math.round(confThreshold * 100)}%
              </span>
            </div>
            <RangeSlider
              label=""
              min={0.2}
              max={0.85}
              step={0.05}
              value={confThreshold}
              onChange={setConfThreshold}
              showValue={false}
              size="md"
              color={isDark ? "#3898ff" : "#0077ed"}
              theme={isDark ? "dark" : "light"}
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
            <RangeSlider
              label=""
              min={5}
              max={60}
              step={5}
              value={loiterCooldown}
              onChange={setLoiterCooldown}
              showValue={false}
              size="md"
              color={isDark ? "#3898ff" : "#0077ed"}
              theme={isDark ? "dark" : "light"}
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

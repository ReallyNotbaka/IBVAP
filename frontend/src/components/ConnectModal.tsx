import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { testCamera, createCamera } from "../lib/api";
import { useQueryClient } from "@tanstack/react-query";
import {
  CheckCircleIcon,
  AlertTriangleIcon,
  CameraIcon,
} from "./Icons";
import { ModalShell } from "./ui/ModalShell";

function isFootagePath(value: string): boolean {
  const clean = value.trim().replace(/^["']|["']$/g, "").trim();
  if (/^(https?|rtsps?|mjpeg|hls|whip|synthetic):\/\//i.test(clean)) return false;
  return (
    clean.startsWith("file://") ||
    /^[a-zA-Z]:[/\\]/.test(clean) ||
    (!clean.includes("://") && !/^(?:\d{1,3}\.){3}\d{1,3}/.test(clean) && /\.(mp4|mov|avi|mkv|webm)$/i.test(clean))
  );
}

export type PresetType = "droidcam" | "ipwebcam" | "rtsp" | "custom";

function extractHostAndPort(rawAddr: string, fallbackPort: string): { host: string; port: string } {
  let host = rawAddr.trim();
  let port = fallbackPort.trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end !== -1) {
      const rest = host.slice(end + 1);
      if (rest.startsWith(":")) {
        port = rest.slice(1).replace(/\D/g, "");
      }
      host = host.slice(0, end + 1);
    }
  } else if (host.includes(":")) {
    const parts = host.split(":");
    const h = parts[0];
    const p = parts[1];
    if (parts.length === 2 && h !== undefined && p !== undefined && /^\d+$/.test(p)) {
      host = h;
      port = p;
    }
  }
  return { host, port };
}

export const ConnectModal = memo(function ConnectModal() {
  const nav = useNavigate();
  const loc = useLocation();
  const qc = useQueryClient();
  const open = loc.pathname === "/connect/phone";

  const [preset, setPreset] = useState<PresetType>("droidcam");
  const [address, setAddress] = useState("");
  const [port, setPort] = useState("4747");
  const [protocol, setProtocol] = useState("http");
  const [streamPath, setStreamPath] = useState("video");
  const [temporary, setTemporary] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showAuth, setShowAuth] = useState(false);
  const [result, setResult] = useState<null | {
    result: string;
    reason_code?: string;
    safe_message: string;
    stages: { name: string; status: string }[];
    probe?: { width: number; height: number; fps: number | null; codec: string; preview_b64?: string | null };
  }>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
      setSaving(false);
      setSaveError("");
      setResult(null);
      setStep(1);
    }
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open]);

  // Apply template defaults without locking or resetting user-entered custom parameters
  const applyPreset = useCallback((targetPreset: PresetType) => {
    setPreset(targetPreset);
    setResult(null);
    setSaveError("");

    if (targetPreset === "droidcam") {
      setProtocol("http");
      setPort("4747");
      setStreamPath("video");
    } else if (targetPreset === "ipwebcam") {
      setProtocol("http");
      setPort("8080");
      setStreamPath("video");
    } else if (targetPreset === "rtsp") {
      setProtocol("rtsp");
      setPort("554");
      setStreamPath("stream1");
    } else if (targetPreset === "custom") {
      if (!protocol) setProtocol("http");
      if (!port) setPort("8000");
    }
  }, [protocol, port]);

  // Intelligent URL / IP parser that extracts custom ports and protocols freely
  const handleAddressChange = useCallback((raw: string) => {
    const trimmed = raw.trim().replace(/^["']|["']$/g, "").trim();
    if (isFootagePath(trimmed)) {
      setAddress(trimmed);
      setProtocol("file");
      setPort("");
      setStreamPath("");
      return;
    }

    if (protocol === "file") {
      setProtocol("http");
      setPort("4747");
      setStreamPath("video");
    }

    // Parse full URLs or explicit host:port[/path], skipping partial numeric IPs
    // (WHATWG new URL coerces shorthand "192.168" -> "192.0.0.168").
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
    const hasExplicitTarget =
      hasScheme ||
      trimmed.includes("@") ||
      trimmed.includes("/") ||
      /^(?:\[[^\]]+\]|[a-zA-Z0-9.-]+):\d+(?:\/.*)?$/.test(trimmed);

    if (hasExplicitTarget) {
      const candidate = hasScheme
        ? trimmed
        : (protocol === "rtsp" ? "rtsp://" : "http://") + trimmed;

      const withoutScheme = candidate.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
      const authority = withoutScheme.split("/")[0] || "";
      const hostPortPart = authority.includes("@")
        ? authority.split("@").slice(1).join("@")
        : authority;
      const rawHost = hostPortPart.startsWith("[")
        ? hostPortPart
        : (hostPortPart.split(":")[0] ?? "");

      if (!/^\d+(?:\.\d+){0,2}$/.test(rawHost)) {
        try {
          const parsed = new URL(candidate);
          if (parsed.username) {
            setUsername(decodeURIComponent(parsed.username));
            setShowAuth(true);
          }
          if (parsed.password) {
            setPassword(decodeURIComponent(parsed.password));
            setShowAuth(true);
          }
          if (parsed.hostname) {
            setAddress(parsed.hostname);
            if (parsed.port) {
              setPort(parsed.port);
              setPreset("custom");
            }
            if (hasScheme && parsed.protocol) {
              const proto = parsed.protocol.replace(":", "").toLowerCase();
              if (["http", "https", "rtsp", "rtsps"].includes(proto)) {
                setProtocol(proto);
              }
            }
            const p = parsed.pathname.replace(/^\/+/, "");
            if (p) {
              setStreamPath(p);
            }
            return;
          }
        } catch {
          // Fallback: standard plain input
        }
      }
    }
    setAddress(trimmed);
  }, [protocol]);

  // Free custom port input handler
  const handlePortChange = useCallback((val: string) => {
    const clean = val.replace(/\D/g, "");
    setPort(clean);
    setPreset("custom");
  }, []);

  // Quick port shortcut chip
  const handleSelectQuickPort = useCallback((p: string) => {
    setPort(p);
    setPreset("custom");
  }, []);

  // Real-time live endpoint preview
  const liveEndpoint = useMemo(() => {
    const cleanAddr = address.trim().replace(/^["']|["']$/g, "").trim();
    if (!cleanAddr) return "";
    if (isFootagePath(cleanAddr)) return cleanAddr;
    const { host, port: extractedPort } = extractHostAndPort(cleanAddr, port);
    const cleanProto = protocol.trim() || "http";
    const cleanPath = streamPath.trim().replace(/^\/+/, "");
    const portSection = extractedPort ? `:${extractedPort}` : "";
    const pathSection = cleanPath ? `/${cleanPath}` : "";
    return `${cleanProto}://${host}${portSection}${pathSection}`;
  }, [address, protocol, port, streamPath]);

  const doTest = useCallback(async () => {
    const cleanAddress = address.trim().replace(/^["']|["']$/g, "").trim();
    const isFile = isFootagePath(cleanAddress);

    let endpoint = "";
    if (isFile) {
      endpoint = cleanAddress;
    } else {
      if (!cleanAddress) {
        setResult({ result: "error", safe_message: "Enter the camera host IP address before testing.", stages: [] });
        setStep(1);
        return;
      }

      const cleanPort = port.trim() || (protocol === "rtsp" ? "554" : "8080");
      const { host, port: finalPort } = extractHostAndPort(cleanAddress, cleanPort);
      const cleanProtocol = protocol.trim() || "http";
      const cleanPath = streamPath.trim().replace(/^\/+/, "");

      endpoint = `${cleanProtocol}://${host}:${finalPort}${cleanPath ? `/${cleanPath}` : ""}`;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setResult(null);
    setSaveError("");
    setLoading(true);
    setStep(3);
    try {
      const data = await testCamera({
        endpoint,
        ...(isFile ? { protocol: "file" } : {}),
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        site_cidr_allowlist: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"],
        signal: ctrl.signal,
      });
      setResult(data);
      if (data.result === "ok") setStep(4);
    } catch (e) {
      if (ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) {
        return;
      }
      setResult({ result: "error", safe_message: String(e), stages: [] });
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setLoading(false);
    }
  }, [address, port, protocol, streamPath, username, password]);

  const doSave = useCallback(async () => {
    const cleanAddress = address.trim().replace(/^["']|["']$/g, "").trim();
    const isFile = isFootagePath(cleanAddress);

    let endpoint = "";
    let cameraName = "";
    let cleanProtocol = protocol.trim();
    let sourceType: "smartphone_ip_webcam" | "ip_camera" | "video_footage" = "ip_camera";

    if (isFile) {
      endpoint = cleanAddress;
      const fileName = cleanAddress.split(/[/\\]/).pop() || cleanAddress;
      cameraName = `Footage (${fileName})`;
      cleanProtocol = "file";
      sourceType = "video_footage";
    } else {
      if (!cleanAddress) {
        setSaveError("Enter the camera IP address before saving.");
        return;
      }

      const cleanPort = port.trim() || (protocol === "rtsp" ? "554" : "8080");
      const { host, port: finalPort } = extractHostAndPort(cleanAddress, cleanPort);
      cleanProtocol = cleanProtocol || (finalPort === "554" ? "rtsp" : "http");
      const cleanPath = streamPath.trim().replace(/^\/+/, "");

      endpoint = `${cleanProtocol}://${host}:${finalPort}${cleanPath ? `/${cleanPath}` : ""}`;
      const isPhone = cleanProtocol.startsWith("http") && (finalPort === "4747" || finalPort === "8080" || cleanPath.toLowerCase().includes("video"));
      cameraName = isPhone ? `Camera (${host})` : `${cleanProtocol.toUpperCase()} (${host}:${finalPort})`;
      sourceType = isPhone ? "smartphone_ip_webcam" : "ip_camera";
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setSaving(true);
    setSaveError("");
    try {
      await createCamera({
        endpoint,
        site_id: "00000000-0000-0000-0000-000000000001",
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        site_cidr_allowlist: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"],
        name: cameraName,
        source_type: sourceType,
        protocol: cleanProtocol as string,
        temporary,
        signal: ctrl.signal,
      });
      await qc.invalidateQueries({ queryKey: ["cameras"] });
      setStep(1);
      setResult(null);
      setAddress("");
      setPort("4747");
      setProtocol("http");
      setStreamPath("video");
      setTemporary(false);
      nav("/");
    } catch (err) {
      if (ctrl.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      setSaveError("The camera could not be added. Check the connection and try again.");
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setSaving(false);
    }
  }, [address, port, protocol, streamPath, username, password, temporary, qc, nav]);

  const handleClose = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    nav("/");
  }, [nav]);
  const handleToggleAuth = useCallback(() => setShowAuth((v) => !v), []);
  const handleBackToForm = useCallback(() => setStep(1), []);

  if (!open) return null;

  return (
    <ModalShell
      isOpen={open}
      onClose={handleClose}
      title="Connect Camera Source"
      subtitle="Stream phone IP webcam, RTSP CCTV, or custom network feed"
      icon={<CameraIcon className="w-5 h-5" />}
      iconTone="accent"
      maxWidth="34rem"
    >
      {step === 1 && (
        <div className="space-y-4">
          {/* Quick Profile Template Bar */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-semibold text-[var(--ink-strong)]">
                Profile Preset
              </span>
              <span className="text-[11px] font-mono text-[var(--accent)]">
                {preset === "droidcam" && "Port 4747 · /video"}
                {preset === "ipwebcam" && "Port 8080 · /video"}
                {preset === "rtsp" && "Port 554 · /stream1"}
                {preset === "custom" && "Custom Port Enabled"}
              </span>
            </div>
            <div className="ui-segment grid grid-cols-2 sm:grid-cols-4 w-full">
              <button
                type="button"
                onClick={() => applyPreset("droidcam")}
                className={`ui-segment-btn ${preset === "droidcam" ? "active" : ""}`}
              >
                DroidCam
              </button>
              <button
                type="button"
                onClick={() => applyPreset("ipwebcam")}
                className={`ui-segment-btn ${preset === "ipwebcam" ? "active" : ""}`}
              >
                IP Webcam
              </button>
              <button
                type="button"
                onClick={() => applyPreset("rtsp")}
                className={`ui-segment-btn ${preset === "rtsp" ? "active" : ""}`}
              >
                RTSP CCTV
              </button>
              <button
                type="button"
                onClick={() => applyPreset("custom")}
                className={`ui-segment-btn ${preset === "custom" ? "active" : ""}`}
              >
                Custom Port
              </button>
            </div>
          </div>

          {/* IP / Host Input */}
          <div>
            <label className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
              Host or IP Address
            </label>
            <input
              value={address}
              onChange={(e) => handleAddressChange(e.target.value)}
              placeholder="e.g. 192.168.1.50 or 10.106.31.201:8000"
              data-testid="stream-url"
              autoFocus
              className="ui-input font-mono"
            />
            <p className="mt-1 text-[11px] text-[var(--ink-muted)]">
              Tip: Paste full URLs or enter <span className="font-mono text-[var(--ink-strong)]">IP:PORT</span> directly.
            </p>
          </div>

          {/* Protocol, Port & Path Form Fields */}
          <div className="space-y-2.5">
            <div className="grid grid-cols-12 gap-2.5">
              <div className="col-span-4">
                <label className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                  Protocol
                </label>
                <select
                  value={protocol}
                  onChange={(e) => {
                    setProtocol(e.target.value);
                    setPreset("custom");
                  }}
                  data-testid="camera-protocol"
                  className="ui-select w-full cursor-pointer"
                >
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS</option>
                  <option value="rtsp">RTSP</option>
                  <option value="rtsps">RTSPS</option>
                </select>
              </div>

              <div className="col-span-4">
                <label className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                  Port
                </label>
                <input
                  value={port}
                  onChange={(e) => handlePortChange(e.target.value)}
                  placeholder="4747"
                  inputMode="numeric"
                  maxLength={5}
                  data-testid="camera-port"
                  className="ui-input font-mono"
                />
              </div>

              <div className="col-span-4">
                <label className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                  Path / Route
                </label>
                <input
                  value={streamPath}
                  onChange={(e) => {
                    setStreamPath(e.target.value);
                    setPreset("custom");
                  }}
                  placeholder="video"
                  data-testid="camera-path"
                  className="ui-input font-mono"
                />
              </div>
            </div>

            {/* Quick Port Shortcuts */}
            <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
              <span className="text-[11px] text-[var(--ink-muted)] font-mono">Quick Ports:</span>
              {(["4747", "8080", "554", "8000", "8554", "9000"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => handleSelectQuickPort(p)}
                  className={`px-2 py-0.5 rounded-[var(--r-badge)] text-[11px] font-mono border transition-colors cursor-pointer ${
                    port === p
                      ? "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)] font-semibold"
                      : "bg-[var(--bg-recessed)] text-[var(--ink-muted)] border-[var(--line)] hover:text-[var(--ink-strong)] hover:border-[var(--line-strong)]"
                  }`}
                >
                  :{p}
                </button>
              ))}
            </div>
          </div>

          {/* Target Live Stream Preview Box */}
          <div className="ui-well p-3">
            <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)] font-mono mb-1">
              <span>Target Endpoint Preview</span>
              <span className={address.trim() ? "text-[var(--ok)] font-semibold" : "text-[var(--ink-subtle)]"}>
                {address.trim() ? "VALID SYNTAX" : "AWAITING HOST"}
              </span>
            </div>
            <div className="font-mono text-xs text-[var(--ink-strong)] break-all select-all">
              {liveEndpoint || (
                <span className="text-[var(--ink-subtle)] italic">
                  {protocol || "http"}://&lt;host&gt;:{port || "4747"}/{streamPath || "video"}
                </span>
              )}
            </div>
          </div>

          {/* Inline Options Row: Auth Toggle + Save Checkbox */}
          <div className="pt-1 flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={handleToggleAuth}
              data-testid="toggle-auth"
              aria-expanded={showAuth}
              className="font-semibold text-[var(--ink-muted)] hover:text-[var(--ink-strong)] transition-colors cursor-pointer inline-flex items-center gap-1"
            >
              <span>{showAuth ? "− Hide credentials" : "+ Add credentials (auth)"}</span>
            </button>

            <label className="inline-flex items-center gap-2 text-[var(--ink)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={!temporary}
                onChange={(e) => setTemporary(!e.target.checked)}
                className="h-3.5 w-3.5 cursor-pointer"
              />
              <span className="text-xs font-medium">Save camera</span>
            </label>
          </div>

          {showAuth && (
            <div className="ui-well grid grid-cols-2 gap-2.5 p-3">
              <div>
                <label className="block text-[11px] font-semibold text-[var(--ink-muted)] mb-1">Username</label>
                <input
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin"
                  data-testid="username"
                  className="ui-input"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[var(--ink-muted)] mb-1">Password</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="password"
                  className="ui-input"
                />
              </div>
            </div>
          )}

          {/* Modal Actions */}
          <div className="pt-3 flex items-center justify-end gap-2 border-t border-[var(--line)]">
            <button
              type="button"
              onClick={handleClose}
              className="ui-btn"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={doTest}
              disabled={!address.trim() || loading}
              data-testid="test-connection"
              className="ui-btn-primary"
            >
              {loading ? "Testing..." : "Test connection"}
            </button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="space-y-3">
          <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
            Validating Connection
          </h3>
          <div className="ui-panel divide-y divide-[var(--line)]">
            {(result?.stages ?? [{ name: "Validating address", status: "running" }]).map((s) => (
              <div key={s.name} className="flex items-center justify-between text-xs px-3.5 py-2.5">
                <span className="text-[var(--ink-strong)]">{s.name}</span>
                <span
                  className={
                    s.status === "ok"
                      ? "text-[var(--ok)] font-semibold inline-flex items-center gap-1"
                      : s.status === "failed"
                      ? "text-[var(--signal)] font-semibold inline-flex items-center gap-1"
                      : "text-[var(--ink-muted)] font-mono"
                  }
                >
                  {s.status === "ok" ? (
                    <>
                      <CheckCircleIcon className="w-3.5 h-3.5" />
                      <span>Ready</span>
                    </>
                  ) : s.status === "failed" ? (
                    <>
                      <AlertTriangleIcon className="w-3.5 h-3.5" />
                      <span>Failed</span>
                    </>
                  ) : (
                    s.status
                  )}
                </span>
              </div>
            ))}
          </div>
          {result && (
            <div
              data-testid="test-result"
              className={`rounded-[var(--r-control)] border p-3 text-xs flex items-start gap-2.5 ${
                result.result === "ok"
                  ? "bg-[var(--ok-soft)] border-[var(--ok-border)] text-[var(--ok)]"
                  : "bg-[var(--warn-soft)] border-[var(--warn-border)] text-[var(--warn)]"
              }`}
            >
              {result.result === "ok" ? (
                <CheckCircleIcon className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangleIcon className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <div>
                <span className="font-semibold">{result.safe_message}</span>
                {result.reason_code && <span className="ml-1.5 opacity-80 font-mono">({result.reason_code})</span>}
              </div>
            </div>
          )}
          {result && result.result !== "ok" && (
            <div className="pt-2 flex justify-end gap-2 border-t border-[var(--line)]">
              <button type="button" onClick={handleBackToForm} className="ui-btn">
                Edit connection
              </button>
            </div>
          )}
        </div>
      )}

      {step === 4 && result?.probe && (
        <div className="space-y-3">
          <div
            data-testid="test-result"
            className="rounded-[var(--r-control)] border border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)] p-2.5 text-xs flex items-center gap-2"
          >
            <CheckCircleIcon className="w-4 h-4 shrink-0" />
            <span className="font-semibold">{result.safe_message}</span>
          </div>
          <div className="ui-optical-well p-2.5">
            {result.probe.preview_b64 ? (
              <img src={result.probe.preview_b64} alt="Preview" className="max-h-56 w-full object-contain rounded-[var(--r-control)] bg-black" />
            ) : (
              <div className="flex h-36 w-full items-center justify-center rounded-[var(--r-control)] bg-black/80 px-4 text-center text-xs font-mono text-[#a1aeaa]">
                Server verified stream metadata. Live preview will open in the cockpit.
              </div>
            )}
            <div className="grid grid-cols-3 gap-2 text-[11px] text-[#dae1de] mt-2 pt-2 border-t border-[#283237] font-mono">
              <span>Codec: {result.probe.codec}</span>
              <span>Res: {result.probe.width}×{result.probe.height}</span>
              <span>FPS: {result.probe.fps ?? "Live"}</span>
            </div>
          </div>
          <div className="pt-2 flex justify-end gap-2 border-t border-[var(--line)]">
            <button type="button" onClick={handleBackToForm} className="ui-btn">
              Edit
            </button>
            <button
              type="button"
              onClick={doSave}
              disabled={saving}
              data-testid="continue"
              className="ui-btn-primary"
            >
              {saving ? "Adding..." : "Add camera"}
            </button>
          </div>
          {saveError && (
            <p
              role="alert"
              className="rounded-[var(--r-control)] border border-[var(--signal-border)] bg-[var(--signal-soft)] p-2.5 text-xs text-[var(--signal)]"
            >
              {saveError}
            </p>
          )}
        </div>
      )}
    </ModalShell>
  );
});

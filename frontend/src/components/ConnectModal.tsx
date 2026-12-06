import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_ALLOWED_STREAM_PORTS,
  createCamera,
  testCamera,
  updateSystemSettings,
  useSystemSettings,
  type SystemSettings,
} from "../lib/api";
import {
  AlertTriangleIcon,
  CameraIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ShieldCheckIcon,
} from "./Icons";
import { ModalShell } from "./ui/ModalShell";
import { PortAllowlistField } from "./ui/PortAllowlistField";
import { GlassButton } from "@/components/liquid-glass";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { Checkbox } from "@/components/liquid-glass/controls/Checkbox";
import { toast } from "@/components/liquid-glass/glass-toast";

type StreamProtocol = "http" | "https" | "rtsp" | "rtsps" | "file";

function isFootagePath(value: string): boolean {
  const clean = value.trim().replace(/^["']|["']$/g, "").trim();
  if (/^(https?|rtsps?|mjpeg|hls|whip|synthetic):\/\//i.test(clean)) return false;
  return (
    clean.startsWith("file://") ||
    /^[a-zA-Z]:[/\\]/.test(clean) ||
    (!clean.includes("://") && !/^(?:\d{1,3}\.){3}\d{1,3}/.test(clean) && /\.(mp4|mov|avi|mkv|webm)$/i.test(clean))
  );
}

function defaultPortForProtocol(proto: string): number | null {
  switch (proto.toLowerCase()) {
    case "http":
      return 80;
    case "https":
      return 443;
    case "rtsp":
      return 554;
    case "rtsps":
      return 322;
    default:
      return null;
  }
}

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

  const formId = useId();
  const hostId = useId();
  const hostHintId = useId();
  const hostErrorId = useId();
  const protoId = useId();
  const portId = useId();
  const pathId = useId();
  const authPanelId = useId();
  const portsPanelId = useId();
  const authUserId = useId();
  const authPassId = useId();

  const hostInputRef = useRef<HTMLInputElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [address, setAddress] = useState("");
  const [port, setPort] = useState("");
  const [protocol, setProtocol] = useState<StreamProtocol>("http");
  const [streamPath, setStreamPath] = useState("");
  const [temporary, setTemporary] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [showPorts, setShowPorts] = useState(false);
  const [hostError, setHostError] = useState("");
  const [portActionError, setPortActionError] = useState("");
  const [allowingPort, setAllowingPort] = useState(false);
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
  const [step, setStep] = useState<1 | 3 | 4>(1);

  const settingsQuery = useSystemSettings(open);
  const allowedPorts = settingsQuery.data?.allowed_stream_ports ?? DEFAULT_ALLOWED_STREAM_PORTS;
  const defaultPorts = settingsQuery.data?.default_allowed_stream_ports ?? DEFAULT_ALLOWED_STREAM_PORTS;

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
      setSaving(false);
      setAllowingPort(false);
      setSaveError("");
      setHostError("");
      setPortActionError("");
      setShowPassword(false);
      setResult(null);
      setStep(1);
    }
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open]);

  const handleAddressChange = useCallback(
    (raw: string) => {
      if (hostError) setHostError("");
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
      }

      const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
      const hasExplicitTarget =
        hasScheme ||
        trimmed.includes("@") ||
        trimmed.includes("/") ||
        /^(?:\[[^\]]+\]|[a-zA-Z0-9.-]+):\d+(?:\/.*)?$/.test(trimmed);

      if (hasExplicitTarget) {
        const candidate = hasScheme
          ? trimmed
          : `${protocol === "rtsp" || protocol === "rtsps" ? protocol : "http"}://${trimmed}`;
        const withoutScheme = candidate.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
        const authority = withoutScheme.split("/")[0] || "";
        const hostPortPart = authority.includes("@")
          ? authority.split("@").slice(1).join("@")
          : authority;
        const rawHost = hostPortPart.startsWith("[")
          ? hostPortPart
          : (hostPortPart.split(":")[0] ?? "");

        // Preserve partial IPv4 typing like "http://192.168" or "192.168:8080" without expansion.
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
              if (hasScheme && parsed.protocol) {
                const proto = parsed.protocol.replace(":", "").toLowerCase();
                if (proto === "http" || proto === "https" || proto === "rtsp" || proto === "rtsps") {
                  setProtocol(proto);
                }
              }
              if (parsed.port) {
                setPort(parsed.port);
              } else if (hasScheme) {
                setPort("");
              }
              const parsedPath = `${parsed.pathname.replace(/^\/+/, "")}${parsed.search}`;
              if (hasScheme || parsedPath) {
                setStreamPath(parsedPath);
              }
              return;
            }
          } catch {
            // Keep raw text when URL syntax is still incomplete.
          }
        }
      }

      setAddress(raw);
    },
    [hostError, protocol]
  );

  const handlePortChange = useCallback((val: string) => {
    setPort(val.replace(/\D/g, ""));
    setPortActionError("");
  }, []);

  const resolvedTarget = useMemo(() => {
    const cleanAddr = address.trim().replace(/^["']|["']$/g, "").trim();
    if (!cleanAddr) return null;

    if (isFootagePath(cleanAddr) || protocol === "file") {
      return {
        endpoint: cleanAddr,
        isFile: true,
        host: cleanAddr,
        finalPort: "",
        cleanProtocol: "file" as const,
        portNum: null as number | null,
      };
    }

    const { host, port: extractedPort } = extractHostAndPort(cleanAddr, port);
    const cleanProto = protocol || "http";
    const cleanPath = streamPath.trim().replace(/^\/+/, "");
    const portSection = extractedPort ? `:${extractedPort}` : "";
    const pathSection = cleanPath ? `/${cleanPath}` : "";
    const explicitNum = extractedPort ? Number(extractedPort) : null;
    const portNum =
      explicitNum !== null && Number.isInteger(explicitNum) && explicitNum >= 1 && explicitNum <= 65535
        ? explicitNum
        : defaultPortForProtocol(cleanProto);

    return {
      endpoint: `${cleanProto}://${host}${portSection}${pathSection}`,
      isFile: false,
      host,
      finalPort: extractedPort,
      cleanProtocol: cleanProto,
      portNum,
    };
  }, [address, port, protocol, streamPath]);

  const unallowedPort = useMemo(() => {
    if (!resolvedTarget || resolvedTarget.isFile || resolvedTarget.portNum === null) return null;
    return allowedPorts.includes(resolvedTarget.portNum) ? null : resolvedTarget.portNum;
  }, [allowedPorts, resolvedTarget]);

  const handleUpdateAllowedPorts = useCallback(
    async (nextPorts: number[]) => {
      setPortActionError("");
      const res = await updateSystemSettings({ allowed_stream_ports: nextPorts });
      qc.setQueryData<SystemSettings | undefined>(["system-settings"], (prev) => ({
        ...(prev ?? res.settings),
        ...res.settings,
      }));
      await qc.invalidateQueries({ queryKey: ["system-settings"] });
    },
    [qc]
  );

  const handleAllowSinglePort = useCallback(
    async (targetPort: number): Promise<boolean> => {
      setAllowingPort(true);
      setPortActionError("");
      try {
        const next = allowedPorts.includes(targetPort)
          ? allowedPorts
          : [...allowedPorts, targetPort].sort((a, b) => a - b);
        await handleUpdateAllowedPorts(next);
        return true;
      } catch (err) {
        setPortActionError(err instanceof Error ? err.message : `Could not allow port ${targetPort}.`);
        return false;
      } finally {
        setAllowingPort(false);
      }
    },
    [allowedPorts, handleUpdateAllowedPorts]
  );

  const doTest = useCallback(
    async (overrideProtocol?: StreamProtocol) => {
      if (!resolvedTarget) {
        setHostError("Enter a camera URL, IP address, or local video path.");
        hostInputRef.current?.focus();
        return;
      }

      const activeProto = overrideProtocol ?? resolvedTarget.cleanProtocol;
      const endpointToTest =
        overrideProtocol && !resolvedTarget.isFile
          ? resolvedTarget.endpoint.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, `${overrideProtocol}://`)
          : resolvedTarget.endpoint;

      if (overrideProtocol && !resolvedTarget.isFile) {
        setProtocol(overrideProtocol);
      }

      setHostError("");
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setResult(null);
      setSaveError("");
      setPortActionError("");
      setLoading(true);
      setStep(3);
      try {
        const data = await testCamera({
          endpoint: endpointToTest,
          ...(resolvedTarget.isFile || activeProto === "file" ? { protocol: "file" } : {}),
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
          site_cidr_allowlist: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "192.0.0.0/24", "100.64.0.0/10"],
          signal: ctrl.signal,
        });
        setResult(data);
        if (data.result === "ok") {
          if (data.probe?.resolved_path) {
            setStreamPath(data.probe.resolved_path.replace(/^\/+/, ""));
          }
          setStep(4);
        }
      } catch (e) {
        if (ctrl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) {
          return;
        }
        setResult({ result: "error", safe_message: String(e), stages: [] });
      } finally {
        if (abortRef.current === ctrl) abortRef.current = null;
        setLoading(false);
      }
    },
    [resolvedTarget, username, password]
  );

  const handleFormSubmit = useCallback(
    (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!loading) {
        void doTest();
      }
    },
    [doTest, loading]
  );

  const doSave = useCallback(async () => {
    if (!resolvedTarget) {
      setSaveError("Enter the camera address before saving.");
      return;
    }

    let cameraName = "";
    let sourceType: "smartphone_ip_webcam" | "ip_camera" | "video_footage" = "ip_camera";

    if (resolvedTarget.isFile) {
      const fileName = resolvedTarget.host.split(/[/\\]/).pop() || resolvedTarget.host;
      cameraName = `Footage (${fileName})`;
      sourceType = "video_footage";
    } else {
      const cleanPath = streamPath.trim().replace(/^\/+/, "").toLowerCase();
      const portLabel = resolvedTarget.finalPort ? `:${resolvedTarget.finalPort}` : "";
      const isPhone =
        resolvedTarget.cleanProtocol.startsWith("http") &&
        (resolvedTarget.finalPort === "4747" ||
          resolvedTarget.finalPort === "8080" ||
          resolvedTarget.finalPort === "4444" ||
          cleanPath.includes("video"));
      cameraName = isPhone
        ? `Camera (${resolvedTarget.host})`
        : `${resolvedTarget.cleanProtocol.toUpperCase()} (${resolvedTarget.host}${portLabel})`;
      sourceType = isPhone ? "smartphone_ip_webcam" : "ip_camera";
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setSaving(true);
    setSaveError("");
    try {
      await createCamera({
        endpoint: resolvedTarget.endpoint,
        site_id: "00000000-0000-0000-0000-000000000001",
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        site_cidr_allowlist: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "192.0.0.0/24", "100.64.0.0/10"],
        name: cameraName,
        source_type: sourceType,
        protocol: resolvedTarget.cleanProtocol,
        temporary,
        signal: ctrl.signal,
      });
      await qc.invalidateQueries({ queryKey: ["cameras"] });
      toast.success(`Added ${cameraName}`);
      setStep(1);
      setResult(null);
      setAddress("");
      setPort("");
      setProtocol("http");
      setStreamPath("");
      setUsername("");
      setPassword("");
      setShowPassword(false);
      setShowAuth(false);
      setTemporary(false);
      nav("/");
    } catch (err) {
      if (ctrl.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      setSaveError(err instanceof Error ? err.message : "Could not add camera. Check settings and try again.");
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      setSaving(false);
    }
  }, [resolvedTarget, streamPath, username, password, temporary, qc, nav]);

  const handleClose = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    nav("/");
  }, [nav]);

  const defaultPortPlaceholder = useMemo(() => {
    const def = defaultPortForProtocol(protocol);
    return def !== null ? String(def) : "8080";
  }, [protocol]);

  const blockedPortToAllow =
    result?.reason_code === "blocked_port" && resolvedTarget && !resolvedTarget.isFile ? resolvedTarget.portNum : null;

  const suggestedScheme = useMemo((): StreamProtocol | null => {
    if (!result || result.result === "ok" || protocol === "file") return null;
    const match = /switching Protocol to (https?|rtsps?):\/\//i.exec(result.safe_message);
    const matchedProto = match?.[1];
    if (!matchedProto) return null;
    const candidate = matchedProto.toLowerCase();
    if (
      (candidate === "http" || candidate === "https" || candidate === "rtsp" || candidate === "rtsps") &&
      candidate !== protocol
    ) {
      return candidate;
    }
    return null;
  }, [result, protocol]);

  if (!open) return null;

  return (
    <ModalShell
      isOpen={open}
      onClose={handleClose}
      title="Connect Camera Source"
      subtitle="Enter a stream URL, host and port, or local video path"
      icon={<CameraIcon className="w-5 h-5" />}
      iconTone="accent"
      maxWidth="36rem"
    >
      {step === 1 && (
        <form id={formId} noValidate onSubmit={handleFormSubmit} className="space-y-4">
          {/* Primary Address / Full URL Field */}
          <div>
            <label htmlFor={hostId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
              Stream URL or IP
            </label>
            <GlassInput
              ref={hostInputRef}
              id={hostId}
              name="stream_url"
              type="text"
              size="md"
              value={address}
              onValueChange={handleAddressChange}
              placeholder="e.g. 192.168.1.50 or 10.106.31.201:8000"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="go"
              data-testid="stream-url"
              aria-invalid={hostError ? "true" : "false"}
              aria-describedby={hostError ? `${hostHintId} ${hostErrorId}` : hostHintId}
              autoFocus
              className="font-mono"
            />
            <p id={hostHintId} className="mt-1.5 text-[11px] text-[var(--ink-muted)]">
              Paste a full URL (such as <span className="font-mono text-[var(--ink)]">rtsps://192.0.0.8:8554/live</span>) or enter an IP below.
            </p>
            {hostError && (
              <p
                id={hostErrorId}
                role="alert"
                className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[var(--signal)]"
              >
                <AlertTriangleIcon className="w-3.5 h-3.5 shrink-0" />
                <span>{hostError}</span>
              </p>
            )}
          </div>

          {/* Network Endpoint Details (Hidden cleanly for local files) */}
          {protocol !== "file" && (
            <div className="space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div className="sm:col-span-4">
                  <label htmlFor={protoId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                    Protocol
                  </label>
                  <select
                    id={protoId}
                    name="protocol"
                    value={protocol}
                    onChange={(e) => setProtocol(e.target.value as StreamProtocol)}
                    data-testid="camera-protocol"
                    className="ui-select h-10 w-full rounded-full font-mono"
                  >
                    <option value="http">http://</option>
                    <option value="https">https://</option>
                    <option value="rtsp">rtsp://</option>
                    <option value="rtsps">rtsps://</option>
                  </select>
                </div>

                <div className="sm:col-span-3">
                  <label htmlFor={portId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                    Port
                  </label>
                  <GlassInput
                    id={portId}
                    name="port"
                    type="text"
                    size="md"
                    value={port}
                    onValueChange={handlePortChange}
                    placeholder={defaultPortPlaceholder}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={5}
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    data-testid="camera-port"
                    className="font-mono"
                  />
                </div>

                <div className="sm:col-span-5">
                  <label htmlFor={pathId} className="block text-xs font-semibold text-[var(--ink-strong)] mb-1.5">
                    Path <span className="font-normal text-[var(--ink-subtle)]">(optional)</span>
                  </label>
                  <GlassInput
                    id={pathId}
                    name="stream_path"
                    type="text"
                    size="md"
                    value={streamPath}
                    onValueChange={setStreamPath}
                    placeholder={protocol.startsWith("rtsp") ? "live" : "video"}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    data-testid="camera-path"
                    className="font-mono"
                  />
                </div>
              </div>

              {resolvedTarget && (
                <div className="text-[11px] text-[var(--ink-muted)] break-all leading-relaxed">
                  <span>URL: </span>
                  <code className="text-[var(--ink-strong)] select-all">{resolvedTarget.endpoint}</code>
                </div>
              )}

              {/* Proactive Allowlist Warning with 1-Click Allow */}
              {unallowedPort !== null && (
                <div
                  role="status"
                  data-testid="port-not-allowed-banner"
                  className="rounded-[var(--r-control)] border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--warn)]"
                >
                  <span className="flex items-start gap-1.5 min-w-0 leading-snug">
                    <AlertTriangleIcon className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>
                      Port <strong className="font-mono">:{unallowedPort}</strong> isn&apos;t allowed yet.
                    </span>
                  </span>
                  <GlassButton
                    type="button"
                    size="sm"
                    material="clear"
                    disabled={allowingPort}
                    onClick={() => void handleAllowSinglePort(unallowedPort)}
                    data-testid="quick-allow-port-btn"
                    className="shrink-0"
                  >
                    {allowingPort ? "Allowing..." : `Allow :${unallowedPort}`}
                  </GlassButton>
                </div>
              )}
            </div>
          )}

          {/* Disclosure Toggles & Persistence Checkbox */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5 text-xs">
            <div className="flex items-center gap-2">
              <GlassButton
                type="button"
                size="sm"
                material="clear"
                icon={showAuth ? <ChevronUpIcon className="w-3.5 h-3.5" /> : <ChevronDownIcon className="w-3.5 h-3.5" />}
                iconPosition="end"
                onClick={() => setShowAuth((v) => !v)}
                data-testid="toggle-auth"
                aria-expanded={showAuth}
                aria-controls={authPanelId}
              >
                Credentials
              </GlassButton>

              {protocol !== "file" && (
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  icon={showPorts ? <ChevronUpIcon className="w-3.5 h-3.5" /> : <ChevronDownIcon className="w-3.5 h-3.5" />}
                  iconPosition="end"
                  onClick={() => setShowPorts((v) => !v)}
                  data-testid="toggle-ports"
                  aria-expanded={showPorts}
                  aria-controls={portsPanelId}
                >
                  <ShieldCheckIcon className="w-3.5 h-3.5" />
                  <span>Allowed ports ({allowedPorts.length})</span>
                </GlassButton>
              )}
            </div>

            <Checkbox
              size="sm"
              checked={!temporary}
              onChange={(checked) => setTemporary(!checked)}
              label="Save camera"
            />
          </div>

          {showAuth && (
            <div id={authPanelId} className="ui-well space-y-2.5 p-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor={authUserId} className="block text-[11px] font-semibold text-[var(--ink-muted)] mb-1">
                    Username
                  </label>
                  <GlassInput
                    ref={usernameInputRef}
                    id={authUserId}
                    name="camera_username"
                    type="text"
                    size="md"
                    value={username}
                    onValueChange={setUsername}
                    placeholder="admin"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    data-testid="username"
                  />
                </div>
                <div>
                  <label htmlFor={authPassId} className="block text-[11px] font-semibold text-[var(--ink-muted)] mb-1">
                    Password
                  </label>
                  <GlassInput
                    ref={passwordInputRef}
                    id={authPassId}
                    name="camera_password"
                    type={showPassword ? "text" : "password"}
                    size="md"
                    value={password}
                    onValueChange={setPassword}
                    placeholder="••••••••"
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    data-testid="password"
                    end={
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-pressed={showPassword}
                        data-testid="toggle-password-visibility"
                        className="rounded-[var(--r-control)] px-2 py-0.5 text-[11px] font-semibold text-[var(--ink-muted)] hover:text-[var(--ink-strong)] cursor-pointer transition-colors"
                      >
                        {showPassword ? "Hide" : "Show"}
                        <span className="sr-only"> password</span>
                      </button>
                    }
                  />
                </div>
              </div>
              <p className="text-[11px] text-[var(--ink-muted)] leading-snug">
                Supports HTTP Basic, HTTP Digest, and RTSP authentication. Query tokens (for example <code className="text-[var(--ink)]">?pwd=</code>) can be pasted into Stream URL.
              </p>
            </div>
          )}

          {showPorts && protocol !== "file" && (
            <div id={portsPanelId}>
              <PortAllowlistField
                ports={allowedPorts}
                defaultPorts={defaultPorts}
                highlightPort={resolvedTarget?.portNum ?? null}
                onChangePorts={handleUpdateAllowedPorts}
              />
            </div>
          )}

          {portActionError && (
            <p role="alert" className="text-xs text-[var(--signal)]">
              {portActionError}
            </p>
          )}

          <div className="pt-3 flex items-center justify-end gap-2 border-t border-[var(--line)]">
            <GlassButton type="button" size="md" material="clear" onClick={handleClose}>
              Cancel
            </GlassButton>
            <GlassButton
              type="submit"
              size="md"
              material="tinted"
              disabled={loading}
              data-testid="test-connection"
              className="bg-[var(--accent)] text-white"
            >
              {loading ? "Testing..." : "Test connection"}
            </GlassButton>
          </div>
        </form>
      )}

      {step === 3 && (
        <div className="space-y-3">
          <h2 className="text-xs font-semibold text-[var(--ink-muted)]">Checking stream</h2>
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
              role="status"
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
          {portActionError && (
            <p role="alert" className="text-xs text-[var(--signal)]">
              {portActionError}
            </p>
          )}
          {result && result.result !== "ok" && (
            <div className="pt-2 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--line)]">
              <GlassButton
                type="button"
                size="md"
                material="clear"
                onClick={() => {
                  if (result.result === "auth_failed") {
                    setShowAuth(true);
                  }
                  setStep(1);
                }}
              >
                Edit connection
              </GlassButton>
              {result.result === "auth_failed" && (
                <GlassButton
                  type="button"
                  size="md"
                  material="tinted"
                  data-testid="edit-credentials-btn"
                  className="bg-[var(--accent)] text-white"
                  onClick={() => {
                    setShowAuth(true);
                    setStep(1);
                    requestAnimationFrame(() => {
                      if (!username.trim()) {
                        usernameInputRef.current?.focus();
                      } else {
                        passwordInputRef.current?.focus();
                      }
                    });
                  }}
                >
                  {username || password ? "Update credentials" : "Enter credentials"}
                </GlassButton>
              )}
              {suggestedScheme && (
                <GlassButton
                  type="button"
                  size="md"
                  material="tinted"
                  disabled={loading}
                  data-testid="switch-protocol-retry-btn"
                  className="bg-[var(--accent)] text-white"
                  onClick={() => void doTest(suggestedScheme)}
                >
                  {`Switch to ${suggestedScheme}:// & retry`}
                </GlassButton>
              )}
              {blockedPortToAllow !== null && (
                <GlassButton
                  type="button"
                  size="md"
                  material="tinted"
                  disabled={allowingPort || loading}
                  data-testid="allow-and-retry-btn"
                  className="bg-[var(--accent)] text-white"
                  onClick={() => {
                    void handleAllowSinglePort(blockedPortToAllow).then((ok) => {
                      if (ok) void doTest();
                    });
                  }}
                >
                  {allowingPort ? "Allowing..." : `Allow :${blockedPortToAllow} & retry`}
                </GlassButton>
              )}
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
              <img
                src={result.probe.preview_b64}
                alt="Stream frame preview"
                className="max-h-56 w-full object-contain rounded-[var(--r-control)] bg-black"
              />
            ) : (
              <div className="flex h-36 w-full items-center justify-center rounded-[var(--r-control)] bg-black/80 px-4 text-center text-xs font-mono text-[#a1aeaa]">
                Stream metadata verified. Live feed will open in the cockpit.
              </div>
            )}
            <div className="grid grid-cols-3 gap-2 text-[11px] text-[#dae1de] mt-2 pt-2 border-t border-[#283237] font-mono">
              <span>Codec: {result.probe.codec}</span>
              <span>Res: {result.probe.width}×{result.probe.height}</span>
              <span>FPS: {result.probe.fps ?? "Live"}</span>
            </div>
          </div>
          <div className="pt-2 flex justify-end gap-2 border-t border-[var(--line)]">
            <GlassButton type="button" size="md" material="clear" onClick={() => setStep(1)}>
              Edit
            </GlassButton>
            <GlassButton
              type="button"
              size="md"
              material="tinted"
              onClick={() => void doSave()}
              disabled={saving}
              data-testid="continue"
              className="bg-[var(--accent)] text-white"
            >
              {saving ? "Adding..." : "Add camera"}
            </GlassButton>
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

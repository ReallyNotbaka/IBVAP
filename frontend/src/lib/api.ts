import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

function readViteVar(name: string): string {
  const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
  const val = env?.[name];
  return typeof val === "string" ? val : "";
}

export const API_BASE = readViteVar("VITE_API_BASE") || "";

// Mutating routes are fail-closed 401 without it: send X-API-Token on every
// POST/PUT/PATCH/DELETE. Set VITE_IBVAP_API_TOKEN in frontend/.env (must match
// backend IBVAP_API_TOKEN). Tests may inject globalThis.__IBVAP_API_TOKEN__.
export function getApiToken(): string {
  const override = (globalThis as unknown as { __IBVAP_API_TOKEN__?: unknown }).__IBVAP_API_TOKEN__;
  if (typeof override === "string" && override) return override;
  return readViteVar("VITE_IBVAP_API_TOKEN");
}

export function authHeaders(extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = getApiToken();
  if (token) headers["X-API-Token"] = token;
  if (extra) {
    new Headers(extra).forEach((value, key) => {
      headers[key] = value;
    });
  }
  return headers;
}

// Backend error details are {code, message} objects on newer routes but plain
// strings on others — normalize to a displayable message (no [object Object]).
export function errorMessage(detail: unknown, fallback: string): string {
  if (typeof detail === "string" && detail) return detail;
  if (detail && typeof detail === "object") {
    const msg = (detail as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return fallback;
}

async function readErrorDetail(r: Response, fallback: string): Promise<string> {
  try {
    if (typeof r.text === "function") {
      const text = await r.text();
      if (!text) return fallback;
      try {
        const parsed = JSON.parse(text) as { detail?: unknown; safe_message?: string };
        return errorMessage(parsed.detail ?? parsed.safe_message, text);
      } catch {
        return text;
      }
    }
    if (typeof r.json === "function") {
      const parsed = (await r.json()) as { detail?: unknown; safe_message?: string };
      return errorMessage(parsed.detail ?? parsed.safe_message, fallback);
    }
    return fallback;
  } catch {
    return fallback;
  }
}
export const base = (p: string) => (API_BASE ? `${API_BASE}${p}` : p);

export type Camera = {
  id: string;
  name: string;
  endpoint: string;
  observed_state: string;
  stream_epoch: number;
  source_type?: string;
  protocol?: string;
  temporary?: boolean;
  fence?: { polygon: [number, number][]; fence_type?: "line" | "polygon"; enabled: boolean; name?: string } | null;
};

export type PlaybackState = {
  state: "playing" | "paused" | "stopped";
  position_seconds: number;
  duration_seconds: number | null;
  fps: number | null;
};

export type TestStage = { name: string; status: string };
export type TestResult = {
  result: string;
  reason_code?: string;
  safe_message: string;
  stages: TestStage[];
  probe?: { width: number; height: number; fps: number | null; codec: string; preview_b64?: string | null; resolved_path?: string };
};

export type ThreatLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type WatchlistEntry = {
  id: string;
  name: string;
  threat_level: ThreatLevel;
  notes: string;
  created_at: number;
  photo_count: number;
  thumbnail_b64: string;
  sight_count: number;
  last_sighted: number | null;
  target_type?: "face" | "plate";
  plate_number?: string | null;
  vehicle_description?: string | null;
};

export type PlateSighting = {
  id: string;
  camera_id: string;
  plate_text: string;
  confidence: number;
  vehicle_class: string;
  timestamp: number;
  sight_count: number;
  bbox_norm?: [number, number, number, number] | null;
};

export type ModelItem = {
  name: string;
  filename: string;
  description: string;
  size_mb: number;
  is_installed: boolean;
  is_active: boolean;
  est_latency_ms: number;
  mAP_val: number;
};

export type ModelListResponse = {
  models: ModelItem[];
  active_model: string;
};

export type DownloadProgress = {
  model_name: string;
  status: "idle" | "downloading" | "verifying" | "ready" | "failed";
  downloaded_bytes: number;
  total_bytes: number;
  progress_percent: number;
  speed_mbps: number;
  eta_seconds: number;
  error_message: string;
};

export type CameraObservations = {
  runtime?: string;
  active_model?: string;
  aspect_ratio?: number;
  frame_width?: number;
  frame_height?: number;
  detections: Array<{ bbox_norm: [number, number, number, number]; class_name: string; confidence: number }>;
  tracks: Array<{
    bbox_norm: [number, number, number, number];
    class_name: string;
    confidence: number;
    track_id: number;
    identity?: {
      entry_id: string;
      name: string;
      score: number;
      tier: "RED" | "AMBER";
      threat_level?: string;
      locked: boolean;
    } | null;
    identity_locked?: boolean;
    intrusion?: boolean;
    plate?: string | null;
  }>;
  frame_at: number | null;
  faces?: Array<{
    bbox_norm: [number, number, number, number];
    confidence: number;
    quality_passed: boolean;
    track_id?: number | null;
  }>;
  plates?: Array<{ text: string; confidence: number; track_id?: number | null }>;
  plate_detections?: Array<{ bbox_norm: [number, number, number, number]; confidence: number; vehicle_class: string; track_id?: number; text?: string }>;
  night?: {
    is_night: boolean;
    illumination_score: number;
    motion_area: number;
    motion_persistence?: number;
    camera_motion?: number;
    confidence: number;
    limitation: string;
  };
};

export type SystemTelemetry = {
  gpu_accelerator: string;
  directml_available: boolean;
  cuda_available: boolean;
  active_providers: string[];
  memory_total_mb: number;
  memory_avail_mb: number;
  memory_used_mb: number;
  memory_percent: number;
  active_model: string;
  active_runtime: string;
  process_uptime_seconds: number;
};

export type FullHealthResponse = {
  status: string;
  version: string;
  timestamp: string;
  checks: Record<string, string>;
  system?: SystemTelemetry;
};

export async function fetchHealth(): Promise<FullHealthResponse> {
  const r = await fetch(base("/api/v1/health"));
  if (!r.ok) throw new Error(`health ${r.status}`);
  return (await r.json()) as FullHealthResponse;
}

export function useSystemHealth() {
  return useQuery({
    queryKey: ["system-health"],
    queryFn: fetchHealth,
    refetchInterval: 2500,
    staleTime: 2000,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: 1,
  });
}

export async function fetchCapabilities(): Promise<unknown> {
  const r = await fetch(base("/api/v1/capabilities"));
  if (!r.ok) throw new Error(`capabilities ${r.status}`);
  return await r.json();
}

export function useCapabilities() {
  return useQuery({
    queryKey: ["capabilities"],
    queryFn: fetchCapabilities,
    staleTime: 60000,
    gcTime: 300000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}

export async function fetchCameras(): Promise<Camera[]> {
  const r = await fetch(base("/api/v1/cameras"));
  if (!r.ok) throw new Error(`cameras ${r.status}`);
  const j = await r.json();
  if (Array.isArray(j)) return j as Camera[];
  if (j && Array.isArray((j as { items?: unknown }).items)) return (j as { items: Camera[] }).items;
  return [];
}

// Probe a camera URL without saving it. Backend checks SSRF, resolves DNS,
// tries to open + decode a few frames. Returns codec/res/fps for the preview step.
export async function testCamera(payload: {
  endpoint: string;
  protocol?: string;
  username?: string;
  password?: string;
  site_cidr_allowlist?: string[];
  signal?: AbortSignal;
}): Promise<TestResult> {
  const { signal, ...bodyPayload } = payload;
  const r = await fetch(base("/api/v1/cameras/test"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(bodyPayload),
    ...(signal ? { signal } : {}),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `test ${r.status}`));
  const j = (await r.json()) as TestResult;
  return j;
}

// Register a camera. Backend starts the worker thread on success.
// source_type is smartphone_ip_webcam for phones (ports 4747/8080), else ip_camera.
export async function createCamera(payload: {
  endpoint: string;
  site_id: string;
  username?: string;
  password?: string;
  site_cidr_allowlist: string[];
  name?: string;
  source_type?: string;
  protocol?: string;
  temporary?: boolean;
  signal?: AbortSignal;
}): Promise<Camera> {
  const { signal, ...bodyPayload } = payload;
  const r = await fetch(base("/api/v1/cameras"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(bodyPayload),
    ...(signal ? { signal } : {}),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `create ${r.status}`));
  return (await r.json()) as Camera;
}

export type EventItem = {
  id: string;
  camera_id: string;
  stream_epoch?: number;
  event_type: string;
  zone_id?: string;
  track_id?: number;
  bbox_norm?: [number, number, number, number];
  confidence?: number;
  explanation?: {
    rule?: string;
    zone?: string;
    observed?: string;
    threshold?: string;
    suspect_id?: string;
    suspect_name?: string;
    threat_level?: string;
    score?: number;
    tier?: string;
    plate?: string;
  };
  model_id?: string;
  created_at?: number;
  dedup_key?: string;
  snapshot_url?: string;
  crop_url?: string;
  acknowledged?: boolean;
  acknowledged_at?: number;
  acknowledged_by?: string;
  ack_note?: string;
  alert_state?: string;
};

export async function fetchEvents(
  opts:
    | {
        limit?: number;
        tab?: string;
        camera_id?: string;
        event_type?: string;
        exclude_types?: string[];
        include_acknowledged?: boolean;
      }
    | number = 50,
): Promise<EventItem[]> {
  const params = new URLSearchParams();
  if (typeof opts === "number") {
    params.set("limit", String(opts));
  } else {
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.tab && opts.tab !== "all") params.set("tab", opts.tab);
    if (opts.camera_id) params.set("camera_id", opts.camera_id);
    if (opts.event_type) params.set("event_type", opts.event_type);
    if (opts.exclude_types && opts.exclude_types.length > 0) {
      params.set("exclude_types", opts.exclude_types.join(","));
    }
    if (opts.include_acknowledged === false) {
      params.set("include_acknowledged", "false");
    }
  }
  const r = await fetch(base(`/api/v1/events?${params.toString()}`));
  if (!r.ok) throw new Error(`events ${r.status}`);
  const j = await r.json();
  if (Array.isArray(j)) return j as EventItem[];
  if (j && Array.isArray((j as { items?: unknown }).items)) return (j as { items: EventItem[] }).items;
  return [];
}

export async function clearEvents(): Promise<{ status: string; deleted_count: number }> {
  const r = await fetch(base("/api/v1/events"), { method: "DELETE", headers: authHeaders() });
  if (!r.ok) throw new Error(await readErrorDetail(r, `clear events ${r.status}`));
  return await r.json();
}

export async function acknowledgeEvents(
  eventIds: string[],
  options: { actor?: string; note?: string } = {},
): Promise<{ status: string; acknowledged_ids: string[]; count: number }> {
  const r = await fetch(base("/api/v1/events/acknowledge"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      event_ids: eventIds,
      actor: options.actor ?? "operator",
      note: options.note ?? "",
    }),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `acknowledge events ${r.status}`));
  return (await r.json()) as { status: string; acknowledged_ids: string[]; count: number };
}

export async function uploadFootage(
  file: File,
  signal?: AbortSignal,
): Promise<{ upload_id: string; filename: string; size: number; sha256: string; status: string }> {
  const form = new FormData();
  form.append("file", file, file.name);
  const r = await fetch(base("/api/v1/uploads"), {
    method: "POST",
    headers: authHeaders(),
    body: form,
    ...(signal ? { signal } : {}),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `upload ${r.status}`));
  return (await r.json()) as { upload_id: string; filename: string; size: number; sha256: string; status: string };
}

export async function finalizeUpload(
  uploadId: string,
  signal?: AbortSignal,
): Promise<{ upload_id: string; filename: string; status: string; path: string }> {
  const r = await fetch(base(`/api/v1/uploads/${uploadId}/finalize`), {
    method: "POST",
    headers: authHeaders(),
    ...(signal ? { signal } : {}),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `finalize ${r.status}`));
  return (await r.json()) as { upload_id: string; filename: string; status: string; path: string };
}

export async function deleteUpload(uploadId: string): Promise<void> {
  const r = await fetch(base(`/api/v1/uploads/${uploadId}`), {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!r.ok && r.status !== 404) {
    throw new Error(await readErrorDetail(r, `delete upload ${r.status}`));
  }
}

export async function analyzeUpload(
  uploadId: string,
  opts: { max_frames?: number; sample_stride?: number; face_stride?: number; enable_face?: boolean } = {},
): Promise<{
  upload_id: string;
  analyzed_frames: number;
  sample_stride: number;
  face_stride: number;
  events_created: number;
  queue_drops: number;
  faces_analyzed: number;
  frames_skipped: number;
  last_faces: Array<{ bbox_norm: [number, number, number, number]; confidence: number; quality_passed: boolean }>;
  last_detections: Array<{ bbox_norm: [number, number, number, number]; class_name: string; confidence: number }>;
}> {
  const params = new URLSearchParams({
    max_frames: String(opts.max_frames ?? 30),
    sample_stride: String(opts.sample_stride ?? 3),
    face_stride: String(opts.face_stride ?? 2),
    enable_face: String(opts.enable_face ?? true),
  });
  const r = await fetch(base(`/api/v1/uploads/${uploadId}/analyze?${params.toString()}`), {
    method: "POST",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(`analyze ${r.status}: ${await r.text()}`);
  return (await r.json()) as never;
}

export type CameraHealthSample = {
  last_frame_age_ms?: number;
  source_fps?: number;
  analysis_fps?: number;
  inference_ms?: number;
  queue_drops?: number;
  ocr_timeouts?: number;
  decode_errors?: number;
  reconnect_count?: number;
  stream_epoch?: number;
  faces_analyzed?: number;
  frames_skipped?: number;
};

export type CameraHealthData = {
  camera_id: string;
  observed_state?: string;
  stream_epoch?: number;
  retry_count?: number;
  is_disabled?: boolean;
  last_frame_age_ms?: number;
  analysis_fps?: number;
  source_fps?: number;
  inference_ms?: number;
  queue_drops?: number;
  ocr_timeouts?: number;
  decode_errors?: number;
  reconnect_count?: number;
  fps?: number;
  last_frame_age?: number;
  samples?: CameraHealthSample[];
};

export async function fetchCameraHealth(id: string): Promise<CameraHealthData> {
  const r = await fetch(base(`/api/v1/cameras/${id}/health`));
  if (!r.ok) throw new Error(`camera health ${r.status}`);
  return (await r.json()) as CameraHealthData;
}

export async function reconnectCamera(id: string): Promise<Camera> {
  const r = await fetch(base(`/api/v1/cameras/${id}/reconnect`), {
    method: "POST",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `reconnect ${r.status}`));
  return (await r.json()) as Camera;
}

export async function disableCamera(id: string): Promise<Camera> {
  const r = await fetch(base(`/api/v1/cameras/${id}/disable`), {
    method: "POST",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `disable ${r.status}`));
  return (await r.json()) as Camera;
}

export async function enableCamera(id: string): Promise<Camera> {
  const r = await fetch(base(`/api/v1/cameras/${id}/enable`), {
    method: "POST",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `enable ${r.status}`));
  return (await r.json()) as Camera;
}

export async function deleteCamera(id: string): Promise<void> {
  const r = await fetch(base(`/api/v1/cameras/${id}`), {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!r.ok && r.status !== 404) {
    throw new Error(await readErrorDetail(r, `delete camera ${r.status}`));
  }
}

export async function fetchPlayback(id: string): Promise<PlaybackState> {
  const r = await fetch(base(`/api/v1/cameras/${id}/playback`));
  if (!r.ok) throw new Error(await readErrorDetail(r, `playback ${r.status}`));
  return (await r.json()) as PlaybackState;
}

export async function controlPlayback(id: string, action: "pause" | "resume" | "stop" | "restart"): Promise<PlaybackState> {
  const r = await fetch(base(`/api/v1/cameras/${id}/playback/${action}`), {
    method: "POST",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `playback ${r.status}`));
  return (await r.json()) as PlaybackState;
}

export async function setCameraFence(
  id: string,
  polygon: [number, number][],
  enabled = true,
  fenceType?: "line" | "polygon"
): Promise<Camera> {
  const type = fenceType ?? (polygon.length === 2 ? "line" : "polygon");
  const r = await fetch(base(`/api/v1/cameras/${id}/fence`), {
    method: "PUT",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ polygon, fence_type: type, enabled }),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `fence ${r.status}`));
  return (await r.json()) as Camera;
}

export async function deleteCameraFence(id: string): Promise<Camera> {
  const r = await fetch(base(`/api/v1/cameras/${id}/fence`), {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `delete fence ${r.status}`));
  return (await r.json()) as Camera;
}

export async function seekPlayback(id: string, positionSeconds: number): Promise<PlaybackState> {
  const r = await fetch(base(`/api/v1/cameras/${id}/playback/seek`), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ position_seconds: positionSeconds }),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `seek ${r.status}`));
  return (await r.json()) as PlaybackState;
}

// Poll AI results for a camera (tracks, faces, plates). Called ~12fps from CameraTile.
// Video itself comes from <img src=/cameras/{id}/stream>, this is just the boxes.
export async function fetchCameraObservations(id: string): Promise<CameraObservations> {
  const r = await fetch(base(`/api/v1/cameras/${id}/observations`));
  if (!r.ok) throw new Error(`camera observations ${r.status}`);
  return (await r.json()) as CameraObservations;
}

export function useCameras(enabled = true) {
  return useQuery({
    queryKey: ["cameras"],
    queryFn: fetchCameras,
    refetchInterval: 5000,
    staleTime: 4000,
    gcTime: 60000,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: 3,
    enabled,
  });
}

export function useEvents(
  opts:
    | {
        limit?: number;
        tab?: string;
        camera_id?: string;
        event_type?: string;
        exclude_types?: string[];
        include_acknowledged?: boolean;
      }
    | number = 50,
  enabled = true,
) {
  const normalized = typeof opts === "number" ? { limit: opts } : opts;
  const limit = normalized.limit ?? 50;
  const tab = normalized.tab ?? "all";
  const cameraId = normalized.camera_id ?? "";
  const eventType = normalized.event_type ?? "";
  const excludeKey = normalized.exclude_types?.length ? normalized.exclude_types.join(",") : "";
  const includeAck = normalized.include_acknowledged !== false;
  return useQuery({
    queryKey: ["events", limit, tab, cameraId, eventType, excludeKey, includeAck],
    queryFn: () => fetchEvents(normalized),
    refetchInterval: limit > 50 ? 4000 : 2500,
    staleTime: 2000,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: 1,
    enabled,
  });
}

export function useCreateCamera() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: createCamera,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["cameras"] }),
  });
}

export async function fetchWatchlist(): Promise<WatchlistEntry[]> {
  const r = await fetch(base("/api/v1/watchlist"));
  if (!r.ok) throw new Error(`watchlist ${r.status}`);
  const data = await r.json();
  if (Array.isArray(data)) return data;
  // Uniform Task 5 envelope uses `items`; accept legacy `entries` too.
  if (Array.isArray(data?.items)) return data.items;
  return Array.isArray(data?.entries) ? data.entries : [];
}

export async function enrollSuspect(formData: FormData): Promise<{ status: string; entry: unknown }> {
  const r = await fetch(base("/api/v1/watchlist/enroll"), {
    method: "POST",
    headers: authHeaders(),
    body: formData,
  });
  const data = await r.json();
  if (!r.ok) throw new Error(errorMessage(data.detail, `Enrollment failed (${r.status})`));
  return data;
}

export async function enrollPlateTarget(data: {
  name: string;
  plate_number: string;
  threat_level?: ThreatLevel;
  notes?: string;
  vehicle_description?: string;
  thumbnail_b64?: string;
}): Promise<{ status: string; entry_id: string; name: string; plate_number: string }> {
  const r = await fetch(base("/api/v1/watchlist/enroll-plate"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(data),
  });
  const res = await r.json();
  if (!r.ok) throw new Error(errorMessage(res.detail, `Plate enrollment failed (${r.status})`));
  return res;
}

export async function fetchPlateSightings(params?: {
  plate?: string | undefined;
  camera_id?: string | undefined;
  limit?: number | undefined;
}): Promise<PlateSighting[]> {
  const q = new URLSearchParams();
  if (params?.plate) q.set("plate", params.plate);
  if (params?.camera_id) q.set("camera_id", params.camera_id);
  if (params?.limit) q.set("limit", String(params.limit));
  const r = await fetch(base(`/api/v1/anpr/sightings?${q.toString()}`));
  if (!r.ok) throw new Error(`sightings ${r.status}`);
  const data = await r.json();
  // Uniform Task 5 envelope {items, total, limit, offset}; accept bare list too.
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.items) ? data.items : [];
}

export function usePlateSightings(
  params?: {
    plate?: string | undefined;
    camera_id?: string | undefined;
    limit?: number | undefined;
  },
  enabled = true,
) {
  const plate = params?.plate ?? "";
  const cameraId = params?.camera_id ?? "";
  const limit = params?.limit ?? 100;
  return useQuery({
    queryKey: ["anpr-sightings", plate, cameraId, limit],
    queryFn: () =>
      fetchPlateSightings({
        ...(plate ? { plate } : {}),
        ...(cameraId ? { camera_id: cameraId } : {}),
        limit,
      }),
    refetchInterval: 4000,
    staleTime: 2500,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: 1,
    enabled,
  });
}

export async function deleteSuspect(id: string): Promise<void> {
  const r = await fetch(base(`/api/v1/watchlist/${id}`), {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!r.ok) throw new Error(`Delete failed (${r.status})`);
}

export function useWatchlist(enabled = true) {
  return useQuery({
    queryKey: ["watchlist"],
    queryFn: fetchWatchlist,
    refetchInterval: 5000,
    staleTime: 4000,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: 1,
    enabled,
  });
}

export async function fetchModels(): Promise<ModelListResponse> {
  const r = await fetch(base("/api/v1/models"));
  if (!r.ok) throw new Error(`models ${r.status}`);
  return await r.json();
}

export async function activateModel(modelName: string): Promise<{ status: string; active_model: string }> {
  const r = await fetch(base("/api/v1/models/activate"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ model_name: modelName }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(errorMessage(data.detail, `Activation failed (${r.status})`));
  return data;
}

export async function startModelDownload(modelName: string): Promise<void> {
  const r = await fetch(base("/api/v1/models/download"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ model_name: modelName }),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `Download start failed (${r.status})`));
}

export async function fetchDownloadProgress(modelName: string): Promise<DownloadProgress> {
  const r = await fetch(base(`/api/v1/models/download/${modelName}/progress`));
  if (!r.ok) throw new Error(await readErrorDetail(r, `Progress failed (${r.status})`));
  return await r.json();
}

export async function uploadModel(modelName: string, file: File): Promise<void> {
  const form = new FormData();
  form.append("model_name", modelName);
  form.append("file", file, file.name);
  const r = await fetch(base("/api/v1/models/upload"), {
    method: "POST",
    headers: authHeaders(),
    body: form,
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    throw new Error(errorMessage((data as { detail?: unknown }).detail, `Model upload failed (${r.status})`));
  }
}

export function useModels(enabled = true) {
  return useQuery({
    queryKey: ["models"],
    queryFn: fetchModels,
    refetchInterval: 3000,
    staleTime: 2500,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    retry: 1,
    enabled,
  });
}

export async function deleteModelWeights(modelName: string): Promise<{ status: string; model_name: string }> {
  const r = await fetch(base(`/api/v1/models/${modelName}/weights`), {
    method: "DELETE",
    headers: authHeaders(),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(errorMessage(data.detail, `Delete weights failed (${r.status})`));
  return data;
}

// Tactical Novelty Types & APIs: BEV Radar, Military SITREP, and Dossiers
export type RadarBlip = {
  track_id: number;
  camera_id: string;
  camera_name: string;
  class_name: string;
  threat_level: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  is_intrusion: boolean;
  identity?: string | null;
  x_m: number;
  y_m: number;
  distance_m: number;
  bearing_deg: number;
};

export type CameraSector = {
  camera_id: string;
  name: string;
  azimuth_deg: number;
  fov_deg: number;
  range_m: number;
  status: string;
};

export type TacticalRadarData = {
  max_range_m: number;
  range_rings_m: number[];
  cameras: CameraSector[];
  blips: RadarBlip[];
};

export type MilitarySitrepSection = {
  title: string;
  content: string[];
};

export type MilitarySitrep = {
  dtg: string;
  classification: string;
  unit_station: string;
  threat_posture: "GREEN" | "AMBER" | "RED" | "BLACK";
  total_active_tracks: number;
  critical_breaches: number;
  watchlist_hits: number;
  vehicles_tracked: number;
  sections: MilitarySitrepSection[];
  formatted_text: string;
};

export type SightingRecord = {
  camera_id: string;
  camera_name: string;
  timestamp: number;
  track_id?: number | null;
  bbox_norm: [number, number, number, number];
  confidence: number;
  identity?: string | null;
  plate?: string | null;
  is_intrusion?: boolean;
};

export type SubjectDossier = {
  dossier_id: string;
  subject_type: string;
  label: string;
  threat_level: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  first_seen_ts: number;
  last_seen_ts: number;
  cameras_visited: string[];
  sightings: SightingRecord[];
  plate?: string | null;
  is_active: boolean;
};

export async function fetchTacticalRadar(): Promise<TacticalRadarData> {
  const r = await fetch(base("/api/v1/tactical/radar"));
  if (!r.ok) throw new Error(`Radar fetch failed (${r.status})`);
  return await r.json();
}

export type RadarCalibrationRequest = {
  camera_id: string;
  image_points: [number, number][];
  ground_points: [number, number][];
  azimuth_deg?: number;
};

export async function calibrateRadar(
  req: RadarCalibrationRequest,
): Promise<{ status: string; camera_id: string }> {
  const r = await fetch(base("/api/v1/tactical/radar/calibrate"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(req),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(errorMessage(data.detail, `Calibration failed (${r.status})`));
  return data;
}

export function useTacticalRadar(enabled = true) {
  return useQuery({
    queryKey: ["tactical-radar"],
    queryFn: fetchTacticalRadar,
    refetchInterval: 500,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    enabled,
  });
}

export async function fetchMilitarySitrep(): Promise<MilitarySitrep> {
  const r = await fetch(base("/api/v1/tactical/sitrep"));
  if (!r.ok) throw new Error(`SITREP fetch failed (${r.status})`);
  return await r.json();
}

export function useMilitarySitrep(enabled = true) {
  return useQuery({
    queryKey: ["military-sitrep"],
    queryFn: fetchMilitarySitrep,
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    enabled,
  });
}

export async function fetchTargetDossiers(): Promise<SubjectDossier[]> {
  const r = await fetch(base("/api/v1/tactical/dossiers"));
  if (!r.ok) throw new Error(`Dossiers fetch failed (${r.status})`);
  return await r.json();
}

export function useTargetDossiers(enabled = true) {
  return useQuery({
    queryKey: ["target-dossiers"],
    queryFn: fetchTargetDossiers,
    refetchInterval: 1000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    enabled,
  });
}

export const DEFAULT_ALLOWED_STREAM_PORTS = [
  80, 443, 554, 1935, 4747, 5544, 7070, 7447, 8000, 8008, 8080, 8081, 8082, 8554, 8888, 9997,
];

export type SystemSettings = {
  c2_webhook_url: string | null;
  c2_webhook_enabled: boolean;
  c2_min_severity: "ALL" | "HIGH" | "CRITICAL";
  detection_confidence_threshold: number;
  loiter_cooldown_seconds: number;
  evidence_retention_days: number;
  allowed_stream_ports?: number[];
  default_allowed_stream_ports?: number[];
};

export async function fetchSystemSettings(): Promise<SystemSettings> {
  const r = await fetch(base("/api/v1/system/settings"));
  if (!r.ok) throw new Error(`settings ${r.status}`);
  return await r.json();
}

export function useSystemSettings(enabled = true) {
  return useQuery({
    queryKey: ["system-settings"],
    queryFn: fetchSystemSettings,
    staleTime: 10000,
    refetchOnWindowFocus: false,
    retry: 1,
    enabled,
  });
}

export async function updateSystemSettings(
  data: Partial<SystemSettings>
): Promise<{ status: string; settings: SystemSettings }> {
  const r = await fetch(base("/api/v1/system/settings"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(data),
  });
  if (!r.ok) throw new Error(await readErrorDetail(r, `update settings ${r.status}`));
  return await r.json();
}

export async function testC2Webhook(
  url: string
): Promise<{ success: boolean; status_code: number; elapsed_ms: number; message: string }> {
  const r = await fetch(base("/api/v1/system/webhook/test"), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ url }),
  });
  const res = await r.json();
  if (!r.ok) throw new Error(errorMessage(res.detail, `Webhook test failed (${r.status})`));
  return res;
}



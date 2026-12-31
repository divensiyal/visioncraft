// Thin typed client for the VisionCraft API.

export const API_BASE: string = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? "";

/** Anonymous per-browser workspace id: keeps your projects separate from other
 * visitors of a public deployment. It is isolation, not authentication. */
export function workspaceId(): string {
  const key = WS_KEY;
  let id = "";
  try {
    id = localStorage.getItem(key) ?? "";
    if (!id) {
      id = crypto.randomUUID().replace(/-/g, "");
      localStorage.setItem(key, id);
    }
  } catch {
    id = "public";
  }
  return id;
}

const WS_KEY = "vc.workspace";
const WS_RE = /^[A-Za-z0-9_-]{6,64}$/;

/** A link that opens ``path`` in this same workspace on another device (e.g. your phone).
 * The id travels in the #fragment, which browsers never send to any server. */
export function workspaceLink(path = "/"): string {
  return `${window.location.origin}${path}#ws=${workspaceId()}`;
}

/** If the page was opened from a workspace link, switch this browser to that workspace.
 * Returns the id it replaced (so the switch can be undone), or null if nothing changed. */
export function adoptWorkspaceFromLink(): { previous: string } | null {
  const m = window.location.hash.match(/(?:^#|&)ws=([^&]+)/);
  if (!m) return null;
  const id = decodeURIComponent(m[1]);
  // drop the id from the address bar so it isn't bookmarked or shared by accident
  window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  if (!WS_RE.test(id)) return null;
  const previous = workspaceId();
  if (previous === id) return null;
  try {
    localStorage.setItem(WS_KEY, id);
  } catch {
    return null;
  }
  return { previous };
}

export function setWorkspace(id: string) {
  try {
    localStorage.setItem(WS_KEY, id);
  } catch {
    /* private mode: nothing to restore */
  }
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function fileUrl(path: string): string {
  return path.startsWith("http") ? path : `${API_BASE}${path}`;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("X-Workspace", workspaceId());
  if (init.body && !(init.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const body = await res.json();
      const d = body.detail;
      // validation errors come as a list; show their messages rather than raw JSON
      msg = typeof d === "string" ? d : Array.isArray(d) ? d.map((x) => x.msg).join(". ") : JSON.stringify(d ?? body);
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

const json = (body: unknown) => JSON.stringify(body);

// ---------------------------------------------------------------- types
export type Status = "new" | "needs_review" | "auto_accepted" | "reviewed" | "excluded";

export interface LabelClass {
  id: number;
  name: string;
  prompts: string[];
  color: string;
  position: number;
}

export interface ProjectSettings {
  preset: "fast" | "balanced" | "thorough";
  accept_threshold: number;
  reject_threshold: number;
  audit_rate: number;
  imgsz: number;
}

export interface ProjectStats {
  total: number;
  by_status: Record<Status, number>;
  audit_pending: number;
  stale: number;
  trainable_images: number;
  trainable_boxes: number;
  nothing_found: number; // labelled, but no box came out
  gold: number;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  settings: ProjectSettings;
  classes: LabelClass[];
  created_at: string;
  stats?: ProjectStats;
  image_count?: number;
  cover_image?: string | null;
  model_count?: number;
}

export interface ImageItem {
  id: string;
  filename: string;
  width: number;
  height: number;
  status: Status;
  uncertainty: number;
  audit: boolean;
  split: string | null;
  labelled: boolean;
  n_boxes: number;
  url: string;
  thumb_url: string;
}

export interface Box {
  class_id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface Proposal extends Box {
  cls: number;
  conf: number;
  support: number;
  mean_score: number;
  loc_agreement: number;
  votes: number;
  decision: "accept" | "uncertain";
  reason: string;
}

export interface ImageDetail extends ImageItem {
  annotations: (Box & { id: number; origin: string; confidence: number | null })[];
  proposals: Proposal[];
  stale: boolean;
  votes: { voters: string[]; latency_ms: { total: number; per_pass: number } } | null;
}

export interface Job {
  id: string;
  project_id: string;
  kind: "label" | "train";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress: number;
  message: string;
  params: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface EvalMetrics {
  map50: number;
  map50_95: number;
  precision: number;
  recall: number;
  f1: number;
  n_images: number;
  n_gt: number;
}

export interface ModelReport {
  gold_images: number;
  student: { onnx_mb: number; latency_ms_cpu?: number; };
  teacher?: { passes: number; latency_ms_per_pass: number; latency_ms_total: number; device?: string | null };
  gold?: { student: EvalMetrics; teacher_consensus: EvalMetrics; teacher_single_pass: EvalMetrics };
  train: {
    dataset: {
      train_images: number;
      val_images: number;
      boxes: number;
      human_images: number;
      auto_images: number;
      background_images?: number;
      empty_left_out?: number;
    };
    gold: { gold: number; gold_from_audit: number; gold_from_queue: number };
    epochs: number;
    imgsz: number;
    seconds: number;
    device: string;
    val_vs_teacher_labels?: { map50: number; map50_95: number; precision?: number; recall?: number };
  };
}

export interface TrainedModel {
  id: string;
  project_id: string;
  name: string;
  base: string;
  imgsz: number;
  class_names: string[];
  report: ModelReport;
  onnx_bytes: number;
  onnx_url: string;
  pt_url: string;
  created_at: string;
}

export interface Agreement {
  precision: number;
  recall: number;
  kept: number;
  removed_or_moved: number;
  added: number;
  n_images: number;
  precision_ci95?: [number, number];
  recall_ci95?: [number, number];
}

export interface Quality {
  reviewed_images: number;
  reviewed?: Agreement;
  audit?: Agreement;
}

export interface Info {
  version: string;
  worker: { name: string; device?: string; error?: string; gpu?: boolean };
  storage: string;
  presets: Record<string, string>;
  train_budgets: Record<string, number>;
  limits: { max_images_per_project: number; max_upload_mb: number };
}

export interface ClassInput {
  id?: number;
  name: string;
  prompts: string[];
}

// ---------------------------------------------------------------- endpoints
export const api = {
  info: () => request<Info>("/api/info"),
  projects: () => request<Project[]>("/api/projects"),
  project: (id: string) => request<Project>(`/api/projects/${id}`),
  createProject: (body: { name: string; description?: string; classes: ClassInput[] }) =>
    request<Project>("/api/projects", { method: "POST", body: json(body) }),
  patchProject: (id: string, body: Partial<Pick<Project, "name" | "description">> & { settings?: Partial<ProjectSettings> }) =>
    request<Project>(`/api/projects/${id}`, { method: "PATCH", body: json(body) }),
  putClasses: (id: string, classes: ClassInput[]) =>
    request<Project>(`/api/projects/${id}/classes`, { method: "PUT", body: json(classes) }),
  deleteProject: (id: string) => request<void>(`/api/projects/${id}`, { method: "DELETE" }),
  thresholdPreview: (id: string, accept: number, reject: number) =>
    request<{ auto_accepted: number; needs_review: number; accepted_boxes: number }>(
      `/api/projects/${id}/threshold-preview?accept=${accept}&reject=${reject}`,
    ),
  quality: (id: string) => request<Quality>(`/api/projects/${id}/quality`),

  images: (id: string, params: { status?: string; sort?: string; offset?: number; limit?: number } = {}) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return request<{ total: number; items: ImageItem[] }>(`/api/projects/${id}/images?${q}`);
  },
  /** Upload photos. If the server drops out, wait for it to come back and send them again;
   * it recognises photos it already has, so nothing is added twice. */
  upload: async (id: string, files: File[], opts: { onWaiting: (waiting: boolean) => void; stopped: () => boolean }): Promise<{ added: number; skipped: { filename: string; reason: string }[] }> => {
    const waits = [2, 6, 15, 30];
    for (let attempt = 0; ; attempt++) {
      const fd = new FormData();
      files.forEach((f) => fd.append("files", f, f.name));
      try {
        const r = await request<{ created: ImageItem[]; skipped: { filename: string; reason: string }[] }>(`/api/projects/${id}/images`, { method: "POST", body: fd });
        opts.onWaiting(false);
        // on a second try, "duplicate" means the first one got through after all
        const arrived = attempt ? r.skipped.filter((s) => s.reason === "duplicate").length : 0;
        return { added: r.created.length + arrived, skipped: attempt ? r.skipped.filter((s) => s.reason !== "duplicate") : r.skipped };
      } catch (e) {
        const gone = !(e instanceof ApiError) || e.status >= 500;
        if (!gone || attempt >= waits.length) throw e;
        opts.onWaiting(true);
        for (let s = 0; s < waits[attempt]; s++) {
          if (opts.stopped()) throw e;
          await new Promise((done) => setTimeout(done, 1000));
        }
      }
    }
  },
  reviewQueue: (id: string) => request<ImageItem[]>(`/api/projects/${id}/review/queue`),
  image: (imageId: string) => request<ImageDetail>(`/api/images/${imageId}`),
  saveReview: (imageId: string, boxes: Box[]) =>
    request<ImageItem>(`/api/images/${imageId}/annotations`, { method: "PUT", body: json({ boxes }) }),
  setImageStatus: (imageId: string, status: "excluded" | "restore") =>
    request<ImageItem>(`/api/images/${imageId}/status`, { method: "POST", body: json({ status }) }),
  deleteImage: (imageId: string) => request<void>(`/api/images/${imageId}`, { method: "DELETE" }),
  /** Ids of every image in the project (optionally one status), for "select all". */
  imageIds: (id: string, status = "") => request<string[]>(`/api/projects/${id}/images/ids${status ? `?status=${status}` : ""}`),
  deleteImages: (id: string, ids: string[], init: RequestInit = {}) =>
    request<{ deleted: number }>(`/api/projects/${id}/images/delete`, { ...init, method: "POST", body: json({ ids }) }),

  startLabel: (id: string, body: { scope: "new" | "stale" | "all"; preset?: string }) =>
    request<Job>(`/api/projects/${id}/label`, { method: "POST", body: json(body) }),
  startTrain: (id: string, body: { budget: string; imgsz: number; base: string }) =>
    request<Job>(`/api/projects/${id}/train`, { method: "POST", body: json(body) }),
  jobs: (id: string) => request<Job[]>(`/api/projects/${id}/jobs`),
  job: (jobId: string) => request<Job>(`/api/jobs/${jobId}`),
  cancelJob: (jobId: string) => request<Job>(`/api/jobs/${jobId}/cancel`, { method: "POST" }),

  models: (id: string) => request<TrainedModel[]>(`/api/projects/${id}/models`),
  deleteModel: (modelId: string) => request<void>(`/api/models/${modelId}`, { method: "DELETE" }),
  /** Dataset export needs the workspace header, so download through fetch. */
  downloadExport: async (id: string, filename: string) => {
    const res = await fetch(`${API_BASE}/api/projects/${id}/export/yolo`, { headers: { "X-Workspace": workspaceId() } });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(res.status, body.detail ?? res.statusText);
    }
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), { href: url, download: filename });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },
};

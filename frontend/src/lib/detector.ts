// In-browser inference for distilled VisionCraft students (YOLO26 end-to-end ONNX).
// Mirrors backend/app/core/inference.py: letterbox -> (1,3,S,S) float32 -> (1,N,6).
import * as ort from "onnxruntime-web/webgpu";

// The WebAssembly runtime is bundled by Vite and served from our own origin.
// Multi-threading needs cross-origin isolation headers, so stay single-threaded.
ort.env.wasm.numThreads = 1;

export interface Detection {
  cls: number;
  score: number;
  box: [number, number, number, number]; // normalised xyxy
}

async function download(url: string, onProgress?: (frac: number) => void, cache: RequestCache = "default"): Promise<Uint8Array> {
  const res = await fetch(url, { cache });
  if (!res.ok) throw new Error(`the server answered with an error (${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total && onProgress) onProgress(got / total);
  }
  const bytes = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.length;
  }
  return bytes;
}

export class Detector {
  private constructor(
    private session: ort.InferenceSession,
    public readonly size: number,
    public readonly backend: string,
    private canvas: OffscreenCanvas | HTMLCanvasElement,
  ) {}

  static async load(url: string, size: number, onProgress?: (frac: number) => void): Promise<Detector> {
    // If the first download breaks off (weak signal, or a full browser cache), try once more
    // without the cache.
    const bytes = await download(url, onProgress).catch(() => download(url, onProgress, "no-store"));
    const tryBackends: string[] = "gpu" in navigator ? ["webgpu", "wasm"] : ["wasm"];
    let lastErr: unknown;
    for (const ep of tryBackends) {
      try {
        const session = await ort.InferenceSession.create(bytes, { executionProviders: [ep] });
        const canvas =
          typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(size, size) : Object.assign(document.createElement("canvas"), { width: size, height: size });
        return new Detector(session, size, ep, canvas);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }

  /** Run on an image/video/canvas. Returns detections and inference time in ms. */
  async detect(src: CanvasImageSource & { width?: number; height?: number }, srcW: number, srcH: number, conf = 0.3) {
    const S = this.size;
    const r = Math.min(S / srcW, S / srcH);
    const nw = Math.round(srcW * r);
    const nh = Math.round(srcH * r);
    const left = Math.floor((S - nw) / 2);
    const top = Math.floor((S - nh) / 2);
    const ctx = this.canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    ctx.fillStyle = "rgb(114,114,114)";
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(src, left, top, nw, nh);
    const { data } = ctx.getImageData(0, 0, S, S);
    const plane = S * S;
    const input = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      input[i] = data[i * 4] / 255;
      input[plane + i] = data[i * 4 + 1] / 255;
      input[2 * plane + i] = data[i * 4 + 2] / 255;
    }
    const t0 = performance.now();
    const out = await this.session.run({ [this.session.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, S, S]) });
    const ms = performance.now() - t0;
    const t = out[this.session.outputNames[0]];
    const d = t.data as Float32Array;
    const n = t.dims[1];
    const dets: Detection[] = [];
    for (let i = 0; i < n; i++) {
      const o = i * 6;
      const score = d[o + 4];
      if (score < conf) continue;
      const x1 = Math.max(0, Math.min(1, (d[o] - left) / r / srcW));
      const y1 = Math.max(0, Math.min(1, (d[o + 1] - top) / r / srcH));
      const x2 = Math.max(0, Math.min(1, (d[o + 2] - left) / r / srcW));
      const y2 = Math.max(0, Math.min(1, (d[o + 3] - top) / r / srcH));
      if (x2 <= x1 || y2 <= y1) continue;
      dets.push({ cls: Math.round(d[o + 5]), score, box: [x1, y1, x2, y2] });
    }
    return { dets, ms };
  }

  release() {
    void this.session.release();
  }
}

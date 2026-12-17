import { useQuery } from "@tanstack/react-query";
import { Camera, Image as ImageIcon, Video } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { Progress } from "../components/bits";
import { PhoneLinkButton } from "../components/PhoneLink";
import { API_BASE, api, fileUrl, type TrainedModel } from "../lib/api";
import { Detector, type Detection } from "../lib/detector";
import { useProject } from "./ProjectLayout";

export default function DeployStep() {
  const { project } = useProject();
  const [params, setParams] = useSearchParams();
  const models = useQuery({ queryKey: ["models", project.id], queryFn: () => api.models(project.id) });
  const model = models.data?.find((m) => m.id === params.get("model")) ?? models.data?.[0];

  if (models.isLoading) return <p className="muted">Loading…</p>;
  if (!model)
    return (
      <div className="empty-state">
        <h2>No model yet</h2>
        <p>Train one first. It will run right here in your browser, with nothing sent to a server.</p>
        <Link className="btn" to="../train">
          Go to training
        </Link>
      </div>
    );

  return (
    <div className="stack" style={{ gap: "1.5rem" }}>
      {models.data!.length > 1 && (
        <label className="field" style={{ maxWidth: 420 }}>
          <span>Model</span>
          <select value={model.id} onChange={(e) => setParams({ model: e.target.value })}>
            {models.data!.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} ({new Date(m.created_at).toLocaleString()})
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="playground">
        <Playground model={model} colors={project.classes.map((c) => c.color)} />
        <Integrate model={model} />
      </div>
    </div>
  );
}

const isTouch = typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;

function Playground({ model, colors }: { model: TrainedModel; colors: string[] }) {
  const [det, setDet] = useState<Detector | null>(null);
  const [loading, setLoading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // Small models trained on a few hundred photos are often right at 25-35% confidence;
  // starting higher hides correct detections and makes a decent model look broken.
  const [conf, setConf] = useState(0.25);
  const [stats, setStats] = useState<{ ms: number; fps?: number; n: number } | null>(null);
  const [camOn, setCamOn] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const lastImage = useRef<HTMLImageElement | null>(null);
  const confRef = useRef(conf);
  confRef.current = conf;

  useEffect(() => {
    let cancelled = false;
    let loaded: Detector | null = null;
    setDet(null);
    setError(null);
    setLoading(0.01);
    Detector.load(fileUrl(model.onnx_url), model.imgsz, (f) => !cancelled && setLoading(f))
      .then((d) => {
        loaded = d;
        if (!cancelled) {
          setDet(d);
          setLoading(1);
        } else d.release();
      })
      .catch((e: Error) => !cancelled && setError(`Couldn’t load the model in this browser: ${e.message}`));
    return () => {
      cancelled = true;
      loaded?.release();
    };
  }, [model.onnx_url, model.imgsz]);

  const draw = (src: CanvasImageSource, w: number, h: number, dets: Detection[]) => {
    const c = canvas.current!;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext("2d")!;
    ctx.drawImage(src, 0, 0, w, h);
    const lw = Math.max(2, Math.round(Math.max(w, h) / 320));
    ctx.font = `600 ${Math.max(12, lw * 6)}px "Bricolage Grotesque Variable", sans-serif`;
    for (const d of dets) {
      const [x1, y1, x2, y2] = [d.box[0] * w, d.box[1] * h, d.box[2] * w, d.box[3] * h];
      const col = colors[d.cls] ?? "#22d3ee";
      ctx.strokeStyle = col;
      ctx.lineWidth = lw;
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      const label = `${model.class_names[d.cls] ?? d.cls} ${(d.score * 100).toFixed(0)}%`;
      const tw = ctx.measureText(label).width + lw * 4;
      const th = lw * 9;
      ctx.fillStyle = col;
      ctx.fillRect(x1 - lw / 2, Math.max(0, y1 - th), tw, th);
      ctx.fillStyle = "#10161a";
      ctx.fillText(label, x1 + lw * 1.5, Math.max(th - lw * 2.5, y1 - lw * 2.5));
    }
  };

  const runImage = async (img: HTMLImageElement) => {
    if (!det) return;
    lastImage.current = img;
    const { dets, ms } = await det.detect(img, img.naturalWidth, img.naturalHeight, confRef.current);
    draw(img, img.naturalWidth, img.naturalHeight, dets);
    setStats({ ms, n: dets.length });
  };

  useEffect(() => {
    if (!camOn) {
      video.current?.srcObject && (video.current.srcObject as MediaStream).getTracks().forEach((t) => t.stop());
      return;
    }
    if (!det) return;
    let stop = false;
    let raf = 0;
    const v = document.createElement("video");
    v.playsInline = true;
    v.muted = true;
    video.current = v;
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } }, audio: false })
      .then(async (stream) => {
        v.srcObject = stream;
        await v.play();
        let frames = 0;
        let t0 = performance.now();
        let fps = 0;
        const loop = async () => {
          if (stop) return;
          const { dets, ms } = await det.detect(v, v.videoWidth, v.videoHeight, confRef.current);
          draw(v, v.videoWidth, v.videoHeight, dets);
          frames++;
          const now = performance.now();
          if (now - t0 > 1000) {
            fps = (frames * 1000) / (now - t0);
            frames = 0;
            t0 = now;
          }
          setStats({ ms, fps, n: dets.length });
          raf = requestAnimationFrame(() => void loop());
        };
        void loop();
      })
      .catch((e: Error) => {
        setError(`Camera unavailable: ${e.message}`);
        setCamOn(false);
      });
    return () => {
      stop = true;
      cancelAnimationFrame(raf);
      (v.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camOn, det]);

  // re-run the still image when the confidence slider moves
  useEffect(() => {
    if (!camOn && lastImage.current && det) void runImage(lastImage.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conf]);

  const onFile = (f: File | undefined) => {
    if (!f) return;
    setCamOn(false);
    const img = new Image();
    img.onload = () => void runImage(img);
    img.src = URL.createObjectURL(f);
  };

  return (
    <section className="stack">
      <div className="row between">
        <h3>Try it in your browser</h3>
        <span className="small muted num">
          {det ? `running on ${det.backend === "webgpu" ? "your GPU (WebGPU)" : "your CPU (WebAssembly)"}` : error ? "" : `loading ${(model.onnx_bytes / 1e6).toFixed(1)} MB`}
        </span>
      </div>
      {!det && !error && <Progress value={loading} />}
      {error && <p className="error">{error}</p>}
      <div className="viewer">
        <canvas ref={canvas} style={{ display: stats ? "block" : "none" }} />
        {!stats && (
          <p style={{ padding: "2rem", textAlign: "center" }}>
            {isTouch ? "Take a photo or start the live camera." : "Pick a photo or start your camera."} Nothing leaves this device.
          </p>
        )}
      </div>
      <div className="row between">
        <div className="row" style={{ gap: "0.5rem" }}>
          {isTouch && (
            <label className={`btn ${det ? "" : "disabled"}`}>
              <Camera size={17} /> Take a photo
              <input type="file" accept="image/*" capture="environment" hidden onChange={(e) => onFile(e.target.files?.[0])} disabled={!det} />
            </label>
          )}
          <label className={`btn secondary ${det ? "" : "disabled"}`}>
            <ImageIcon size={17} /> Choose a photo
            <input type="file" accept="image/*" hidden onChange={(e) => onFile(e.target.files?.[0])} disabled={!det} />
          </label>
          <button className="btn secondary" disabled={!det} onClick={() => setCamOn((x) => !x)}>
            <Video size={17} /> {camOn ? "Stop camera" : "Live camera"}
          </button>
          {!isTouch && <PhoneLinkButton label="Try it on your phone" />}
        </div>
        {stats && (
          <span className="small muted num">
            {stats.n} found in {stats.ms.toFixed(0)} ms{stats.fps ? `, ${stats.fps.toFixed(0)} fps` : ""}
          </span>
        )}
      </div>
      <label className="field" style={{ maxWidth: 360 }}>
        <span className="row between">
          <span>Minimum confidence</span>
          <span className="num">{conf.toFixed(2)}</span>
        </span>
        <input type="range" min={0.05} max={0.95} step={0.05} value={conf} onChange={(e) => setConf(Number(e.target.value))} />
      </label>
    </section>
  );
}

function Integrate({ model }: { model: TrainedModel }) {
  const [tab, setTab] = useState<"api" | "python" | "browser">("api");
  const base = API_BASE || window.location.origin;
  const endpoint = `${base}/api/models/${model.id}/predict`;
  const snippets = {
    api: `curl -X POST "${endpoint}?conf=0.25" \\\n  -F "file=@photo.jpg"`,
    python: `import requests

r = requests.post(
    "${endpoint}",
    params={"conf": 0.25},
    files={"file": open("photo.jpg", "rb")},
)
for d in r.json()["detections"]:
    print(d["class"], d["score"], d["box_px"])`,
    browser: `import * as ort from "onnxruntime-web";

// ${model.imgsz}x${model.imgsz} letterboxed RGB in [0,1], NCHW
const session = await ort.InferenceSession.create("visioncraft-${model.id}.onnx");
const out = await session.run({ images: tensor });
// out.output0: [1, N, 6] = x1, y1, x2, y2, score, class
// classes: ${JSON.stringify(model.class_names)}`,
  };
  return (
    <section className="stack">
      <h3>Use it anywhere</h3>
      <p className="small muted">
        The model is a standard ONNX file with no post-processing step (no NMS): each row of the output is already one final detection.
        It runs in ONNX Runtime on servers, phones, browsers and edge boards.
      </p>
      <div>
        <div className="tabs" role="tablist">
          {(
            [
              ["api", "HTTP"],
              ["python", "Python"],
              ["browser", "JavaScript"],
            ] as const
          ).map(([k, l]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {l}
            </button>
          ))}
        </div>
        <pre className="code">{snippets[tab]}</pre>
      </div>
      <div className="row">
        <a className="btn" href={fileUrl(model.onnx_url)} download>
          Download ONNX ({(model.onnx_bytes / 1e6).toFixed(1)} MB)
        </a>
        <a className="btn secondary" href={fileUrl(model.pt_url)} download>
          PyTorch weights
        </a>
      </div>
    </section>
  );
}

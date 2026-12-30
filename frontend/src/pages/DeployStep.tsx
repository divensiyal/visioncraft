import { useQuery } from "@tanstack/react-query";
import { Camera, Video } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { pct, Progress } from "../components/bits";
import { PhoneLinkButton } from "../components/PhoneLink";
import { Segmented } from "../components/ui";
import { API_BASE, api, fileUrl, type TrainedModel } from "../lib/api";
import { toast } from "../lib/toast";
import { useHidden } from "../lib/undo";
import { Detector, type Detection } from "../lib/detector";
import { useProject } from "./ProjectLayout";

export default function DeployStep() {
  const { project } = useProject();
  const hidden = useHidden();
  const [params, setParams] = useSearchParams();
  const models = useQuery({ queryKey: ["models", project.id], queryFn: () => api.models(project.id) });
  const shown = models.data?.filter((m) => !hidden.has(m.id)) ?? [];
  const model = shown.find((m) => m.id === params.get("model")) ?? shown[0];

  if (models.isLoading) return <p className="muted">Loading…</p>;
  if (!model)
    return (
      <section className="intro">
        <h1>No model yet.</h1>
        <p className="lede">Train one, then try it here on a photo or your live camera.</p>
        <div className="row actions">
          <Link className="btn big" to="../train">
            Train a model
          </Link>
        </div>
      </section>
    );

  return (
    <>
      <header className="page-head">
        <h1>Try it</h1>
        {shown.length > 1 && (
          <select aria-label="Model" value={model.id} onChange={(e) => setParams({ model: e.target.value })}>
            {shown.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}, {new Date(m.created_at).toLocaleDateString()}
              </option>
            ))}
          </select>
        )}
      </header>
      <Playground key={model.id} model={model} colors={project.classes.map((c) => c.color)} />
      <Integrate model={model} />
    </>
  );
}

const isTouch = typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches;

function Playground({ model, colors }: { model: TrainedModel; colors: string[] }) {
  const [det, setDet] = useState<Detector | null>(null);
  const [loading, setLoading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // Every model has its own best cut-off, measured at the end of training.
  const best = model.report.student.conf ?? 0.25;
  const [conf, setConf] = useState(best);
  const [stats, setStats] = useState<{ ms: number; fps?: number; n: number } | null>(null);
  const [camOn, setCamOn] = useState(false);
  const [looking, setLooking] = useState(false);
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
    draw(img, img.naturalWidth, img.naturalHeight, []); // show the photo at once, boxes follow
    setLooking(true);
    setStats((s) => s ?? { ms: 0, n: 0 });
    try {
      const { dets, ms } = await det.detect(img, img.naturalWidth, img.naturalHeight, confRef.current);
      if (lastImage.current !== img) return; // another photo was picked meanwhile
      draw(img, img.naturalWidth, img.naturalHeight, dets);
      setStats({ ms, n: dets.length });
    } catch (e) {
      setStats(null);
      toast.error(`Couldn’t check this photo: ${(e as Error).message}`);
    } finally {
      setLooking(false);
    }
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
    img.onerror = () => toast.error("This browser can’t open that file as a photo.");
    img.src = URL.createObjectURL(f);
  };

  const camera = (
    <button className={`btn ${isTouch ? "secondary" : ""}`} disabled={!det} onClick={() => setCamOn((x) => !x)}>
      <Video size={17} /> {camOn ? "Stop camera" : "Live camera"}
    </button>
  );

  return (
    <section className="playground">
      <div
        className={`viewer ${stats ? "" : "blank"}`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          onFile(Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/")));
        }}
      >
        <canvas ref={canvas} hidden={!stats} />
        {!stats && (
          <div className="viewer-hint">
            {error ? (
              <p>{error}</p>
            ) : det ? (
              <p>{isTouch ? "Take a photo or start the live camera." : "Drop a photo here, or start your camera."}</p>
            ) : (
              <>
                <p>Loading your model, {(model.onnx_bytes / 1e6).toFixed(0)} MB</p>
                <Progress value={loading} />
              </>
            )}
          </div>
        )}
      </div>
      <div className="row between">
        <div className="row">
          {isTouch && (
            <label className={`btn ${det ? "" : "disabled"}`}>
              <Camera size={17} /> Take a photo
              <input type="file" accept="image/*" capture="environment" hidden onChange={(e) => onFile(e.target.files?.[0])} disabled={!det} />
            </label>
          )}
          {camera}
          <label className={`btn secondary ${det ? "" : "disabled"}`}>
            Choose a photo
            <input
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                onFile(e.target.files?.[0]);
                e.target.value = "";
              }}
              disabled={!det}
            />
          </label>
          {!isTouch && <PhoneLinkButton label="Try it on your phone" className="btn ghost" />}
        </div>
        {stats && (
          <span className="muted num" role="status">
            {looking
              ? "Looking…"
              : `${stats.n === 0 ? "Nothing found" : `${stats.n} found`} in ${stats.ms.toFixed(0)} ms${stats.fps ? `, ${stats.fps.toFixed(0)} times a second` : ""}`}
          </span>
        )}
      </div>
      <label className="field confidence">
        <span className="row between">
          Show what it’s at least <span className="num">{pct(conf)} sure of</span>
        </span>
        <input type="range" min={0.05} max={0.95} step={0.01} value={conf} onChange={(e) => setConf(Number(e.target.value))} />
        {stats?.n === 0 && !looking && conf > 0.1 && <span className="small">Slide left to see weaker guesses.</span>}
      </label>
      <p className="muted small">This runs on your own device. Your photos and camera aren’t sent anywhere.</p>
    </section>
  );
}

function Integrate({ model }: { model: TrainedModel }) {
  const [tab, setTab] = useState<"api" | "python" | "browser">("api");
  const base = API_BASE || window.location.origin;
  const endpoint = `${base}/api/models/${model.id}/predict`;
  const snippets = {
    api: `curl -X POST "${endpoint}" \\\n  -F "file=@photo.jpg"`,
    python: `import requests

r = requests.post(
    "${endpoint}",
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
    <details className="options">
      <summary>Use it in your own app</summary>
      <div className="option">
        <div>
          <h3>Model file</h3>
          <p className="muted small">ONNX runs on servers, phones and in browsers. Each row of its output is one finished detection.</p>
        </div>
        <div className="row tight">
          <a className="btn secondary" href={fileUrl(model.onnx_url)} download>
            ONNX, {(model.onnx_bytes / 1e6).toFixed(0)} MB
          </a>
          <a className="btn secondary" href={fileUrl(model.pt_url)} download>
            PyTorch
          </a>
        </div>
      </div>
      <div className="option tall">
        <div>
          <h3>Code</h3>
          <p className="muted small">Send a photo, get back what was found and where.</p>
          <Segmented
            label="Language"
            value={tab}
            onChange={setTab}
            options={[
              { value: "api", label: "curl" },
              { value: "python", label: "Python" },
              { value: "browser", label: "JavaScript" },
            ]}
          />
        </div>
        <pre className="code">{snippets[tab]}</pre>
      </div>
    </details>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

import { LastRunFailed, pct } from "../components/bits";
import { api, type EvalMetrics, type TrainedModel } from "../lib/api";
import { toast } from "../lib/toast";
import { useProject } from "./ProjectLayout";

const BUDGETS = [
  { key: "quick", label: "Quick", note: "25 epochs" },
  { key: "standard", label: "Standard", note: "60 epochs" },
  { key: "max", label: "Thorough", note: "120 epochs" },
];
const SIZES = [
  { key: "yolo26n.pt", label: "Nano", note: "fastest, runs on phones" },
  { key: "yolo26s.pt", label: "Small", note: "more accurate, ~3x slower" },
];

export default function TrainStep() {
  const { project, activeJob, lastJobs, refresh } = useProject();
  const s = project.stats!;
  const [budget, setBudget] = useState("standard");
  const [base, setBase] = useState("yolo26n.pt");
  const [imgsz, setImgsz] = useState(640);
  const models = useQuery({ queryKey: ["models", project.id], queryFn: () => api.models(project.id) });
  const train = useMutation({ mutationFn: () => api.startTrain(project.id, { budget, imgsz, base }), onSuccess: refresh });
  const [exporting, setExporting] = useState(false);
  const qc = useQueryClient();
  const del = useMutation({ mutationFn: (id: string) => api.deleteModel(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["models", project.id] }) });

  return (
    <div className="stack" style={{ gap: "2rem" }}>
      {!activeJob && <LastRunFailed jobs={lastJobs} kind="train" onRetry={() => train.mutate()} retrying={train.isPending} />}
      <div className="two-col">
        <section className="panel stack" style={{ gap: "1.1rem" }}>
          <h3>Train a fast model from your labels</h3>
          <div className="field">
            <span className="small muted">Training time</span>
            <div className="filters">
              {BUDGETS.map((b) => (
                <button key={b.key} className={budget === b.key ? "on" : ""} onClick={() => setBudget(b.key)} title={b.note}>
                  {b.label}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span className="small muted">Model size</span>
            <div className="filters">
              {SIZES.map((b) => (
                <button key={b.key} className={base === b.key ? "on" : ""} onClick={() => setBase(b.key)} title={b.note}>
                  {b.label}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span className="small muted">Input resolution: bigger finds smaller objects but runs slower</span>
            <div className="filters">
              {[416, 640, 960].map((v) => (
                <button key={v} className={imgsz === v ? "on" : ""} onClick={() => setImgsz(v)}>
                  {v} px
                </button>
              ))}
            </div>
          </div>
          <div className="row">
            <button className="btn" disabled={!!activeJob || s.trainable_images === 0 || train.isPending} onClick={() => train.mutate()}>
              Start training
            </button>
            <button
              className="btn secondary"
              disabled={s.trainable_images === 0 || exporting}
              onClick={async () => {
                setExporting(true);
                try {
                  await api.downloadExport(project.id, `${project.name.replace(/[^\w-]+/g, "-")}-yolo.zip`);
                } catch (e) {
                  toast.error(`Couldn’t export: ${(e as Error).message}`);
                } finally {
                  setExporting(false);
                }
              }}
            >
              {exporting ? "Preparing…" : "Download dataset"}
            </button>
          </div>
          {train.isError && <p className="error">{(train.error as Error).message}</p>}
        </section>

        <section className="panel stack" style={{ gap: "0.9rem" }}>
          <h3>Your dataset</h3>
          <dl className="kv">
            <dt>Images ready</dt>
            <dd>
              {s.trainable_images} ({s.by_status.auto_accepted} auto-accepted, {s.by_status.reviewed} checked by you)
            </dd>
            <dt>Boxes</dt>
            <dd>{s.trainable_boxes}</dd>
            <dt>Held out for testing</dt>
            <dd>{s.gold ? `${s.gold} of your checked images` : "chosen when training starts"}</dd>
          </dl>
          {s.trainable_images > 0 && s.trainable_images < 100 && (
            <p className="small notice">
              {s.trainable_images} images is a small dataset, so expect a rough model. 150 to 500 photos of the scenes you care about, with
              the objects at the sizes you will see them, make a big difference.
            </p>
          )}
          {s.by_status.reviewed < 10 && (
            <p className="small notice">
              Check at least 10 images in <Link to="../review">Review</Link> first. Some are held out as a test set, which is what makes the
              accuracy report trustworthy.
            </p>
          )}
          <details className="small muted">
            <summary>How the accuracy report works</summary>
            <p style={{ marginTop: "0.5rem" }}>
              A small YOLO26 model learns only your classes from the labels you approved. The checked images that were held out then grade
              three contenders with the same scoring code: the teacher on a single pass, the teacher’s cross-checked consensus, and your
              new model. Random spot-checks are preferred for the test set, because review-queue images are the ones the teacher found
              hard.
            </p>
          </details>
        </section>
      </div>

      <section className="stack">
        <h2>Models</h2>
        {models.data?.length === 0 && <p className="muted">No models yet.</p>}
        {models.data?.map((m) => <ModelReport key={m.id} m={m} onDelete={() => del.mutate(m.id)} />)}
      </section>
    </div>
  );
}

function Row({ name, m, latency, size, strong }: { name: string; m?: EvalMetrics; latency?: number; size?: string; strong?: boolean }) {
  return (
    <tr className={strong ? "student" : ""}>
      <td>{name}</td>
      <td>{m ? m.map50.toFixed(3) : "–"}</td>
      <td>{m ? m.map50_95.toFixed(3) : "–"}</td>
      <td>{m ? pct(m.precision) : "–"}</td>
      <td>{m ? pct(m.recall) : "–"}</td>
      <td>{latency !== undefined ? `${latency.toFixed(latency < 100 ? 1 : 0)} ms` : "–"}</td>
      <td>{size ?? "–"}</td>
    </tr>
  );
}

function ModelReport({ m, onDelete }: { m: TrainedModel; onDelete: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const r = m.report;
  const t = r.teacher;
  const speedup = t && r.student.latency_ms_cpu ? t.latency_ms_total / r.student.latency_ms_cpu : undefined;
  return (
    <article className="panel stack">
      <div className="row between">
        <div>
          <h3>{m.name}</h3>
          <p className="small muted num">
            {m.base.replace(".pt", "")} at {m.imgsz} px, {r.train.epochs} epochs on {r.train.device === "cpu" ? "CPU" : "GPU"} in{" "}
            {Math.round(r.train.seconds / 60) || "<1"} min, trained on {r.train.dataset.train_images} images ({r.train.dataset.human_images} checked
            by you)
            {r.train.dataset.empty_left_out
              ? `. ${r.train.dataset.empty_left_out} unchecked photos where the teacher found nothing were left out, since they often hide missed objects.`
              : ""}
          </p>
        </div>
        <div className="row">
          <Link className="btn small" to={`../deploy?model=${m.id}`}>
            Try it
          </Link>
          {confirming ? (
            <>
              <button className="btn danger-solid small" onClick={onDelete}>
                Yes, delete
              </button>
              <button className="btn ghost small" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button className="btn ghost small icon danger-hover" aria-label={`Delete ${m.name}`} title="Delete model" onClick={() => setConfirming(true)}>
              <Trash2 size={16} />
            </button>
          )}
        </div>
      </div>

      {speedup && (
        <div className="row" style={{ alignItems: "baseline", gap: "1rem" }}>
          <span className="speedup num">{speedup >= 10 ? Math.round(speedup) : speedup.toFixed(1)}× faster</span>
          <span className="muted">
            than the teacher ensemble it learned from ({r.student.latency_ms_cpu} ms vs {Math.round(t!.latency_ms_total)} ms per image on CPU),
            in a {r.student.onnx_mb} MB file.
          </span>
        </div>
      )}

      {r.gold ? (
        <>
          <div style={{ overflowX: "auto" }}>
            <table className="report">
              <thead>
                <tr>
                  <th>On {r.gold_images} held-out images you checked</th>
                  <th>mAP50</th>
                  <th>mAP50-95</th>
                  <th>Precision</th>
                  <th>Recall</th>
                  <th>Latency</th>
                  <th>Size</th>
                </tr>
              </thead>
              <tbody>
                <Row name="Teacher, single pass" m={r.gold.teacher_single_pass} latency={t?.latency_ms_per_pass} />
                <Row name={`Teacher, ${t?.passes ?? ""}-pass consensus`} m={r.gold.teacher_consensus} latency={t?.latency_ms_total} />
                <Row name="Your model" m={r.gold.student} latency={r.student.latency_ms_cpu} size={`${r.student.onnx_mb} MB`} strong />
              </tbody>
            </table>
          </div>
          <p className="small faint">
            Test set: {r.train.gold.gold_from_audit} random spot-checks and {r.train.gold.gold_from_queue} images from the review queue.
            {r.gold_images < 20 && " With fewer than 20 test images, treat differences of a few points as noise."}
          </p>
        </>
      ) : (
        <p className="small muted">Check some images in Review and retrain to get an accuracy comparison on held-out images.</p>
      )}
    </article>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

import { LastRunFailed, pct } from "../components/bits";
import { Menu, MenuItem, Segmented } from "../components/ui";
import { api, type EvalMetrics, type TrainedModel } from "../lib/api";
import { toast } from "../lib/toast";
import { deleteModel, finishDeletes, useHidden } from "../lib/undo";
import { useProject } from "./ProjectLayout";

const BUDGETS = [
  { value: "quick", label: "Short", epochs: 25 },
  { value: "standard", label: "Normal", epochs: 60 },
  { value: "max", label: "Long", epochs: 120 },
];
const SIZES = [
  { value: "yolo26n.pt", label: "Small", about: "Fast enough for live video on a phone.", cost: 1 },
  { value: "yolo26s.pt", label: "Bigger", about: "Finds more, but runs about three times slower.", cost: 2.6 },
];
const DETAIL = [
  { value: 0, label: "Automatic" },
  { value: 640, label: "640 px" },
  { value: 960, label: "960 px" },
];
const ENOUGH_PHOTOS = 100;
const ENOUGH_CHECKED = 10;
const MANY_MISSED = 0.15; // share of photos with nothing found that is worth mentioning

export default function TrainStep() {
  const { project, activeJob, lastJobs, refresh } = useProject();
  const qc = useQueryClient();
  const hidden = useHidden();
  const s = project.stats!;
  const [budget, setBudget] = useState("standard");
  const [base, setBase] = useState(SIZES[0].value);
  const [imgsz, setImgsz] = useState(0);
  const info = useQuery({ queryKey: ["info"], queryFn: api.info, staleTime: 60_000 });
  const models = useQuery({ queryKey: ["models", project.id], queryFn: () => api.models(project.id) });
  const shown = models.data?.filter((m) => !hidden.has(m.id)) ?? [];
  const train = useMutation({
    mutationFn: async () => {
      await finishDeletes();
      return api.startTrain(project.id, { budget, imgsz, base });
    },
    onSuccess: refresh,
  });
  const [exporting, setExporting] = useState(false);
  const exportDataset = async () => {
    setExporting(true);
    try {
      await api.downloadExport(project.id, `${project.name.replace(/[^\w-]+/g, "-")}-yolo.zip`);
    } catch (e) {
      toast.error(`Couldn’t download: ${(e as Error).message}`);
    } finally {
      setExporting(false);
    }
  };

  const size = SIZES.find((x) => x.value === base)!;
  const epochs = BUDGETS.find((b) => b.value === budget)!.epochs;
  const minutes = (() => {
    const perImage = info.data?.worker.gpu ? 0.012 : 0.11; // seconds, small model at 640 px
    return 2 + (s.trainable_images * epochs * perImage * size.cost * ((imgsz || 640) / 640) ** 2) / 60;
  })();
  const toCheck = s.by_status.needs_review + s.audit_pending;
  const ready = s.trainable_boxes > 0;

  // One piece of advice at a time: whichever would help the model most.
  const advice = !ready ? null : s.nothing_found > MANY_MISSED * s.total ? (
    <>
      Nothing was found in {s.nothing_found} photos, so most of them are left out. <Link to="..?show=empty">Look at them</Link> and draw the boxes that are missing.
    </>
  ) : s.trainable_images < ENOUGH_PHOTOS ? (
    <>
      More photos would help the most. <Link to="..">Add some</Link> to get to {ENOUGH_PHOTOS} or more.
    </>
  ) : s.by_status.reviewed < ENOUGH_CHECKED && toCheck > 0 ? (
    <>
      <Link to="../review">Check {ENOUGH_CHECKED} photos</Link> first to get a real score: some are set aside to test the model.
    </>
  ) : null;

  return (
    <>
      <section className="intro">
        <h1>{ready ? `Train on ${s.trainable_images} photo${s.trainable_images === 1 ? "" : "s"}.` : "Nothing to train on yet."}</h1>
        <p className="lede num">
          {ready
            ? `${s.trainable_boxes} ${project.classes.length === 1 ? `${project.classes[0].name} ` : ""}box${s.trainable_boxes === 1 ? "" : "es"} to learn from. You get a small model that runs in the browser and on a phone.`
            : s.nothing_found
              ? "None of your labelled photos has a box. Draw a few yourself, or try a simpler word on the Label page."
              : "Label your photos first."}
        </p>
        {!activeJob && <LastRunFailed jobs={lastJobs} kind="train" onRetry={() => train.mutate()} retrying={train.isPending} />}
        <div className="row actions">
          {ready ? (
            <button className="btn big" disabled={!!activeJob || train.isPending} onClick={() => train.mutate()}>
              {activeJob?.kind === "train" ? "Training…" : shown.length ? "Train again" : "Start training"}
            </button>
          ) : (
            <Link className="btn big" to={s.nothing_found ? "..?show=empty" : s.total ? "../label" : ".."}>
              {s.nothing_found ? "Draw boxes" : s.total ? "Label photos" : "Add photos"}
            </Link>
          )}
          {ready && !activeJob && <span className="muted">Takes about {Math.max(3, Math.round(minutes / 5) * 5 || 3)} minutes. Keep this page open meanwhile.</span>}
        </div>
        {advice && <p className="muted">{advice}</p>}
        {train.isError && <p className="error">{(train.error as Error).message}</p>}
      </section>

      {shown.length > 0 && (
        <section className="models">
          <h2>Your models</h2>
          {shown.map((m) => (
            <ModelRow key={m.id} m={m} onDelete={() => deleteModel(qc, project.id, m)} />
          ))}
        </section>
      )}

      <details className="options">
        <summary>Options</summary>
        <div className="option">
          <div>
            <h3>Training time</h3>
            <p className="muted small">{epochs} rounds over your photos.</p>
          </div>
          <Segmented label="Training time" value={budget} onChange={setBudget} options={BUDGETS} />
        </div>
        <div className="option">
          <div>
            <h3>Model size</h3>
            <p className="muted small">{size.about}</p>
          </div>
          <Segmented label="Model size" value={base} onChange={setBase} options={SIZES} />
        </div>
        <div className="option">
          <div>
            <h3>Photo detail</h3>
            <p className="muted small">More detail finds smaller things but runs slower. Automatic looks at the size of your boxes.</p>
          </div>
          <Segmented label="Photo detail" value={imgsz} onChange={setImgsz} options={DETAIL} />
        </div>
        <div className="option">
          <div>
            <h3>Training data</h3>
            <p className="muted small">Your photos and boxes as a YOLO dataset, to train somewhere else.</p>
          </div>
          <button className="btn secondary" disabled={!ready || exporting} onClick={() => void exportDataset()}>
            {exporting ? "Preparing…" : "Download"}
          </button>
        </div>
      </details>
    </>
  );
}

function ModelRow({ m, onDelete }: { m: TrainedModel; onDelete: () => void }) {
  const r = m.report;
  const g = r.gold?.student;
  return (
    <article className="model">
      <div className="model-main">
        <h3>{m.name}</h3>
        {g ? (
          <p>
            Finds <strong>{pct(g.recall)}</strong> of objects, and <strong>{pct(g.precision)}</strong> of what it finds is right.
            <span className="muted"> Tested on {r.gold_images} photos you checked.</span>
          </p>
        ) : (
          // No number here on purpose: scored on its own automatic labels, a model looks far
          // better than it is (docs/BENCHMARKS.md, section 3).
          <p className="muted">
            Not tested yet. <Link to="../review">Check 10 photos</Link> and train again to get a real score.
          </p>
        )}
      </div>
      <div className="row tight">
        <Link className="btn secondary" to={`../deploy?model=${m.id}`}>
          Try it
        </Link>
        <Menu label={`Options for ${m.name}`} className="btn ghost icon" trigger={<MoreHorizontal size={18} />}>
          {(close) => (
            <MenuItem
              icon={<Trash2 size={16} />}
              danger
              onClick={() => {
                close();
                onDelete();
              }}
            >
              Delete model
            </MenuItem>
          )}
        </Menu>
      </div>
      <details className="model-details">
        <summary>Details</summary>
        <p className="muted small num">
          {m.base.replace(".pt", "")} at {m.imgsz} px, {r.train.epochs} rounds in {Math.max(1, Math.round(r.train.seconds / 60))} min. Learned from{" "}
          {r.train.dataset.train_images} photos with {r.train.dataset.boxes} boxes. {r.student.onnx_mb} MB
          {r.student.latency_ms_cpu ? `, ${Math.round(r.student.latency_ms_cpu)} ms per photo on a server CPU` : ""}.
        </p>
        {r.gold && (
          <div className="scroll-x">
            <table className="report">
              <thead>
                <tr>
                  <th>On your {r.gold_images} checked photos</th>
                  <th>mAP50</th>
                  <th>mAP50-95</th>
                  <th>Precision</th>
                  <th>Recall</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                <Row name="Big model, one look" m={r.gold.teacher_single_pass} ms={r.teacher?.latency_ms_per_pass} />
                <Row name="Big model, compared looks" m={r.gold.teacher_consensus} ms={r.teacher?.latency_ms_total} />
                <Row name="Your model" m={g} ms={r.student.latency_ms_cpu} strong />
              </tbody>
            </table>
          </div>
        )}
        {r.gold_images > 0 && r.gold_images < 20 && <p className="muted small">With fewer than 20 test photos, a few points of difference mean little.</p>}
      </details>
    </article>
  );
}

function Row({ name, m, ms, strong }: { name: string; m?: EvalMetrics; ms?: number; strong?: boolean }) {
  return (
    <tr className={strong ? "strong" : ""}>
      <td>{name}</td>
      <td>{m ? m.map50.toFixed(2) : "–"}</td>
      <td>{m ? m.map50_95.toFixed(2) : "–"}</td>
      <td>{m ? pct(m.precision) : "–"}</td>
      <td>{m ? pct(m.recall) : "–"}</td>
      <td>{ms !== undefined ? `${Math.round(ms)} ms` : "–"}</td>
    </tr>
  );
}

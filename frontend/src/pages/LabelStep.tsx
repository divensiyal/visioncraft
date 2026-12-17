import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";

import { LastRunFailed, pct } from "../components/bits";
import { api, type ClassInput, type ProjectSettings } from "../lib/api";
import { useProject } from "./ProjectLayout";

// Words the vision-language teachers read in more than one way. The class name is what
// they are prompted with, so a vague name gives vague labels ("football" can mean the
// ball, an American football, or the whole match).
const AMBIGUOUS: Record<string, string[]> = {
  football: ["soccer ball", "american football"],
  ball: ["soccer ball", "tennis ball", "basketball"],
  mouse: ["computer mouse"],
  bat: ["cricket bat", "baseball bat"],
  glasses: ["eyeglasses", "drinking glass"],
  crane: ["construction crane"],
  tank: ["water tank", "army tank"],
  light: ["traffic light", "street lamp"],
  plant: ["potted plant"],
  phone: ["mobile phone"],
  bottle: ["plastic bottle", "glass bottle"],
  helmet: ["hard hat", "motorcycle helmet"],
};

const PRESETS: { key: ProjectSettings["preset"]; name: string; secPerImg: number }[] = [
  { key: "fast", name: "Quick look", secPerImg: 0.3 },
  { key: "balanced", name: "Cross-check", secPerImg: 1.1 },
  { key: "thorough", name: "Second opinion", secPerImg: 3.2 },
];

export default function LabelStep() {
  const { project, activeJob, lastJobs, refresh } = useProject();
  const qc = useQueryClient();
  const info = useQuery({ queryKey: ["info"], queryFn: api.info, staleTime: 60_000 });
  const s = project.stats!;

  // ---- classes editor
  const [classes, setClasses] = useState<ClassInput[]>([]);
  useEffect(() => {
    setClasses(project.classes.map((c) => ({ id: c.id, name: c.name, prompts: c.prompts.slice(1) })));
  }, [project.classes]);
  const dirty = useMemo(
    () => JSON.stringify(classes) !== JSON.stringify(project.classes.map((c) => ({ id: c.id, name: c.name, prompts: c.prompts.slice(1) }))),
    [classes, project.classes],
  );
  const saveClasses = useMutation({
    mutationFn: () => api.putClasses(project.id, classes.filter((c) => c.name.trim())),
    onSuccess: (p) => {
      qc.setQueryData(["project", project.id], p);
      refresh();
    },
  });

  // ---- run
  const [preset, setPreset] = useState(project.settings.preset);
  const label = useMutation({
    mutationFn: (scope: "new" | "stale" | "all") => api.startLabel(project.id, { scope, preset }),
    onSuccess: () => {
      void api.patchProject(project.id, { settings: { preset } });
      refresh();
    },
  });
  const unlabelled = s.by_status.new;
  const remote = info.data?.worker.name === "modal";
  const estimate = (n: number) => {
    // cloud workers run several containers in parallel; GPUs are much faster per image
    const per = PRESETS.find((p) => p.key === preset)!.secPerImg / (remote ? (info.data?.worker.gpu ? 8 : 3) : 1);
    const sec = n * per;
    return sec < 90 ? `about ${Math.max(5, Math.round(sec / 5) * 5)} s` : `about ${Math.round(sec / 60)} min`;
  };

  // ---- thresholds (live preview, nothing saved until Apply)
  const [accept, setAccept] = useState(project.settings.accept_threshold);
  const [reject, setReject] = useState(project.settings.reject_threshold);
  useEffect(() => {
    setAccept(project.settings.accept_threshold);
    setReject(project.settings.reject_threshold);
  }, [project.settings.accept_threshold, project.settings.reject_threshold]);
  const [debounced, setDebounced] = useState({ accept, reject });
  useEffect(() => {
    const t = setTimeout(() => setDebounced({ accept, reject }), 180);
    return () => clearTimeout(t);
  }, [accept, reject]);
  const preview = useQuery({
    queryKey: ["preview", project.id, debounced, s.total - s.by_status.new],
    queryFn: () => api.thresholdPreview(project.id, debounced.accept, debounced.reject),
    enabled: s.total - s.by_status.new > 0,
    placeholderData: (prev) => prev,
  });
  const changed = accept !== project.settings.accept_threshold || reject !== project.settings.reject_threshold;
  const applyThresholds = useMutation({
    mutationFn: () => api.patchProject(project.id, { settings: { accept_threshold: accept, reject_threshold: reject } }),
    onSuccess: (p) => {
      qc.setQueryData(["project", project.id], p);
      void qc.invalidateQueries({ queryKey: ["images", project.id] });
      void qc.invalidateQueries({ queryKey: ["queue", project.id] });
    },
  });

  const quality = useQuery({ queryKey: ["quality", project.id, s.by_status.reviewed], queryFn: () => api.quality(project.id) });
  const lastLabel = lastJobs.find((j) => j.kind === "label" && j.status === "succeeded");

  const auto = preview.data?.auto_accepted ?? s.by_status.auto_accepted;
  const review = preview.data?.needs_review ?? s.by_status.needs_review;
  const checked = s.by_status.reviewed;
  const sum = Math.max(auto + review + checked, 1);

  return (
    <div className="stack" style={{ gap: "1.25rem" }}>
      {!activeJob && <LastRunFailed jobs={lastJobs} kind="label" onRetry={() => label.mutate("new")} retrying={label.isPending} />}
      <div className="two-col">
      <div className="stack" style={{ gap: "1.5rem" }}>
        <section className="panel stack">
          <div className="stack" style={{ gap: "0.2rem" }}>
            <h3>What to find</h3>
            <p className="small muted">
              One row per kind of object, named the way you would describe it in a photo (“soccer ball”, not “football”). Other names in
              “also called” each add a vote, which makes labels more trustworthy.
            </p>
          </div>
          {classes.map((c, i) => (
            <div className="class-block" key={c.id ?? `new-${i}`}>
            <div className="class-row">
              <span className="swatch" style={{ background: project.classes.find((x) => x.id === c.id)?.color ?? "var(--rule)" }} />
              <input
                type="text"
                aria-label="Class name"
                value={c.name}
                onChange={(e) => setClasses((all) => all.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
              />
              <input
                type="text"
                aria-label={`Other ways to describe ${c.name}`}
                placeholder="also called… (comma separated)"
                value={c.prompts.join(", ")}
                onChange={(e) =>
                  setClasses((all) => all.map((x, j) => (j === i ? { ...x, prompts: e.target.value.split(",").map((p) => p.trimStart()) } : x)))
                }
              />
              <button className="btn ghost" aria-label={`Remove ${c.name}`} onClick={() => setClasses((all) => all.filter((_, j) => j !== i))}>
                <X size={16} />
              </button>
            </div>
            {AMBIGUOUS[c.name.trim().toLowerCase()] && (
              <p className="class-hint small">
                The models can read “{c.name.trim()}” in more than one way. A more specific name gives cleaner labels:{" "}
                {AMBIGUOUS[c.name.trim().toLowerCase()].map((alt) => (
                  <button
                    key={alt}
                    className="example"
                    onClick={() => setClasses((all) => all.map((x, j) => (j === i ? { ...x, name: alt } : x)))}
                  >
                    {alt}
                  </button>
                ))}
              </p>
            )}
            </div>
          ))}
          <div className="row between">
            <button className="btn ghost small" onClick={() => setClasses((all) => [...all, { name: "", prompts: [] }])}>
              <Plus size={16} /> Add a class
            </button>
            <button className="btn small" disabled={!dirty || saveClasses.isPending} onClick={() => saveClasses.mutate()}>
              Save classes
            </button>
          </div>
          {saveClasses.isError && <p className="error">{(saveClasses.error as Error).message}</p>}
        </section>

        <section className="panel stack">
          <h3>How carefully to look</h3>
          <div className="presets" role="radiogroup">
            {PRESETS.map((p) => (
              <label key={p.key} className={`preset ${preset === p.key ? "on" : ""}`}>
                <input type="radio" name="preset" checked={preset === p.key} onChange={() => setPreset(p.key)} />
                <span style={{ fontWeight: 600 }}>{p.name}</span>
                <span className="desc">{info.data?.presets[p.key]}</span>
              </label>
            ))}
          </div>
          <div className="row">
            <button className="btn" disabled={!!activeJob || unlabelled === 0 || dirty || label.isPending} onClick={() => label.mutate("new")}>
              {unlabelled === 0 ? "Everything is labelled" : `Label ${unlabelled} new image${unlabelled === 1 ? "" : "s"}`}
            </button>
            {s.stale > 0 && (
              <button className="btn secondary" disabled={!!activeJob || dirty} onClick={() => label.mutate("stale")}>
                Re-label {s.stale} outdated
              </button>
            )}
            {unlabelled > 0 && <span className="small muted">{estimate(unlabelled)} on {remote ? info.data?.worker.device : "this server"}</span>}
          </div>
          {dirty && <p className="small muted">Save your class changes before labeling.</p>}
          {label.isError && <p className="error">{(label.error as Error).message}</p>}
          {s.total === 0 && (
            <p className="small muted">
              <Link to="..">Upload some images</Link> first.
            </p>
          )}
        </section>
      </div>

      <div className="stack" style={{ gap: "1.5rem" }}>
        <section className="panel stack">
          <div className="stack" style={{ gap: "0.2rem" }}>
            <h3>Which labels to trust</h3>
            <p className="small muted">Confident boxes go straight to training, doubtful ones come to you, weak ones are dropped.</p>
          </div>
          <div className="triage-bar" aria-label="Image triage">
            {auto > 0 && (
              <div className="auto" style={{ flexGrow: auto / sum }}>
                {auto} auto
              </div>
            )}
            {review > 0 && (
              <div className="review" style={{ flexGrow: review / sum }}>
                {review} for you
              </div>
            )}
            {checked > 0 && (
              <div className="done" style={{ flexGrow: checked / sum }}>
                {checked} checked
              </div>
            )}
          </div>
          <label className="field">
            <span className="row between">
              <span>Accept a box automatically above</span>
              <span className="num">{accept.toFixed(2)}</span>
            </span>
            <input type="range" min={0.2} max={0.95} step={0.01} value={accept} onChange={(e) => setAccept(Math.max(Number(e.target.value), reject + 0.02))} />
          </label>
          <label className="field">
            <span className="row between">
              <span>Drop a box below</span>
              <span className="num">{reject.toFixed(2)}</span>
            </span>
            <input type="range" min={0.02} max={0.6} step={0.01} value={reject} onChange={(e) => setReject(Math.min(Number(e.target.value), accept - 0.02))} />
          </label>
          <div className="row between">
            <span className="small muted num">
              {preview.data ? `${preview.data.accepted_boxes} box${preview.data.accepted_boxes === 1 ? "" : "es"} would go straight to training` : ""}
            </span>
            {changed && (
              <span className="row" style={{ gap: "0.4rem" }}>
                <button
                  className="btn ghost small"
                  onClick={() => {
                    setAccept(project.settings.accept_threshold);
                    setReject(project.settings.reject_threshold);
                  }}
                >
                  Reset
                </button>
                <button className="btn small" disabled={applyThresholds.isPending} onClick={() => applyThresholds.mutate()}>
                  Apply new thresholds
                </button>
              </span>
            )}
          </div>
        </section>

        <section className="panel stack">
          <h3>How good are the auto-labels?</h3>
          {quality.data?.audit ? (
            <>
              <div className="row" style={{ alignItems: "baseline", gap: "1rem" }}>
                <span className="big-stat">{pct(quality.data.audit.precision)}</span>
                <span className="muted">
                  of auto-accepted boxes were right in your spot-checks (95% range {pct(quality.data.audit.precision_ci95?.[0])} to{" "}
                  {pct(quality.data.audit.precision_ci95?.[1])}).
                </span>
              </div>
              <p className="small muted">
                They found {pct(quality.data.audit.recall)} of the objects you marked. Spot-checks are random, so this holds for the images
                nobody looks at too.
              </p>
            </>
          ) : (
            <p className="muted small">
              Check a few images in <Link to="../review">Review</Link> to see an estimate here. A random sample of auto-accepted images is
              mixed into the queue for this.
            </p>
          )}
          {quality.data?.reviewed && (
            <dl className="kv">
              <dt>Images you checked</dt>
              <dd>{quality.data.reviewed.n_images}</dd>
              <dt>Suggestions you kept</dt>
              <dd>{pct(quality.data.reviewed.precision)}</dd>
              <dt>Objects the models had found</dt>
              <dd>{pct(quality.data.reviewed.recall)}</dd>
              <dt>Boxes you added</dt>
              <dd>{quality.data.reviewed.added}</dd>
            </dl>
          )}
          {lastLabel?.result && (
            <p className="small faint num">
              Last run: {String(lastLabel.result.labelled)} images in {String(lastLabel.result.seconds)} s ({String(lastLabel.result.preset)},{" "}
              {String(lastLabel.result.device)}).
            </p>
          )}
        </section>
      </div>
      </div>
    </div>
  );
}

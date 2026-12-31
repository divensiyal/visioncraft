import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";

import { LastRunFailed, pct } from "../components/bits";
import { Segmented } from "../components/ui";
import { splitWords, WordSlot } from "../components/WordSlot";
import { api, type ClassInput, type LabelClass, type ProjectSettings } from "../lib/api";
import { toast } from "../lib/toast";
import { finishDeletes } from "../lib/undo";
import { useProject } from "./ProjectLayout";

// Words the labelling models read in more than one way. The class name is what they are
// asked for, so a vague name gives vague labels ("football" can mean the ball, an American
// football, or the whole match).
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

const PRESETS: { value: ProjectSettings["preset"]; label: string; about: string; secPerImg: number }[] = [
  { value: "fast", label: "Quick", about: "Compares fewer looks at each photo. Expect more photos to check by hand.", secPerImg: 0.4 },
  { value: "balanced", label: "Normal", about: "Looks at each photo in several ways and compares the answers.", secPerImg: 1.2 },
  { value: "thorough", label: "Careful", about: "Adds a second, bigger model. Best labels, about three times slower.", secPerImg: 3.3 },
];

const toInput = (c: LabelClass): ClassInput => ({ id: c.id, name: c.name, prompts: c.prompts.slice(1) });

export default function LabelStep() {
  const { project, activeJob, lastJobs, refresh } = useProject();
  const qc = useQueryClient();
  const info = useQuery({ queryKey: ["info"], queryFn: api.info, staleTime: 60_000 });
  const s = project.stats!;
  const classes = project.classes;

  // ---- what to find: every change to the sentence is saved right away
  const saveClasses = useMutation({
    mutationFn: (next: ClassInput[]) => api.putClasses(project.id, next),
    onSuccess: (p) => {
      qc.setQueryData(["project", project.id], p);
      for (const k of ["images", "queue"]) void qc.invalidateQueries({ queryKey: [k, project.id] });
      refresh();
    },
    onError: (e) => toast.error(`Couldn’t save: ${(e as Error).message}`),
  });
  // Removing a class deletes its boxes, so it waits for the undo window like any other delete.
  const [removing, setRemoving] = useState<number[]>([]);
  const shown = classes.filter((c) => !removing.includes(c.id));
  const save = (next: LabelClass[] | ClassInput[]) => saveClasses.mutate(next.map((c) => ("position" in c ? toInput(c) : c)));
  const removeClass = (id: number) => {
    const c = classes.find((x) => x.id === id);
    if (!c) return;
    if (!s.total || s.by_status.new === s.total) {
      save(classes.filter((x) => x.id !== id)); // nothing labelled yet, nothing to lose
      return;
    }
    setRemoving((r) => [...r, id]);
    const back = () => setRemoving((r) => r.filter((x) => x !== id));
    const timer = setTimeout(() => saveClasses.mutate(classes.filter((x) => x.id !== id).map(toInput), { onSettled: back }), 8000);
    toast.show({
      message: `“${c.name}” and its boxes deleted`,
      duration: 8000,
      action: {
        label: "Undo",
        run: () => {
          clearTimeout(timer);
          back();
        },
      },
    });
  };
  const [draft, setDraft] = useState("");
  const withNew = (names: string[]) => [...shown.map(toInput), ...names.filter((n) => !shown.some((c) => c.name.toLowerCase() === n)).map((n) => ({ name: n, prompts: [] }))];
  const vague = shown.find((c) => AMBIGUOUS[c.name.trim().toLowerCase()]);

  // ---- run
  const [preset, setPreset] = useState(project.settings.preset);
  const label = useMutation({
    mutationFn: async (scope: "new" | "stale" | "all") => {
      await finishDeletes();
      // a word still being typed counts too; photos labelled without it are looked at again
      const next = withNew(splitWords(draft));
      if (next.length > shown.length) {
        await saveClasses.mutateAsync(next);
        setDraft("");
        scope = "stale";
      }
      return api.startLabel(project.id, { scope, preset });
    },
    onSuccess: () => {
      void api.patchProject(project.id, { settings: { preset } });
      refresh();
    },
  });
  const todo = s.stale || s.by_status.new;
  const remote = info.data?.worker.name === "modal";
  const estimate = (n: number) => {
    // cloud workers run several containers in parallel; GPUs are much faster per image
    const per = PRESETS.find((p) => p.value === preset)!.secPerImg / (remote ? (info.data?.worker.gpu ? 8 : 3) : 1);
    const sec = 25 + n * per; // plus starting up
    return sec < 90 ? "about a minute" : `about ${Math.round(sec / 60)} minutes`;
  };

  const auto = s.by_status.auto_accepted + s.by_status.reviewed;
  const review = s.by_status.needs_review;
  const labelled = auto + review;
  const quality = useQuery({ queryKey: ["quality", project.id, s.by_status.reviewed], queryFn: () => api.quality(project.id) });
  const audit = quality.data?.audit;

  return (
    <>
      <section className="intro">
        <h1 className="sentence">
          Find{" "}
          <WordSlot
            words={shown.map((c) => ({ key: String(c.id), text: c.name, color: c.color }))}
            draft={draft}
            onDraft={setDraft}
            onAdd={(names) => save(withNew(names))}
            onBlur={() => {
              const names = splitWords(draft);
              setDraft("");
              if (withNew(names).length > shown.length) save(withNew(names));
            }}
            onRemove={(k) => removeClass(Number(k))}
            label="What to find. Separate several things with commas."
            empty="something"
          />{" "}
          in {s.total === 1 ? "1 photo" : `${s.total} photos`}.
        </h1>
        {vague && (
          <p className="lede">
            “{vague.name}” can mean more than one thing. Better:{" "}
            {AMBIGUOUS[vague.name.trim().toLowerCase()].map((alt) => (
              <button key={alt} className="link" onClick={() => save(classes.map((c) => (c.id === vague.id ? { ...toInput(c), name: alt } : toInput(c))))}>
                {alt}
              </button>
            ))}
          </p>
        )}

        {!activeJob && <LastRunFailed jobs={lastJobs} kind="label" onRetry={() => label.mutate("new")} retrying={label.isPending} />}

        {labelled > 0 && (
          <div className="triage">
            <div className="triage-bar" aria-hidden>
              <i className="done" style={{ flexGrow: auto }} />
              {review > 0 && <i className="look" style={{ flexGrow: review }} />}
              {s.by_status.new > 0 && <i style={{ flexGrow: s.by_status.new }} />}
            </div>
            <p className="num">
              <strong>{auto}</strong> labelled
              {review > 0 && (
                <>
                  , <strong className="look">{review}</strong> to check
                </>
              )}
              {s.by_status.new > 0 && `, ${s.by_status.new} not labelled yet`}.
              {audit && audit.kept + audit.removed_or_moved > 0 && (
                <span className="muted"> {pct(audit.precision)} of the automatic boxes you checked were right.</span>
              )}
            </p>
          </div>
        )}

        <div className="row actions">
          {s.total === 0 ? (
            <Link className="btn big" to="..">
              Add photos first
            </Link>
          ) : todo > 0 ? (
            <button
              className="btn big"
              disabled={!!activeJob || !withNew(splitWords(draft)).length || label.isPending || saveClasses.isPending || removing.length > 0}
              onMouseDown={(e) => e.preventDefault()} // the text box keeps the cursor, so nothing moves before the click lands
              onClick={() => label.mutate(s.stale ? "stale" : "new")}
            >
              {activeJob?.kind === "label" ? "Labelling…" : s.stale ? `Label ${s.stale} photos again` : `Label ${s.by_status.new} photo${s.by_status.new === 1 ? "" : "s"}`}
            </button>
          ) : review > 0 ? (
            <Link className="btn big" to="../review">
              Check photos
            </Link>
          ) : (
            <Link className="btn big" to="../train">
              Train a model
            </Link>
          )}
          {todo > 0 && !activeJob && (
            <span className="muted">
              Takes {estimate(todo)}.{s.stale > 0 && " Photos you checked keep their boxes."}
            </span>
          )}
          {todo === 0 && review > 0 && (
            <Link className="link" to="../train">
              or train right away
            </Link>
          )}
        </div>
        {todo === 0 && review > 20 && <p className="muted">You don’t have to check them all. 10 to 20 already help, and training uses the sure boxes of the rest.</p>}
        {label.isError && <p className="error">{(label.error as Error).message}</p>}
      </section>

      <details className="options">
        <summary>Options</summary>
        <div className="option">
          <div>
            <h3>How carefully to look</h3>
            <p className="muted small">{PRESETS.find((p) => p.value === preset)!.about}</p>
          </div>
          <Segmented label="How carefully to look" value={preset} onChange={setPreset} options={PRESETS} />
        </div>
        {labelled > 0 && todo === 0 && (
          <div className="option">
            <div>
              <h3>Label again</h3>
              <p className="muted small">New boxes for every photo, except the ones you checked. Takes {estimate(s.by_status.auto_accepted + review)}.</p>
            </div>
            <button className="btn secondary" disabled={!!activeJob || label.isPending || s.by_status.auto_accepted + review === 0} onClick={() => label.mutate("all")}>
              Label again
            </button>
          </div>
        )}
        {classes.map((c) => (
          <OtherNames key={c.id} c={c} onSave={(prompts) => save(classes.map((x) => (x.id === c.id ? { ...toInput(x), prompts } : toInput(x))))} />
        ))}
        {labelled > 0 && <Trust />}
      </details>
    </>
  );
}

function OtherNames({ c, onSave }: { c: LabelClass; onSave: (prompts: string[]) => void }) {
  const saved = c.prompts.slice(1).join(", ");
  const [value, setValue] = useState(saved);
  useEffect(() => setValue(saved), [saved]);
  const commit = () => {
    if (value.trim() !== saved) onSave(value.split(",").map((x) => x.trim()).filter(Boolean));
  };
  return (
    <div className="option">
      <div>
        <h3>Other names for “{c.name}”</h3>
        <p className="muted small">Asking in several ways makes labels more reliable.</p>
      </div>
      <input
        type="text"
        aria-label={`Other names for ${c.name}, separated by commas`}
        placeholder="separate with commas"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
    </div>
  );
}

/** The two thresholds, with a live preview of what they would do. */
function Trust() {
  const { project } = useProject();
  const qc = useQueryClient();
  const s = project.stats!;
  const saved = { accept: project.settings.accept_threshold, reject: project.settings.reject_threshold };
  const [t, setT] = useState(saved);
  useEffect(() => setT({ accept: project.settings.accept_threshold, reject: project.settings.reject_threshold }), [project.settings.accept_threshold, project.settings.reject_threshold]);
  const [settled, setSettled] = useState(t);
  useEffect(() => {
    const id = setTimeout(() => setSettled(t), 180);
    return () => clearTimeout(id);
  }, [t]);
  const preview = useQuery({
    queryKey: ["preview", project.id, settled, s.total - s.by_status.new],
    queryFn: () => api.thresholdPreview(project.id, settled.accept, settled.reject),
    placeholderData: (prev) => prev,
  });
  const apply = useMutation({
    mutationFn: () => api.patchProject(project.id, { settings: { accept_threshold: t.accept, reject_threshold: t.reject } }),
    onSuccess: (p) => {
      qc.setQueryData(["project", project.id], p);
      for (const k of ["images", "queue"]) void qc.invalidateQueries({ queryKey: [k, project.id] });
    },
  });
  const changed = useMemo(() => t.accept !== saved.accept || t.reject !== saved.reject, [t, saved.accept, saved.reject]);
  return (
    <div className="option">
      <div>
        <h3>Which boxes to trust</h3>
        <p className="muted small num">
          {preview.data ? `With these settings: ${preview.data.auto_accepted} photos labelled, ${preview.data.needs_review} to check.` : "Boxes in between are the ones you get asked about."}
        </p>
        {changed && (
          <div className="row tight">
            <button className="btn small" disabled={apply.isPending} onClick={() => apply.mutate()}>
              Use these settings
            </button>
            <button className="btn ghost small" onClick={() => setT(saved)}>
              Reset
            </button>
          </div>
        )}
      </div>
      <div className="stack">
        <label className="field">
          <span className="row between">
            Trust a box when it’s at least <span className="num">{pct(t.accept)} sure</span>
          </span>
          <input type="range" min={0.15} max={0.95} step={0.01} value={t.accept} onChange={(e) => setT((x) => ({ ...x, accept: Math.max(Number(e.target.value), x.reject + 0.02) }))} />
        </label>
        <label className="field">
          <span className="row between">
            Ignore a box when it’s less than <span className="num">{pct(t.reject)} sure</span>
          </span>
          <input type="range" min={0.02} max={0.6} step={0.01} value={t.reject} onChange={(e) => setT((x) => ({ ...x, reject: Math.min(Number(e.target.value), x.accept - 0.02) }))} />
        </label>
      </div>
    </div>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import BoxEditor, { type EditorBox } from "../components/BoxEditor";
import { pct } from "../components/bits";
import { api, fileUrl, type ImageDetail } from "../lib/api";
import { useProject } from "./ProjectLayout";

function initialBoxes(d: ImageDetail): EditorBox[] {
  if (d.status === "reviewed" || d.proposals.length === 0) {
    return d.annotations.map((a) => ({ key: `a${a.id}`, class_id: a.class_id, x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, kind: "kept" as const }));
  }
  return d.proposals.map((p, i) => ({
    key: `p${i}`,
    class_id: p.class_id,
    x1: p.x1,
    y1: p.y1,
    x2: p.x2,
    y2: p.y2,
    kind: p.decision === "accept" ? ("kept" as const) : ("suggested" as const),
    conf: p.conf,
    votes: p.votes,
    support: p.support,
    reason: p.reason,
  }));
}

const STATUS_COPY: Record<string, string> = {
  needs_review: "The models disagreed on this image.",
  auto_accepted: "Random spot-check of an auto-accepted image. Fix anything that’s wrong.",
  reviewed: "You already checked this image. Changes replace your earlier labels.",
  new: "Not auto-labelled yet. You can label it by hand.",
  excluded: "Excluded from training.",
};

export default function ReviewStep() {
  const { project, refresh } = useProject();
  const { imageId } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const classes = project.classes;

  const queue = useQuery({ queryKey: ["queue", project.id], queryFn: () => api.reviewQueue(project.id) });
  const currentId = imageId ?? queue.data?.[0]?.id;
  const detail = useQuery({ queryKey: ["image", currentId], queryFn: () => api.image(currentId!), enabled: !!currentId });

  const [boxes, setBoxes] = useState<EditorBox[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [drawClass, setDrawClass] = useState<number | null>(classes[0]?.id ?? null);
  useEffect(() => {
    if (detail.data) {
      setBoxes(initialBoxes(detail.data));
      setSelected(null);
    }
  }, [detail.data]);
  useEffect(() => {
    if (drawClass === null && classes[0]) setDrawClass(classes[0].id);
  }, [classes, drawClass]);

  const queueIds = queue.data?.map((q) => q.id) ?? [];
  const idx = currentId ? queueIds.indexOf(currentId) : -1;
  const goto = useCallback((id: string | undefined) => navigate(id ? `/p/${project.id}/review/${id}` : `/p/${project.id}/review`), [navigate, project.id]);

  const save = useMutation({
    mutationFn: () =>
      api.saveReview(
        currentId!,
        boxes.filter((b) => b.kind === "kept").map(({ class_id, x1, y1, x2, y2 }) => ({ class_id, x1, y1, x2, y2 })),
      ),
    onSuccess: async () => {
      const next = queueIds.filter((id) => id !== currentId)[Math.max(idx, 0)];
      await qc.invalidateQueries({ queryKey: ["queue", project.id] });
      void qc.invalidateQueries({ queryKey: ["images", project.id] });
      void qc.invalidateQueries({ queryKey: ["image", currentId] });
      refresh();
      goto(next);
    },
  });
  const exclude = useMutation({
    mutationFn: () => api.setImageStatus(currentId!, "excluded"),
    onSuccess: async () => {
      const next = queueIds.filter((id) => id !== currentId)[Math.max(idx, 0)];
      await qc.invalidateQueries({ queryKey: ["queue", project.id] });
      void qc.invalidateQueries({ queryKey: ["images", project.id] });
      refresh();
      goto(next);
    },
  });

  const undecided = boxes.filter((b) => b.kind === "suggested").length;
  const sel = boxes.find((b) => b.key === selected);

  // ---- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
      const n = Number(e.key);
      if (n >= 1 && n <= 9 && classes[n - 1]) {
        const cid = classes[n - 1].id;
        if (selected) setBoxes((bs) => bs.map((b) => (b.key === selected ? { ...b, class_id: cid, kind: "kept" } : b)));
        else setDrawClass(cid);
      } else if ((e.key === "Delete" || e.key === "Backspace" || e.key === "n") && selected) {
        e.preventDefault();
        setBoxes((bs) => bs.filter((b) => b.key !== selected));
        setSelected(null);
      } else if (e.key === "y" && selected) {
        setBoxes((bs) => bs.map((b) => (b.key === selected ? { ...b, kind: "kept" } : b)));
      } else if (e.key === "a") {
        setBoxes((bs) => bs.map((b) => ({ ...b, kind: "kept" })));
      } else if (e.key === "Tab" && boxes.length) {
        e.preventDefault();
        const i = boxes.findIndex((b) => b.key === selected);
        setSelected(boxes[(i + (e.shiftKey ? -1 + boxes.length : 1)) % boxes.length].key);
      } else if (e.key === "Escape") {
        setSelected(null);
      } else if (e.key === "Enter" && currentId && !save.isPending) {
        e.preventDefault();
        save.mutate();
      } else if (e.key === "ArrowRight" && idx >= 0 && queueIds[idx + 1]) {
        goto(queueIds[idx + 1]);
      } else if (e.key === "ArrowLeft" && idx > 0) {
        goto(queueIds[idx - 1]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [boxes, classes, selected, currentId, save, idx, queueIds, goto]);

  const sortedBoxes = useMemo(() => [...boxes].sort((a, b) => (a.kind === b.kind ? (b.conf ?? 1) - (a.conf ?? 1) : a.kind === "suggested" ? -1 : 1)), [boxes]);

  if (queue.isLoading) return <p className="muted">Loading…</p>;
  if (!currentId)
    return (
      <div className="empty-state">
        <h2>Nothing to check right now</h2>
        <p>
          {project.stats!.by_status.new > 0
            ? "Some images aren’t labelled yet."
            : "Every image is either confidently labelled or already checked by you."}
        </p>
        <div className="row">
          {project.stats!.by_status.new > 0 && (
            <Link className="btn" to="../label">
              Auto-label images
            </Link>
          )}
          {project.stats!.trainable_images > 0 && (
            <Link className="btn" to="../train">
              Train a model
            </Link>
          )}
        </div>
      </div>
    );

  const d = detail.data;
  return (
    <div className="stack">
      <div className="review">
        <div className="stage">
          {d ? (
            <BoxEditor
              src={fileUrl(d.url)}
              width={d.width}
              height={d.height}
              boxes={boxes}
              classes={classes}
              selected={selected}
              drawClassId={drawClass}
              onChange={setBoxes}
              onSelect={setSelected}
            />
          ) : (
            <span className="muted">Loading image…</span>
          )}
        </div>

        <aside className="side">
          <div className="panel stack" style={{ gap: "0.75rem" }}>
            <div className="row between">
              <h3>{d?.filename ?? "…"}</h3>
              {idx >= 0 && (
                <span className="small muted num">
                  {idx + 1} of {queueIds.length}
                </span>
              )}
            </div>
            {d && <p className="small muted">{STATUS_COPY[d.status]}</p>}
            {d?.stale && <p className="small error">Labelled before your last class change. Re-label to refresh suggestions.</p>}

            <div className="row" style={{ gap: "0.35rem" }} role="radiogroup" aria-label="Class for new boxes">
              {classes.map((c, i) => (
                <button
                  key={c.id}
                  className={`btn small ${drawClass === c.id ? "" : "secondary"}`}
                  style={drawClass === c.id ? { background: c.color, borderColor: c.color, color: "#10161a" } : undefined}
                  onClick={() => {
                    setDrawClass(c.id);
                    if (sel) setBoxes((bs) => bs.map((b) => (b.key === sel.key ? { ...b, class_id: c.id, kind: "kept" } : b)));
                  }}
                  aria-pressed={drawClass === c.id}
                >
                  <kbd>{i + 1}</kbd> {c.name}
                </button>
              ))}
            </div>

            <div className="box-list" aria-label="Boxes">
              {sortedBoxes.length === 0 && (
                <p className="small muted">No boxes. Drag on the image to draw one for each object, or save if there’s truly nothing to find.</p>
              )}
              {sortedBoxes.map((b) => {
                const c = classes.find((x) => x.id === b.class_id);
                return (
                  <div
                    key={b.key}
                    className={`box-item ${b.key === selected ? "selected" : ""} ${b.kind === "suggested" ? "uncertain" : ""}`}
                    onClick={() => setSelected(b.key)}
                  >
                    <span className="swatch" style={{ background: c?.color, width: 10, height: 10 }} />
                    <span>
                      <span style={{ fontWeight: 600 }}>{c?.name}</span>{" "}
                      {b.conf !== undefined ? (
                        <span className="muted num">
                          {pct(b.conf)}
                          {b.votes !== undefined && b.support !== undefined && b.support > 0 ? `, ${b.votes} of ${Math.round(b.votes / b.support)} voters` : ""}
                        </span>
                      ) : (
                        <span className="muted">yours</span>
                      )}
                      {b.conf !== undefined && (
                        <div className="bar" style={{ color: b.kind === "suggested" ? "var(--grease)" : "var(--ok)" }}>
                          <div style={{ width: `${b.conf * 100}%` }} />
                        </div>
                      )}
                    </span>
                    {b.kind === "suggested" ? (
                      <span className="row" style={{ gap: 2 }}>
                        <button className="btn ghost small" title="Keep (Y)" onClick={(e) => { e.stopPropagation(); setBoxes((bs) => bs.map((x) => (x.key === b.key ? { ...x, kind: "kept" } : x))); }}>
                          Keep
                        </button>
                        <button className="btn ghost small" title="Drop (N)" onClick={(e) => { e.stopPropagation(); setBoxes((bs) => bs.filter((x) => x.key !== b.key)); }}>
                          Drop
                        </button>
                      </span>
                    ) : (
                      <button className="btn ghost small" aria-label="Delete box" onClick={(e) => { e.stopPropagation(); setBoxes((bs) => bs.filter((x) => x.key !== b.key)); }}>
                        ✕
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="row between">
              <button className="btn danger small" onClick={() => exclude.mutate()} disabled={!currentId}>
                Exclude image
              </button>
              <button className="btn" onClick={() => save.mutate()} disabled={save.isPending || !d}>
                Save and next
              </button>
            </div>
            {undecided > 0 && (
              <p className="small" style={{ color: "var(--grease)" }}>
                {undecided} doubtful box{undecided > 1 ? "es" : ""} still undecided. Saving drops them.
              </p>
            )}
            {save.isError && <p className="error">{(save.error as Error).message}</p>}
          </div>

          <div className="panel">
            <div className="keys">
              <kbd>drag</kbd>
              <span>draw a new box, anywhere (also inside another box)</span>
              <kbd>edge</kbd>
              <span>click a box’s edge to select it, then drag to move</span>
              <kbd>1–9</kbd>
              <span>set class</span>
              <kbd>Y</kbd>
              <span>keep selected suggestion</span>
              <kbd>N / Del</kbd>
              <span>drop selected box</span>
              <kbd>A</kbd>
              <span>keep all suggestions</span>
              <kbd>Tab</kbd>
              <span>next box</span>
              <kbd>Enter</kbd>
              <span>save and next image</span>
              <kbd>← →</kbd>
              <span>move through the queue</span>
            </div>
          </div>
        </aside>
      </div>

      {queueIds.length > 0 && (
        <div className="filmstrip" aria-label="Review queue">
          {queue.data!.map((q) => (
            <button key={q.id} className={q.id === currentId ? "current" : ""} onClick={() => goto(q.id)} title={q.status === "needs_review" ? `Uncertainty ${pct(q.uncertainty)}` : "Spot-check"}>
              <img src={fileUrl(q.thumb_url)} alt={q.filename} loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

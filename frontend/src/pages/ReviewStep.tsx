import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, CornerDownLeft, EyeOff, Keyboard, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import BoxEditor, { type EditorBox } from "../components/BoxEditor";
import { pct } from "../components/bits";
import { api, type Box, fileUrl, type ImageDetail, type ImageItem } from "../lib/api";
import { deleteImagesWithUndo, useHiddenImages } from "../lib/deletes";
import { toast } from "../lib/toast";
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
  reviewed: "You already checked this image. Saving replaces your earlier labels.",
  new: "Not auto-labelled yet. You can label it by hand.",
  excluded: "Excluded from training.",
};

const KEYS: [string, string][] = [
  ["drag", "draw a box (also inside another box)"],
  ["edge", "click a box’s edge to select it, then drag to move"],
  ["1–9", "set class"],
  ["Y", "keep selected suggestion"],
  ["N / Del", "drop selected box"],
  ["A", "keep all suggestions"],
  ["Tab", "next box"],
  ["Enter", "save and next image"],
  ["← →", "move through the queue"],
  ["?", "show or hide these shortcuts"],
];

const detailQuery = (id: string) => ({ queryKey: ["image", id], queryFn: () => api.image(id), staleTime: 30_000 });

export default function ReviewStep() {
  const { project, activeJob, refresh } = useProject();
  const { imageId } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const hidden = useHiddenImages();
  const classes = project.classes;

  const queue = useQuery({ queryKey: ["queue", project.id], queryFn: () => api.reviewQueue(project.id) });
  const queueItems = useMemo(() => (queue.data ?? []).filter((q) => !hidden.has(q.id)), [queue.data, hidden]);
  const queueIds = useMemo(() => queueItems.map((q) => q.id), [queueItems]);
  const currentId = imageId && !hidden.has(imageId) ? imageId : imageId ? undefined : queueIds[0];
  const detail = useQuery({ ...detailQuery(currentId ?? ""), enabled: !!currentId });

  const [boxes, setBoxes] = useState<EditorBox[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [drawClass, setDrawClass] = useState<number | null>(classes[0]?.id ?? null);
  const [showKeys, setShowKeys] = useState(() => {
    try {
      return localStorage.getItem("vc.showKeys") === "1";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("vc.showKeys", showKeys ? "1" : "0");
    } catch {
      /* private mode */
    }
  }, [showKeys]);

  useEffect(() => {
    if (detail.data) {
      setBoxes(initialBoxes(detail.data));
      setSelected(null);
    }
  }, [detail.data]);
  useEffect(() => {
    if (drawClass === null && classes[0]) setDrawClass(classes[0].id);
  }, [classes, drawClass]);

  const idx = currentId ? queueIds.indexOf(currentId) : -1;
  const goto = useCallback((id: string | undefined) => navigate(id ? `/p/${project.id}/review/${id}` : `/p/${project.id}/review`), [navigate, project.id]);

  // Fetch the next couple of images (labels and pixels) ahead of time, so "Save and next" is instant.
  const upcoming = queueIds.slice(idx + 1, idx + 3).join();
  useEffect(() => {
    for (const id of upcoming ? upcoming.split(",") : []) {
      void qc.prefetchQuery(detailQuery(id)).then(() => {
        const d = qc.getQueryData<ImageDetail>(["image", id]);
        if (d) new Image().src = fileUrl(d.url);
      });
    }
  }, [upcoming, qc]);

  /** Move on right away; the server catches up in the background. */
  const advanceFrom = useCallback(
    (id: string, dropFromQueue: boolean) => {
      const i = queueIds.indexOf(id);
      const rest = queueIds.filter((x) => x !== id);
      if (dropFromQueue) qc.setQueryData<ImageItem[]>(["queue", project.id], (q) => q?.filter((x) => x.id !== id));
      goto(rest[Math.max(i, 0)]);
    },
    [queueIds, qc, project.id, goto],
  );

  const afterChange = (id: string) => {
    void qc.invalidateQueries({ queryKey: ["queue", project.id] });
    void qc.invalidateQueries({ queryKey: ["images", project.id] });
    void qc.invalidateQueries({ queryKey: ["image", id] });
    void qc.invalidateQueries({ queryKey: ["quality", project.id] });
    refresh();
  };

  const save = useMutation({
    mutationFn: (v: { id: string; name: string; boxes: Box[] }) => api.saveReview(v.id, v.boxes),
    onMutate: (v) => advanceFrom(v.id, true),
    onSuccess: (_d, v) => afterChange(v.id),
    onError: (e, v) => {
      toast.error(`Couldn’t save ${v.name}: ${(e as Error).message}`);
      afterChange(v.id);
    },
  });
  const exclude = useMutation({
    mutationFn: (v: { id: string; name: string }) => api.setImageStatus(v.id, "excluded"),
    onMutate: (v) => advanceFrom(v.id, true),
    onSuccess: (_d, v) => {
      afterChange(v.id);
      toast.show({ message: `${v.name} won’t be used for training` });
    },
    onError: (e, v) => {
      toast.error(`Couldn’t exclude ${v.name}: ${(e as Error).message}`);
      afterChange(v.id);
    },
  });

  const d = detail.data;
  const doSave = useCallback(() => {
    if (!d) return;
    save.mutate({
      id: d.id,
      name: d.filename,
      boxes: boxes.filter((b) => b.kind === "kept").map(({ class_id, x1, y1, x2, y2 }) => ({ class_id, x1, y1, x2, y2 })),
    });
  }, [d, boxes, save]);
  const doDelete = () => {
    if (!d) return;
    advanceFrom(d.id, false); // the hidden-images store keeps it out of the queue until it's gone (or undone)
    deleteImagesWithUndo(qc, project.id, [d.id]);
  };

  const undecided = boxes.filter((b) => b.kind === "suggested").length;
  const sel = boxes.find((b) => b.key === selected);

  // ---- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable || t.closest("dialog, .menu")) return;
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
      } else if (e.key === "a" && !e.metaKey && !e.ctrlKey) {
        setBoxes((bs) => bs.map((b) => ({ ...b, kind: "kept" })));
      } else if (e.key === "Tab" && boxes.length) {
        e.preventDefault();
        const i = boxes.findIndex((b) => b.key === selected);
        setSelected(boxes[(i + (e.shiftKey ? -1 + boxes.length : 1)) % boxes.length].key);
      } else if (e.key === "Escape") {
        setSelected(null);
      } else if (e.key === "Enter" && d && t.tagName !== "BUTTON" && t.tagName !== "A") {
        e.preventDefault();
        doSave();
      } else if (e.key === "ArrowRight" && idx >= 0 && queueIds[idx + 1]) {
        goto(queueIds[idx + 1]);
      } else if (e.key === "ArrowLeft" && idx > 0) {
        goto(queueIds[idx - 1]);
      } else if (e.key === "?") {
        setShowKeys((x) => !x);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [boxes, classes, selected, d, doSave, idx, queueIds, goto]);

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
          ) : detail.isError ? (
            <span className="muted">This image is gone. It may have been deleted.</span>
          ) : (
            <span className="muted">Loading image…</span>
          )}
        </div>

        <aside className="side">
          <div className="panel stack" style={{ gap: "0.85rem" }}>
            <div className="row between" style={{ flexWrap: "nowrap" }}>
              <h3 className="ellipsis" title={d?.filename}>
                {d?.filename ?? "…"}
              </h3>
              {idx >= 0 && (
                <span className="row" style={{ gap: 0, flexWrap: "nowrap" }}>
                  <button className="btn ghost small icon" aria-label="Previous image" title="Previous (←)" disabled={idx <= 0} onClick={() => goto(queueIds[idx - 1])}>
                    <ChevronLeft size={17} />
                  </button>
                  <span className="small muted num" style={{ minWidth: "4.5em", textAlign: "center" }}>
                    {idx + 1} of {queueIds.length}
                  </span>
                  <button className="btn ghost small icon" aria-label="Next image" title="Next (→)" disabled={!queueIds[idx + 1]} onClick={() => goto(queueIds[idx + 1])}>
                    <ChevronRight size={17} />
                  </button>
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
              {sortedBoxes.length === 0 && <p className="small muted">No boxes. Drag on the image to draw one for each object, or save if there’s truly nothing to find.</p>}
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
                        <button
                          className="btn ghost small"
                          title="Keep (Y)"
                          onClick={(e) => {
                            e.stopPropagation();
                            setBoxes((bs) => bs.map((x) => (x.key === b.key ? { ...x, kind: "kept" } : x)));
                          }}
                        >
                          Keep
                        </button>
                        <button
                          className="btn ghost small"
                          title="Drop (N)"
                          onClick={(e) => {
                            e.stopPropagation();
                            setBoxes((bs) => bs.filter((x) => x.key !== b.key));
                          }}
                        >
                          Drop
                        </button>
                      </span>
                    ) : (
                      <button
                        className="btn ghost small"
                        aria-label="Delete box"
                        onClick={(e) => {
                          e.stopPropagation();
                          setBoxes((bs) => bs.filter((x) => x.key !== b.key));
                        }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {undecided > 0 && (
              <p className="small" style={{ color: "var(--grease)" }}>
                {undecided} doubtful box{undecided > 1 ? "es" : ""} still undecided. Saving drops them.
              </p>
            )}
            <div className="row between">
              <span className="row" style={{ gap: "0.15rem" }}>
                <button
                  className="btn ghost small icon danger-hover"
                  aria-label="Delete image"
                  title={activeJob ? "Can’t delete while a job is running" : "Delete image (you can undo)"}
                  onClick={doDelete}
                  disabled={!d || !!activeJob}
                >
                  <Trash2 size={17} />
                </button>
                <button className="btn ghost small" title="Keep this image out of training" onClick={() => d && exclude.mutate({ id: d.id, name: d.filename })} disabled={!d}>
                  <EyeOff size={16} /> Exclude
                </button>
              </span>
              <button className="btn" onClick={doSave} disabled={!d}>
                Save and next <CornerDownLeft size={15} style={{ opacity: 0.6 }} />
              </button>
            </div>
          </div>

          <div className="keys-panel">
            <button className="btn ghost small" aria-expanded={showKeys} onClick={() => setShowKeys((x) => !x)}>
              <Keyboard size={16} /> {showKeys ? "Hide shortcuts" : "Keyboard shortcuts"}
            </button>
            {showKeys && (
              <div className="keys">
                {KEYS.map(([k, v]) => (
                  <span key={k} style={{ display: "contents" }}>
                    <kbd>{k}</kbd>
                    <span>{v}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>

      {queueItems.length > 0 && (
        <div className="filmstrip" aria-label="Review queue">
          {queueItems.map((q) => (
            <button key={q.id} className={q.id === currentId ? "current" : ""} onClick={() => goto(q.id)} title={q.status === "needs_review" ? `Uncertainty ${pct(q.uncertainty)}` : "Spot-check"}>
              <img src={fileUrl(q.thumb_url)} alt={q.filename} loading="lazy" decoding="async" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

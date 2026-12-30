import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import BoxEditor, { type EditorBox } from "../components/BoxEditor";
import { pct } from "../components/bits";
import { Dialog } from "../components/ui";
import { api, type Box, fileUrl, type ImageDetail, type ImageItem } from "../lib/api";
import { toast } from "../lib/toast";
import { deleteImages, UNDO_MS, useHidden } from "../lib/undo";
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
  needs_review: "Delete boxes that are wrong and draw any that are missing. The red ones are guesses.",
  auto_accepted: "A random spot-check. Delete boxes that are wrong and draw any that are missing.",
  reviewed: "You checked this one already. Saving replaces your earlier boxes.",
  new: "Not labelled yet. Drag on the photo to draw a box.",
  excluded: "This photo is left out of training. Saving puts it back.",
};

const KEYS: [string, string][] = [
  ["Drag", "draw a box"],
  ["Click an edge", "select a box, then drag to move it"],
  ["1 to 9", "set what it is"],
  ["N or Del", "delete the selected box"],
  ["Tab", "next box"],
  ["Enter", "save and go to the next photo"],
  ["← →", "previous or next photo"],
  ["Ctrl+Z", "undo a delete"],
];

const detailQuery = (id: string) => ({ queryKey: ["image", id], queryFn: () => api.image(id), staleTime: 30_000 });

export default function ReviewStep() {
  const { project, activeJob, refresh } = useProject();
  const { imageId } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const hidden = useHidden();
  const classes = project.classes;

  // Two lists can be worked through here: the usual one, and photos where nothing was found.
  const missed = useSearchParams()[0].get("list") === "empty";
  const queueKey = useMemo(() => (missed ? ["queue", project.id, "empty"] : ["queue", project.id]), [missed, project.id]);
  const queue = useQuery({
    queryKey: queueKey,
    queryFn: async () => (missed ? (await api.images(project.id, { status: "empty", limit: 500 })).items : api.reviewQueue(project.id)),
  });
  const queueItems = useMemo(() => (queue.data ?? []).filter((q) => !hidden.has(q.id)), [queue.data, hidden]);
  const queueIds = useMemo(() => queueItems.map((q) => q.id), [queueItems]);
  const currentId = imageId && !hidden.has(imageId) ? imageId : imageId ? undefined : queueIds[0];
  const detail = useQuery({ ...detailQuery(currentId ?? ""), enabled: !!currentId });

  const [boxes, setBoxes] = useState<EditorBox[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [drawClass, setDrawClass] = useState<number | null>(classes[0]?.id ?? null);
  const [showKeys, setShowKeys] = useState(false);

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
  const goto = useCallback(
    (id: string | undefined) => navigate(`/p/${project.id}/review${id ? `/${id}` : ""}${missed ? "?list=empty" : ""}`),
    [navigate, project.id, missed],
  );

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
      if (dropFromQueue) qc.setQueryData<ImageItem[]>(queueKey, (q) => q?.filter((x) => x.id !== id));
      goto(rest[Math.max(i, 0)]);
    },
    [queueIds, qc, queueKey, goto],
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
      toast.show({
        message: "Photo left out of training",
        duration: UNDO_MS,
        action: {
          label: "Undo",
          run: () => {
            void api.setImageStatus(v.id, "restore").then(
              () => {
                afterChange(v.id);
                goto(v.id);
              },
              (e: Error) => toast.error(`Couldn’t undo: ${e.message}`),
            );
          },
        },
      });
    },
    onError: (e, v) => {
      toast.error(`Couldn’t leave out ${v.name}: ${(e as Error).message}`);
      afterChange(v.id);
    },
  });

  const d = detail.data;
  const doSave = useCallback(() => {
    if (!d) return;
    save.mutate({
      id: d.id,
      name: d.filename,
      // What you see is what gets saved, guesses too. Dropping them silently would teach the
      // model that a real object is background.
      boxes: boxes.map(({ class_id, x1, y1, x2, y2 }) => ({ class_id, x1, y1, x2, y2 })),
    });
  }, [d, boxes, save]);
  const doDelete = () => {
    if (!d) return;
    advanceFrom(d.id, false); // the hidden-images store keeps it out of the queue until it's gone (or undone)
    deleteImages(qc, project.id, [d.id]);
  };

  /** Delete a box, with the same undo popup as everything else. */
  const removeBox = useCallback(
    (key: string) => {
      const box = boxes.find((b) => b.key === key);
      if (!box) return;
      const photo = d?.id;
      setBoxes((bs) => bs.filter((b) => b.key !== key));
      setSelected((s) => (s === key ? null : s));
      toast.show({
        message: "Box deleted",
        slot: "box", // clearing several boxes in a row shows one popup, not a pile
        duration: UNDO_MS,
        action: {
          label: "Undo",
          run: () => {
            if (photoRef.current === photo) setBoxes((bs) => [...bs, box]);
            else toast.show({ message: "That photo is already saved. Open it again to change its boxes." });
          },
        },
      });
    },
    [boxes, d?.id],
  );
  const photoRef = useRef(d?.id);
  photoRef.current = d?.id;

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
        removeBox(selected);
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
  }, [boxes, classes, selected, d, doSave, idx, queueIds, goto, removeBox]);

  const sortedBoxes = useMemo(() => [...boxes].sort((a, b) => (a.kind === b.kind ? (b.conf ?? 1) - (a.conf ?? 1) : a.kind === "suggested" ? -1 : 1)), [boxes]);

  // The queue holds the doubtful photos first, then a few random spot-checks.
  const doubtful = queueItems.filter((q) => q.status === "needs_review").length;
  const place = missed
    ? `${idx + 1} of ${queueItems.length}`
    : idx < doubtful ? `${idx + 1} of ${Math.max(project.stats!.by_status.needs_review, doubtful)}` : `Spot-check ${idx - doubtful + 1} of ${queueItems.length - doubtful}`;

  if (queue.isLoading) return <p className="muted">Loading…</p>;
  if (!currentId) {
    const st = project.stats!;
    return (
      <section className="intro">
        <h1>{missed ? "That was the last one." : st.total === 0 ? "No photos yet." : st.by_status.new === st.total ? "Nothing is labelled yet." : "All checked."}</h1>
        <p className="lede">
          {missed
            ? "You’ve looked at every photo where nothing was found."
            : st.total === 0
            ? "Add photos first. The ones VisionCraft isn’t sure about will show up here."
            : st.by_status.new === st.total
              ? "Label your photos first. The ones VisionCraft isn’t sure about will show up here."
              : "There’s nothing left that needs your eyes."}
        </p>
        <div className="row actions">
          <Link className="btn big" to={st.total === 0 ? ".." : st.by_status.new === st.total ? "../label" : "../train"}>
            {st.total === 0 ? "Add photos" : st.by_status.new === st.total ? "Label photos" : "Train a model"}
          </Link>
        </div>
      </section>
    );
  }

  return (
    <div className="review">
      <div className="stage">
        {d ? (
          <BoxEditor src={fileUrl(d.url)} width={d.width} height={d.height} boxes={boxes} classes={classes} selected={selected} drawClassId={drawClass} onChange={setBoxes} onSelect={setSelected} />
        ) : detail.isError ? (
          <span className="muted">This photo is gone. It may have been deleted.</span>
        ) : (
          <span className="muted">Loading…</span>
        )}
      </div>

      <aside className="side">
        <div className="row between">
          {idx >= 0 ? (
            <h1 className="num">{place}</h1>
          ) : (
            <Link to=".." className="link">
              Back to photos
            </Link>
          )}
          {idx >= 0 && (
            <span className="row tight">
              <button className="btn ghost icon" aria-label="Previous photo" title="Previous (←)" disabled={idx <= 0} onClick={() => goto(queueIds[idx - 1])}>
                <ChevronLeft size={19} />
              </button>
              <button className="btn ghost icon" aria-label="Next photo" title="Next (→)" disabled={!queueIds[idx + 1]} onClick={() => goto(queueIds[idx + 1])}>
                <ChevronRight size={19} />
              </button>
            </span>
          )}
        </div>
        {d && <p className="muted">{missed && !d.annotations.length ? "Nothing was found here. Draw a box around anything that was missed, or save if there’s nothing." : d.stale ? "You changed what to look for after this was labelled. Label again for fresh boxes." : STATUS_COPY[d.status]}</p>}

        {classes.length > 1 && (
          <div className="class-picker" role="radiogroup" aria-label="What new boxes are">
            {classes.map((c) => (
              <button
                key={c.id}
                role="radio"
                aria-checked={drawClass === c.id}
                className={drawClass === c.id ? "on" : ""}
                onClick={() => {
                  setDrawClass(c.id);
                  if (sel) setBoxes((bs) => bs.map((b) => (b.key === sel.key ? { ...b, class_id: c.id, kind: "kept" } : b)));
                }}
              >
                <i style={{ background: c.color }} aria-hidden />
                {c.name}
              </button>
            ))}
          </div>
        )}

        <ul className="box-list" aria-label="Boxes">
          {sortedBoxes.map((b) => {
            const c = classes.find((x) => x.id === b.class_id);
            const unsure = b.kind === "suggested";
            return (
              <li key={b.key} className={`${b.key === selected ? "selected" : ""} ${unsure ? "unsure" : ""}`} onClick={() => setSelected(b.key)}>
                <i style={{ background: unsure ? undefined : c?.color }} aria-hidden />
                <span className="ellipsis">{c?.name}</span>
                {unsure && <span className="small num">{pct(b.conf)} sure</span>}
                <button
                  className="btn ghost icon"
                  aria-label="Delete box"
                  title="Delete (N)"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeBox(b.key);
                  }}
                >
                  <X size={17} />
                </button>
              </li>
            );
          })}
        </ul>
        {d && sortedBoxes.length === 0 && <p className="muted small">No boxes. Drag on the photo to draw one, or save if there’s nothing to find.</p>}

        <button className="btn big wide" onClick={doSave} disabled={!d}>
          {idx >= 0 ? "Save and next" : "Save"}
        </button>
        <div className="side-links">
          <button className="link" onClick={() => d && exclude.mutate({ id: d.id, name: d.filename })} disabled={!d || d.status === "excluded"}>
            Leave out
          </button>
          <button className="link" onClick={doDelete} disabled={!d || !!activeJob} title={activeJob ? "Can’t delete while a job is running" : undefined}>
            Delete photo
          </button>
          <button className="link" onClick={() => setShowKeys(true)}>
            Shortcuts
          </button>
        </div>
      </aside>

      <Dialog open={showKeys} title="Keyboard shortcuts" onClose={() => setShowKeys(false)}>
        <dl className="keys">
          {KEYS.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <div className="row end">
          <button className="btn" onClick={() => setShowKeys(false)}>
            Close
          </button>
        </div>
      </Dialog>
    </div>
  );
}

import { keepPreviousData, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckSquare, Film, FolderOpen, Globe, ImagePlus, Images, Plus, Trash2, Upload, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { Progress } from "../components/bits";
import { Dialog, Menu, MenuItem } from "../components/ui";
import { api, fileUrl, type ImageItem, type Status } from "../lib/api";
import { deleteImagesWithUndo, useHiddenImages } from "../lib/deletes";
import { filesFromDrop, framesFromVideo, isImage, isVideo, shrinkForUpload } from "../lib/media";
import { toast } from "../lib/toast";
import { useProject } from "./ProjectLayout";

const FILTERS: { key: "" | Status; label: string }[] = [
  { key: "", label: "All" },
  { key: "needs_review", label: "Needs a look" },
  { key: "new", label: "Not labelled" },
  { key: "auto_accepted", label: "Auto-accepted" },
  { key: "reviewed", label: "Checked" },
  { key: "excluded", label: "Excluded" },
];

const STATUS_TEXT: Record<Status, string> = {
  new: "Not labelled",
  needs_review: "Needs a look",
  auto_accepted: "Auto-accepted",
  reviewed: "Checked by you",
  excluded: "Excluded",
};

const PAGE = 120;
const BATCH = 8;
const PARALLEL_UPLOADS = 2;
const FRAME_CHOICES = [30, 60, 120];
const ANIMATE_UP_TO = 300; // above this many tiles, skip the layout animation on delete
const FIND_CHOICES = [50, 100, 200, 300];
const FIND_PER_CALL = 25; // photos the server adds per request, so each call stays short

interface UploadState {
  done: number;
  total: number;
  added: number;
  skipped: string[];
  phase?: string; // e.g. "Taking frames from match.mp4"
  phaseProgress?: number;
  finished?: boolean;
  stopped?: boolean;
  verb?: string; // what the strip says while working ("Uploading" by default)
  from?: string; // where the photos came from, shown when done
  notes?: string[]; // things worth knowing that aren't per-file problems
}

export default function ImagesStep() {
  const { project, activeJob, refresh } = useProject();
  const qc = useQueryClient();
  const hidden = useHiddenImages();
  const [filter, setFilter] = useState<"" | Status>("");
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [framesPerVideo, setFramesPerVideo] = useState(60);
  const [dragging, setDragging] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const stopUpload = useRef(false);
  const photoInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // not in React's typings, so set it directly
    folderInput.current?.setAttribute("webkitdirectory", "");
  }, []);

  const images = useInfiniteQuery({
    queryKey: ["images", project.id, filter],
    queryFn: ({ pageParam }) =>
      api.images(project.id, { status: filter, offset: pageParam, limit: PAGE, sort: filter === "needs_review" ? "uncertainty" : "newest" }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (pages.length * PAGE < last.total ? pages.length * PAGE : undefined),
    placeholderData: keepPreviousData, // switching filters keeps the old grid until the new one is ready
  });
  const loaded: ImageItem[] = images.data?.pages.flatMap((p) => p.items) ?? [];
  const items = hidden.size ? loaded.filter((i) => !hidden.has(i.id)) : loaded;
  const total = Math.max(0, (images.data?.pages[0]?.total ?? 0) - (loaded.length - items.length));
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const s = project.stats!;
  const counts: Record<string, number> = { "": s.total, ...s.by_status };
  const busy = !!upload && !upload.finished;
  const selecting = selectMode || selected.size > 0;
  const canDelete = !activeJob;

  // ---------------------------------------------------------------- infinite scroll
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = images;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver((es) => es[0].isIntersecting && !isFetchingNextPage && void fetchNextPage(), { rootMargin: "800px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  // ---------------------------------------------------------------- selection + delete
  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelectMode(false);
    anchor.current = null;
  }, []);

  const toggle = useCallback((id: string, range: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const list = itemsRef.current;
      if (range && anchor.current) {
        const a = list.findIndex((i) => i.id === anchor.current);
        const b = list.findIndex((i) => i.id === id);
        if (a >= 0 && b >= 0) {
          for (let k = Math.min(a, b); k <= Math.max(a, b); k++) next.add(list[k].id);
          return next;
        }
      }
      if (next.has(id)) next.delete(id);
      else next.add(id);
      anchor.current = id;
      return next;
    });
  }, []);

  const remove = useCallback(
    (ids: string[]) => {
      if (!ids.length) return;
      deleteImagesWithUndo(qc, project.id, ids, { animate: itemsRef.current.length <= ANIMATE_UP_TO });
      setSelected(new Set());
      setSelectMode(false);
    },
    [qc, project.id],
  );
  const removeOne = useCallback((id: string) => remove([id]), [remove]);

  const [selectingAll, setSelectingAll] = useState(false);
  const selectAll = async () => {
    if (total <= items.length) {
      setSelected(new Set(items.map((i) => i.id)));
      return;
    }
    setSelectingAll(true);
    try {
      const ids = await api.imageIds(project.id, filter);
      setSelected(new Set(ids.filter((id) => !hidden.has(id))));
    } catch (e) {
      toast.error(`Couldn’t select all: ${(e as Error).message}`);
    } finally {
      setSelectingAll(false);
    }
  };

  useEffect(() => {
    clearSelection();
  }, [filter, clearSelection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable || t.closest("dialog, .menu")) return;
      if (e.key === "Escape" && selecting) clearSelection();
      else if ((e.key === "Delete" || e.key === "Backspace") && selected.size && canDelete) {
        e.preventDefault();
        remove([...selected]);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a" && items.length) {
        e.preventDefault();
        setSelected(new Set(items.map((i) => i.id)));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selecting, selected, items, canDelete, clearSelection, remove]);

  // ---------------------------------------------------------------- upload
  const lastRefresh = useRef(0);
  const refreshGrid = (force = false) => {
    const now = Date.now();
    if (!force && now - lastRefresh.current < 1500) return;
    lastRefresh.current = now;
    void qc.invalidateQueries({ queryKey: ["images", project.id] });
    refresh();
  };

  const uploading = useRef(false);
  async function handleFiles(list: FileList | File[]) {
    if (uploading.current) {
      toast.show({ message: "Wait for the current upload to finish, then add more." });
      return;
    }
    const all = Array.from(list);
    const files = all.filter(isImage);
    const videos = all.filter(isVideo);
    if (!files.length && !videos.length) {
      if (all.length) toast.error("Those files aren’t photos or videos.");
      return;
    }
    stopUpload.current = false;
    uploading.current = true;
    const state: UploadState = { done: 0, total: files.length, added: 0, skipped: [] };
    const show = () => setUpload({ ...state });
    show();

    // Videos: cut frames locally, then upload them like photos.
    for (const v of videos) {
      if (stopUpload.current) break;
      state.phase = `Taking frames from ${v.name}`;
      state.phaseProgress = 0;
      show();
      try {
        const frames = await framesFromVideo(v, framesPerVideo, (f) => setUpload({ ...state, phaseProgress: f }));
        files.push(...frames);
        state.total = files.length;
      } catch (e) {
        state.skipped.push((e as Error).message);
      }
    }
    state.phase = undefined;
    show();

    // A couple of batches in flight at once: one uploads while the next is being shrunk.
    let next = 0;
    const worker = async () => {
      while (next < files.length && !stopUpload.current) {
        const start = next;
        next += BATCH;
        const batch: File[] = [];
        for (const f of files.slice(start, start + BATCH)) batch.push(await shrinkForUpload(f));
        try {
          const r = await api.upload(project.id, batch);
          state.added += r.created.length;
          state.skipped.push(...r.skipped.map((x) => `${x.filename}: ${x.reason}`));
        } catch (e) {
          state.skipped.push(`${batch.length} files: ${(e as Error).message}`);
        }
        state.done += batch.length;
        show();
        refreshGrid(); // new photos show up while the rest are still uploading
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, worker));
    uploading.current = false;
    state.finished = true;
    state.stopped = stopUpload.current;
    show();
    refreshGrid(true);
  }
  // Free photos from Wikimedia Commons / Openverse, added by the server a page at a time.
  async function findOnline(query: string, target: number) {
    setFindOpen(false);
    if (uploading.current) {
      toast.show({ message: "Wait for the current upload to finish, then add more." });
      return;
    }
    stopUpload.current = false;
    uploading.current = true;
    const state: UploadState = { done: 0, total: target, added: 0, skipped: [], notes: [], verb: `Finding photos of “${query}”:` };
    const sources = new Set<string>();
    const show = () => setUpload({ ...state, notes: [...state.notes!] });
    show();
    let cursor: string | null = null;
    let calls = 0;
    do {
      try {
        const r = await api.importPhotos(project.id, { query, want: Math.min(FIND_PER_CALL, target - state.added), cursor });
        state.added += r.created.length;
        state.done = state.added;
        if (r.created.length) sources.add(r.source);
        if (r.note && !state.notes!.includes(r.note)) state.notes!.push(r.note);
        cursor = r.cursor;
      } catch (e) {
        state.notes!.push(`Stopped early: ${(e as Error).message}`);
        break;
      }
      show();
      refreshGrid();
    } while (cursor && state.added < target && !stopUpload.current && ++calls < 60);
    if (!stopUpload.current && state.added < target) {
      state.notes!.push(
        state.added
          ? `That's every usable photo these sites have for “${query}”. Search again with other words (e.g. “football”) for more.`
          : `No usable photos found for “${query}”. Try simpler words, like “ball” or “football”.`,
      );
    }
    state.from = [...sources].join(" and ");
    uploading.current = false;
    state.finished = true;
    state.stopped = stopUpload.current;
    show();
    refreshGrid(true);
  }

  const handleFilesRef = useRef(handleFiles);
  handleFilesRef.current = handleFiles;

  // Drop photos, folders or videos anywhere on the page.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      void filesFromDrop(e.dataTransfer!).then((f) => handleFilesRef.current(f));
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);

  // A clean upload tidies itself away; one with problems stays until dismissed.
  useEffect(() => {
    if (!upload?.finished || upload.skipped.length || upload.notes?.length) return;
    const t = setTimeout(() => setUpload(null), 6000);
    return () => clearTimeout(t);
  }, [upload]);

  const pick = (input: React.RefObject<HTMLInputElement | null>) => input.current?.click();
  const onPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) void handleFiles(e.target.files);
    e.target.value = ""; // so picking the same files again still fires
  };

  const noImagesAtAll = s.total === 0 && !images.isLoading && !busy;

  return (
    <div className="images-step">
      <input ref={photoInput} type="file" accept="image/*" multiple hidden onChange={onPicked} />
      <input ref={videoInput} type="file" accept="video/*" multiple hidden onChange={onPicked} />
      <input ref={folderInput} type="file" multiple hidden onChange={onPicked} />

      {dragging && (
        <div className="drop-overlay" aria-hidden>
          <div>
            <Upload size={28} />
            <strong>Drop to upload</strong>
            <span>Photos, folders or videos</span>
          </div>
        </div>
      )}

      {noImagesAtAll ? (
        <section className="first-upload">
          <ImagePlus size={36} strokeWidth={1.5} className="faint" />
          <h2>Add the photos to learn from</h2>
          <p className="muted">Drag photos, a folder or a video anywhere on this page, or pick them. 50 to 500 images of the scenes you care about works well.</p>
          <div className="row" style={{ justifyContent: "center" }}>
            <button className="btn secondary" onClick={() => setFindOpen(true)}>
              <Globe size={17} /> Find photos online
            </button>
            <button className="btn" onClick={() => pick(photoInput)}>
              <Images size={17} /> Photos
            </button>
            <button className="btn secondary" onClick={() => pick(folderInput)}>
              <FolderOpen size={17} /> Folder
            </button>
            <button className="btn secondary" onClick={() => pick(videoInput)}>
              <Film size={17} /> Video
            </button>
          </div>
          <p className="small faint">
            Videos become{" "}
            <select aria-label="Photos to take from each video" value={framesPerVideo} onChange={(e) => setFramesPerVideo(Number(e.target.value))} className="inline-select">
              {FRAME_CHOICES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>{" "}
            evenly spaced photos. Duplicates are skipped and phone photos are turned upright.
          </p>
        </section>
      ) : (
        <div className="toolbar">
          <div className="filters" role="tablist" aria-label="Filter images">
            {FILTERS.filter((f) => f.key === "" || f.key === filter || counts[f.key] > 0).map((f) => (
              <button key={f.key} role="tab" aria-selected={filter === f.key} className={filter === f.key ? "on" : ""} onClick={() => setFilter(f.key)}>
                {f.key && <span className={`dot ${f.key}`} aria-hidden />}
                {f.label}
                <span className="count num">{counts[f.key] ?? 0}</span>
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: "0.5rem" }}>
            <button className={`btn ghost ${selecting ? "on" : ""}`} onClick={() => (selecting ? clearSelection() : setSelectMode(true))} disabled={!items.length}>
              <CheckSquare size={17} /> {selecting ? "Done" : "Select"}
            </button>
            <Menu
              label="Add images"
              className="btn"
              disabled={busy}
              trigger={
                <>
                  <Plus size={17} /> Add images
                </>
              }
            >
              {(close) => (
                <>
                  <MenuItem
                    icon={<Images size={17} />}
                    hint="Select many with Ctrl+A / Cmd+A"
                    onClick={() => {
                      close();
                      pick(photoInput);
                    }}
                  >
                    Photos
                  </MenuItem>
                  <MenuItem
                    icon={<FolderOpen size={17} />}
                    hint="Includes subfolders"
                    onClick={() => {
                      close();
                      pick(folderInput);
                    }}
                  >
                    Folder
                  </MenuItem>
                  <MenuItem
                    icon={<Film size={17} />}
                    hint={`Becomes ${framesPerVideo} photos`}
                    onClick={() => {
                      close();
                      pick(videoInput);
                    }}
                  >
                    Video
                  </MenuItem>
                  <MenuItem
                    icon={<Globe size={17} />}
                    hint="Free photos from Wikimedia Commons"
                    onClick={() => {
                      close();
                      setFindOpen(true);
                    }}
                  >
                    Find photos online
                  </MenuItem>
                  <label className="menu-row small muted">
                    Photos per video
                    <select value={framesPerVideo} onChange={(e) => setFramesPerVideo(Number(e.target.value))} className="inline-select">
                      {FRAME_CHOICES.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="menu-foot small faint">Tip: you can also drop files anywhere on this page.</p>
                </>
              )}
            </Menu>
          </div>
        </div>
      )}

      {upload && <UploadPanel upload={upload} onStop={() => (stopUpload.current = true)} onClose={() => setUpload(null)} />}
      <FindPhotosDialog open={findOpen} defaultQuery={project.classes[0]?.name ?? ""} onClose={() => setFindOpen(false)} onFind={(q, n) => void findOnline(q, n)} />

      {!noImagesAtAll &&
        (images.isLoading ? (
          <div className="tiles" aria-busy>
            {Array.from({ length: 12 }, (_, i) => (
              <div className="tile skeleton" key={i} />
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="empty-state">
            <p>{filter ? `No images are “${STATUS_TEXT[filter as Status].toLowerCase()}” right now.` : "No images yet."}</p>
          </div>
        ) : (
          <div className={`tiles ${selecting ? "selecting" : ""} ${images.isPlaceholderData ? "stale" : ""}`}>
            {items.map((img) => (
              <Thumb key={img.id} img={img} selected={selected.has(img.id)} selecting={selecting} canDelete={canDelete} onToggle={toggle} onDelete={removeOne} />
            ))}
          </div>
        ))}
      <div ref={sentinel} />
      {isFetchingNextPage && <p className="small faint" style={{ textAlign: "center" }}>Loading more…</p>}

      {selecting && (
        <div className="selection-bar" role="toolbar" aria-label="Selected images">
          <span className="num">
            <strong>{selected.size}</strong> selected
          </span>
          {selected.size < total && (
            <button className="btn ghost small" onClick={() => void selectAll()} disabled={selectingAll}>
              {selectingAll ? "Selecting…" : `All ${total}`}
            </button>
          )}
          {selected.size > 0 && (
            <button className="btn ghost small clear" onClick={() => setSelected(new Set())}>
              Clear
            </button>
          )}
          <span className="sep" />
          <button
            className="btn danger-solid small"
            disabled={!selected.size || !canDelete}
            title={canDelete ? "Delete (Del)" : "Can’t delete while a job is running"}
            onClick={() => remove([...selected])}
          >
            <Trash2 size={15} /> Delete{selected.size ? ` ${selected.size}` : ""}
          </button>
          <button className="btn ghost small icon" aria-label="Stop selecting" title="Stop selecting (Esc)" onClick={clearSelection}>
            <X size={17} />
          </button>
        </div>
      )}
    </div>
  );
}

function UploadPanel({ upload, onStop, onClose }: { upload: UploadState; onStop: () => void; onClose: () => void }) {
  const frac = upload.phase ? upload.phaseProgress ?? 0 : upload.total ? upload.done / upload.total : 0;
  return (
    <div className="upload-strip">
      <div className="row between">
        <span>
          {upload.phase ? (
            upload.phase
          ) : upload.finished ? (
            <>
              <Check size={16} className="ok-ico" /> {upload.stopped ? "Stopped. " : ""}Added <strong className="num">{upload.added}</strong> image{upload.added === 1 ? "" : "s"}
              {upload.from && <span className="muted"> from {upload.from}</span>}
              {upload.skipped.length > 0 && <span className="muted">, {upload.skipped.length} skipped</span>}
            </>
          ) : (
            <>
              {upload.verb ?? "Uploading"} <span className="num">{upload.done}</span> of <span className="num">{upload.total}</span>
            </>
          )}
        </span>
        <span className="row" style={{ gap: "0.35rem" }}>
          {upload.finished && upload.added > 0 && (
            <Link className="btn small" to="label">
              Auto-label them
            </Link>
          )}
          {upload.finished ? (
            <button className="btn ghost small icon" aria-label="Close" onClick={onClose}>
              <X size={16} />
            </button>
          ) : (
            <button className="btn ghost small" onClick={onStop}>
              Stop
            </button>
          )}
        </span>
      </div>
      {!upload.finished && <Progress value={frac} />}
      {upload.notes?.map((n) => (
        <p key={n} className="small muted">
          {n}
        </p>
      ))}
      {upload.skipped.length > 0 && (
        <details className="small muted">
          <summary>Why were some skipped?</summary>
          <ul>
            {upload.skipped.slice(0, 50).map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

const Thumb = memo(function Thumb({
  img,
  selected,
  selecting,
  canDelete,
  onToggle,
  onDelete,
}: {
  img: ImageItem;
  selected: boolean;
  selecting: boolean;
  canDelete: boolean;
  onToggle: (id: string, range: boolean) => void;
  onDelete: (id: string) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (ref.current?.complete && ref.current.naturalWidth) setLoaded(true);
  }, []);
  const boxes = img.labelled || img.status === "reviewed" ? `${img.n_boxes} box${img.n_boxes === 1 ? "" : "es"}` : null;
  return (
    <div className={`tile ${img.status} ${selected ? "selected" : ""}`} style={{ viewTransitionName: `img-${img.id}` }}>
      <Link
        to={`review/${img.id}`}
        className="tile-link"
        draggable={false}
        aria-label={`${img.filename}: ${STATUS_TEXT[img.status]}${boxes ? `, ${boxes}` : ""}`}
        onClick={(e) => {
          if (selecting || e.shiftKey) {
            e.preventDefault();
            onToggle(img.id, e.shiftKey);
          }
        }}
      >
        <img ref={ref} src={fileUrl(img.thumb_url)} alt="" loading="lazy" decoding="async" className={loaded ? "loaded" : ""} onLoad={() => setLoaded(true)} />
        <span className="tile-info" aria-hidden>
          <span className="tile-name">{img.filename}</span>
          <span>
            {STATUS_TEXT[img.status]}
            {boxes && ` · ${boxes}`}
          </span>
        </span>
      </Link>
      {img.status !== "new" && img.status !== "excluded" && <span className={`tile-dot dot ${img.status}`} title={STATUS_TEXT[img.status]} />}
      {img.status === "excluded" && <span className="tile-pill">Excluded</span>}
      <button className="tile-check" aria-label={selected ? `Deselect ${img.filename}` : `Select ${img.filename}`} aria-pressed={selected} onClick={(e) => onToggle(img.id, e.shiftKey)}>
        <Check size={14} strokeWidth={3} />
      </button>
      {canDelete && !selecting && (
        <button className="tile-del" title="Delete image" aria-label={`Delete ${img.filename}`} onClick={() => onDelete(img.id)}>
          <Trash2 size={15} />
        </button>
      )}
    </div>
  );
});

function FindPhotosDialog({ open, defaultQuery, onClose, onFind }: { open: boolean; defaultQuery: string; onClose: () => void; onFind: (query: string, count: number) => void }) {
  const [query, setQuery] = useState(defaultQuery);
  const [count, setCount] = useState(200);
  useEffect(() => {
    if (open) setQuery(defaultQuery);
  }, [open, defaultQuery]);
  const q = query.trim();
  return (
    <Dialog open={open} title="Find photos online" onClose={onClose}>
      <form
        className="stack"
        style={{ gap: "0.9rem" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (q.length >= 2) onFind(q, count);
        }}
      >
        <label className="field">
          Photos of
          <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. soccer ball" maxLength={80} autoFocus />
        </label>
        <label className="field">
          How many
          <select value={count} onChange={(e) => setCount(Number(e.target.value))}>
            {FIND_CHOICES.map((n) => (
              <option key={n} value={n}>
                Up to {n}
              </option>
            ))}
          </select>
        </label>
        <p className="small muted">
          Free photos from Wikimedia Commons and Openverse, shared under Creative Commons licences. Handy for trying VisionCraft out. For a detector you rely on, photos of your own scenes work best.
        </p>
        <div className="row" style={{ justifyContent: "flex-end", gap: "0.5rem" }}>
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={q.length < 2}>
            <Globe size={17} /> Find photos
          </button>
        </div>
      </form>
    </Dialog>
  );
}

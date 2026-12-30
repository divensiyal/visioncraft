import { keepPreviousData, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Film, FolderOpen, Globe, Images, Trash2, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { Progress } from "../components/bits";
import { Dialog, Menu, MenuItem, Segmented } from "../components/ui";
import { api, fileUrl, type ImageItem, type Status } from "../lib/api";
import { filesFromDrop, framesFromVideo, isImage, isVideo, shrinkForUpload } from "../lib/media";
import { toast } from "../lib/toast";
import { deleteImages, useHidden } from "../lib/undo";
import { downloadPhotos, searchPhotos, type WebPhoto } from "../lib/webphotos";
import { useProject } from "./ProjectLayout";

type Filter = "" | "empty" | Status;
const FILTERS: { key: Filter; label: string }[] = [
  { key: "", label: "All" },
  { key: "needs_review", label: "To check" },
  { key: "empty", label: "Nothing found" },
  { key: "new", label: "Not labelled" },
  { key: "auto_accepted", label: "Labelled" },
  { key: "reviewed", label: "Checked by you" },
  { key: "excluded", label: "Left out" },
];

const STATUS_TEXT: Record<Status, string> = {
  new: "Not labelled",
  needs_review: "To check",
  auto_accepted: "Labelled",
  reviewed: "Checked by you",
  excluded: "Left out of training",
};

const PAGE = 120;
const BATCH = 8;
const PARALLEL_UPLOADS = 2;
const FRAME_CHOICES = [30, 60, 120];
const ANIMATE_UP_TO = 300; // above this many tiles, skip the layout animation on delete
const FIND_CHOICES = [50, 100, 200, 300];

interface UploadState {
  done: number;
  total: number;
  added: number;
  skipped: string[];
  phase?: string; // e.g. "Taking frames from match.mp4"
  phaseProgress?: number;
  finished?: boolean;
  stopped?: boolean;
  waiting?: boolean; // the server dropped out; trying again
  verb?: string; // what the strip says while working ("Uploading" by default)
  from?: string; // where the photos came from, shown when done
  notes?: string[]; // things worth knowing that aren't per-file problems
}

export default function ImagesStep() {
  const { project, activeJob, refresh } = useProject();
  const qc = useQueryClient();
  const hidden = useHidden();
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.find((f) => f.key === params.get("show"))?.key ?? "";
  const setFilter = (f: Filter) => setParams(f ? { show: f } : {}, { replace: true });
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [framesPerVideo, setFramesPerVideo] = useState(60);
  const [dragging, setDragging] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const stopUpload = useRef(false);
  const stopFind = useRef<AbortController | null>(null);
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
  const counts: Record<string, number> = { "": s.total, ...s.by_status, empty: s.nothing_found };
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
      deleteImages(qc, project.id, ids, { animate: itemsRef.current.length <= ANIMATE_UP_TO });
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
    const setWaiting = (w: boolean) => {
      state.waiting = w;
      show();
    };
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
          const r = await api.upload(project.id, batch, { onWaiting: setWaiting, stopped: () => stopUpload.current });
          state.added += r.added;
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
  // Free photos from Wikimedia Commons / Openverse, a page of search results at a time.
  async function findOnline(query: string, target: number) {
    setFindOpen(false);
    if (uploading.current) {
      toast.show({ message: "Wait for the current upload to finish, then add more." });
      return;
    }
    stopUpload.current = false;
    uploading.current = true;
    const abort = new AbortController();
    stopFind.current = abort;
    const state: UploadState = { done: 0, total: target, added: 0, skipped: [], notes: [], verb: `Finding photos of “${query}”:` };
    const sources = new Set<string>();
    const show = () => setUpload({ ...state, notes: [...state.notes!] });
    const setWaiting = (w: boolean) => {
      state.waiting = w;
      show();
    };
    const fetchBatch = async (photos: WebPhoto[]) => {
      const files = await downloadPhotos(photos, abort.signal);
      return Promise.all(files.map((f) => shrinkForUpload(f, { always: true })));
    };
    show();
    try {
      search: for await (const page of searchPhotos(query, abort.signal)) {
        if (page.problem) state.notes!.push(page.problem);
        let coming = page.photos.length ? fetchBatch(page.photos.slice(0, BATCH)) : null;
        for (let i = 0; i < page.photos.length; i += BATCH) {
          const files = await coming!;
          if (abort.signal.aborted) break search;
          // download the next few while these upload
          coming = fetchBatch(page.photos.slice(i + BATCH, i + 2 * BATCH));
          if (!files.length) continue;
          const r = await api.upload(project.id, files.slice(0, target - state.added), { onWaiting: setWaiting, stopped: () => abort.signal.aborted });
          state.added += r.added;
          state.done = state.added;
          if (r.added) sources.add(page.source);
          show();
          refreshGrid();
          if (state.added >= target) break search;
          if (r.skipped.some((x) => x.reason.includes("limit"))) {
            state.notes!.push("This detector has reached the most photos allowed.");
            break search;
          }
        }
      }
    } catch (e) {
      if (!abort.signal.aborted) state.notes!.push(`Stopped early: ${(e as Error).message}`);
    }
    const stopped = abort.signal.aborted;
    abort.abort(); // drop downloads that are no longer needed
    const cutShort = state.notes!.some((n) => n.startsWith("Stopped early"));
    if (!stopped && !cutShort && state.added < target) {
      state.notes!.push(
        state.added
          ? `Those are all the usable photos for “${query}”. Search again with other words for more.`
          : `No usable photos found for “${query}”. Try simpler words.`,
      );
    }
    state.from = [...sources].join(" and ");
    uploading.current = false;
    state.finished = true;
    state.stopped = stopped;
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

  const singleFilter = FILTERS.filter((f) => f.key && counts[f.key] > 0).length < 2 && !filter;
  const unlabelled = s.by_status.new;

  return (
    <>
      <input ref={photoInput} type="file" accept="image/*" multiple hidden onChange={onPicked} />
      <input ref={videoInput} type="file" accept="video/*" multiple hidden onChange={onPicked} />
      <input ref={folderInput} type="file" multiple hidden onChange={onPicked} />
      <FindPhotosDialog open={findOpen} defaultQuery={project.classes[0]?.name ?? ""} onClose={() => setFindOpen(false)} onFind={(q, n) => void findOnline(q, n)} />

      {dragging && (
        <div className="drop-overlay" aria-hidden>
          <strong>Drop to add</strong>
        </div>
      )}

      {noImagesAtAll ? (
        <section className="intro">
          <h1>Add some photos to learn from.</h1>
          <p className="lede">
            Drop photos, a folder or a video anywhere on this page. 100 to 300 photos of the places you’ll use it in work best.
          </p>
          <div className="row actions">
            <button className="btn big" onClick={() => pick(photoInput)}>
              Choose photos
            </button>
            <span className="examples">
              or add{" "}
              <button className="link" onClick={() => pick(folderInput)}>
                a folder
              </button>
              <button className="link" onClick={() => pick(videoInput)}>
                a video
              </button>
              <button className="link" onClick={() => setFindOpen(true)}>
                free photos from the web
              </button>
            </span>
          </div>
        </section>
      ) : (
        <header className="page-head">
          <h1 className="num">
            {s.total} photo{s.total === 1 ? "" : "s"}
          </h1>
          <div className="row">
            {selecting ? (
              <button className="btn ghost" onClick={clearSelection}>
                Cancel
              </button>
            ) : (
              <button className="btn ghost" onClick={() => setSelectMode(true)} disabled={!items.length}>
                Select
              </button>
            )}
            <Menu label="Add photos" disabled={busy} trigger="Add photos">
              {(close) => {
                const go = (run: () => void) => () => {
                  close();
                  run();
                };
                return (
                  <>
                    <MenuItem icon={<Images size={17} />} onClick={go(() => pick(photoInput))}>
                      Choose photos
                    </MenuItem>
                    <MenuItem icon={<FolderOpen size={17} />} onClick={go(() => pick(folderInput))}>
                      Choose a folder
                    </MenuItem>
                    <MenuItem icon={<Film size={17} />} onClick={go(() => pick(videoInput))}>
                      Take photos from a video
                    </MenuItem>
                    <MenuItem icon={<Globe size={17} />} onClick={go(() => setFindOpen(true))}>
                      Find free photos on the web
                    </MenuItem>
                    <label className="menu-row">
                      Photos per video
                      <select value={framesPerVideo} onChange={(e) => setFramesPerVideo(Number(e.target.value))}>
                        {FRAME_CHOICES.map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                );
              }}
            </Menu>
            {unlabelled > 0 && !busy && !activeJob && (
              <Link className="btn" to="label">
                Label {unlabelled === s.total ? "them" : `${unlabelled} new`}
              </Link>
            )}
          </div>
        </header>
      )}

      {upload && (
        <UploadPanel
          upload={upload}
          onStop={() => {
            stopUpload.current = true;
            stopFind.current?.abort();
          }}
          onClose={() => setUpload(null)}
        />
      )}

      {!noImagesAtAll && !singleFilter && (
        <div className="filters" role="tablist" aria-label="Filter photos">
          {FILTERS.filter((f) => f.key === "" || f.key === filter || counts[f.key] > 0).map((f) => (
            <button key={f.key} role="tab" aria-selected={filter === f.key} className={filter === f.key ? "on" : ""} onClick={() => setFilter(f.key)}>
              {f.label} <span className="num">{counts[f.key] ?? 0}</span>
            </button>
          ))}
        </div>
      )}

      {!noImagesAtAll &&
        (images.isLoading ? (
          <div className="tiles" aria-busy>
            {Array.from({ length: 12 }, (_, i) => (
              <div className="tile skeleton" key={i} />
            ))}
          </div>
        ) : images.isError && !items.length ? (
          <div className="error">
            Couldn’t load your photos.
            <button className="btn small" onClick={() => void images.refetch()}>
              Try again
            </button>
          </div>
        ) : items.length === 0 ? (
          <p className="muted">{filter ? "None right now." : "Your photos will show up here."}</p>
        ) : (
          <div className={`tiles ${selecting ? "selecting" : ""} ${images.isPlaceholderData ? "stale" : ""}`}>
            {items.map((img) => (
              <Thumb key={img.id} img={img} selected={selected.has(img.id)} selecting={selecting} canDelete={canDelete} list={filter === "empty" ? "?list=empty" : ""} onToggle={toggle} onDelete={removeOne} />
            ))}
          </div>
        ))}
      <div ref={sentinel} />
      {isFetchingNextPage && <p className="small faint">Loading more…</p>}

      {selecting && (
        <div className="selection-bar" role="toolbar" aria-label="Selected photos">
          <span className="num">
            <strong>{selected.size}</strong> selected
          </span>
          {selected.size < total && (
            <button className="btn ghost small" onClick={() => void selectAll()} disabled={selectingAll}>
              {selectingAll ? "Selecting…" : `Select all ${total}`}
            </button>
          )}
          <button
            className="btn danger small"
            disabled={!selected.size || !canDelete}
            title={canDelete ? "Delete (Del)" : "Can’t delete while a job is running"}
            onClick={() => remove([...selected])}
          >
            <Trash2 size={15} /> Delete{selected.size ? ` ${selected.size}` : ""}
          </button>
        </div>
      )}
    </>
  );
}

function UploadPanel({ upload, onStop, onClose }: { upload: UploadState; onStop: () => void; onClose: () => void }) {
  const frac = upload.phase ? upload.phaseProgress ?? 0 : upload.total ? upload.done / upload.total : 0;
  return (
    <div className="upload" role="status">
      <div className="row between">
        <span className="num">
          {upload.phase ??
            (upload.finished
              ? `${upload.stopped ? "Stopped. " : ""}Added ${upload.added} photo${upload.added === 1 ? "" : "s"}${upload.from ? ` from ${upload.from}` : ""}${upload.skipped.length ? `, skipped ${upload.skipped.length}` : ""}.`
              : `${upload.verb ?? "Uploading"} ${upload.done} of ${upload.total}`)}
        </span>
        {upload.finished ? (
          <button className="btn ghost small icon" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        ) : (
          <button className="btn ghost small" onClick={onStop}>
            Stop
          </button>
        )}
      </div>
      {!upload.finished && <Progress value={frac} />}
      {upload.waiting && !upload.finished && <p className="small muted">The server isn’t answering. Waiting for it to come back, then carrying on.</p>}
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
  list,
  onToggle,
  onDelete,
}: {
  img: ImageItem;
  selected: boolean;
  selecting: boolean;
  canDelete: boolean;
  list: string; // which list the Check page continues with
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
        to={`review/${img.id}${list}`}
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
          {STATUS_TEXT[img.status]}
          {boxes && `, ${boxes}`}
        </span>
      </Link>
      {img.status === "needs_review" && <span className="tile-dot" title={STATUS_TEXT[img.status]} />}
      <button className="tile-check" aria-label={selected ? `Deselect ${img.filename}` : `Select ${img.filename}`} aria-pressed={selected} onClick={(e) => onToggle(img.id, e.shiftKey)}>
        <Check size={14} strokeWidth={3} />
      </button>
      {canDelete && !selecting && (
        <button className="tile-del" title="Delete" aria-label={`Delete ${img.filename}`} onClick={() => onDelete(img.id)}>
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
    <Dialog open={open} title="Find free photos on the web" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (q.length >= 2) onFind(q, count);
        }}
      >
        <label className="field">
          Photos of
          <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="soccer ball" maxLength={80} autoFocus />
        </label>
        <div className="field">
          How many
          <Segmented label="How many" value={count} onChange={setCount} options={FIND_CHOICES.map((n) => ({ value: n, label: String(n) }))} />
        </div>
        <p className="small muted">
          They come from Wikimedia Commons and Openverse, under Creative Commons licences. Good for trying things out; your own photos make a
          better detector.
        </p>
        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={q.length < 2}>
            Find photos
          </button>
        </div>
      </form>
    </Dialog>
  );
}

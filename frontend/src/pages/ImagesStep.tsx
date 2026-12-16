import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { GreaseCircle, Progress } from "../components/bits";
import { api, fileUrl, type ImageItem, type Status } from "../lib/api";
import { filesFromDrop, framesFromVideo, isImage, isVideo } from "../lib/media";
import { useProject } from "./ProjectLayout";

const FILTERS: { key: string; label: string }[] = [
  { key: "", label: "All" },
  { key: "new", label: "Not labelled" },
  { key: "needs_review", label: "Needs a look" },
  { key: "auto_accepted", label: "Auto-accepted" },
  { key: "reviewed", label: "Checked by you" },
  { key: "excluded", label: "Excluded" },
];

const STATUS_TEXT: Record<Status, string> = {
  new: "not labelled",
  needs_review: "needs a look",
  auto_accepted: "auto",
  reviewed: "checked",
  excluded: "excluded",
};

const PAGE = 120;
const BATCH = 8;
const FRAME_CHOICES = [30, 60, 120];

interface UploadState {
  done: number;
  total: number;
  skipped: string[];
  phase?: string; // e.g. "Taking frames from match.mp4"
  phaseProgress?: number;
}

export default function ImagesStep() {
  const { project, refresh } = useProject();
  const qc = useQueryClient();
  const [filter, setFilter] = useState("");
  const [over, setOver] = useState(false);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [framesPerVideo, setFramesPerVideo] = useState(60);
  const photoInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // not in React's typings, so set it directly
    folderInput.current?.setAttribute("webkitdirectory", "");
  }, []);

  const images = useInfiniteQuery({
    queryKey: ["images", project.id, filter],
    queryFn: ({ pageParam }) => api.images(project.id, { status: filter, offset: pageParam, limit: PAGE, sort: filter === "needs_review" ? "uncertainty" : "newest" }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (pages.length * PAGE < last.total ? pages.length * PAGE : undefined),
  });
  const items: ImageItem[] = images.data?.pages.flatMap((p) => p.items) ?? [];
  const total = images.data?.pages[0]?.total ?? 0;

  const busy = !!upload && (upload.phase !== undefined || upload.done < upload.total);

  async function handleFiles(list: FileList | File[]) {
    const all = Array.from(list);
    const files = all.filter(isImage);
    const videos = all.filter(isVideo);
    if (!files.length && !videos.length) return;
    const state: UploadState = { done: 0, total: files.length, skipped: [] };
    setUpload({ ...state });

    // Videos: cut frames locally, then upload them like photos.
    for (const v of videos) {
      state.phase = `Taking frames from ${v.name}`;
      state.phaseProgress = 0;
      setUpload({ ...state });
      try {
        const frames = await framesFromVideo(v, framesPerVideo, (f) => setUpload({ ...state, phaseProgress: f }));
        files.push(...frames);
        state.total = files.length;
      } catch (e) {
        state.skipped.push((e as Error).message);
      }
    }
    state.phase = undefined;
    setUpload({ ...state });

    for (let i = 0; i < files.length; i += BATCH) {
      try {
        const r = await api.upload(project.id, files.slice(i, i + BATCH));
        state.skipped.push(...r.skipped.map((s) => `${s.filename}: ${s.reason}`));
      } catch (e) {
        state.skipped.push(`${files.length - i} files: ${(e as Error).message}`);
        break;
      }
      state.done = Math.min(files.length, i + BATCH);
      setUpload({ ...state });
    }
    void qc.invalidateQueries({ queryKey: ["images", project.id] });
    refresh();
  }

  return (
    <div className="stack" style={{ gap: "1.5rem" }}>
      <section
        className={`dropzone upload-area ${over ? "over" : ""}`}
        aria-label="Add images"
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void filesFromDrop(e.dataTransfer).then(handleFiles);
        }}
      >
        <input ref={photoInput} type="file" accept="image/*" multiple hidden onChange={(e) => e.target.files && handleFiles(e.target.files)} />
        <input ref={videoInput} type="file" accept="video/*" multiple hidden onChange={(e) => e.target.files && handleFiles(e.target.files)} />
        <input ref={folderInput} type="file" multiple hidden onChange={(e) => e.target.files && handleFiles(e.target.files)} />

        <div className="upload-options">
          <div className="upload-option">
            <button className="btn" onClick={() => photoInput.current?.click()} disabled={busy}>
              Upload photos
            </button>
            <p className="small muted">Pick as many as you like: press Ctrl+A (Cmd+A on Mac) in the file window to select them all.</p>
          </div>
          <div className="upload-option">
            <button className="btn secondary" onClick={() => folderInput.current?.click()} disabled={busy}>
              Upload a folder
            </button>
            <p className="small muted">Adds every photo inside a folder, including its subfolders.</p>
          </div>
          <div className="upload-option">
            <button className="btn secondary" onClick={() => videoInput.current?.click()} disabled={busy}>
              Upload a video
            </button>
            <p className="small muted">
              Turned into{" "}
              <select
                aria-label="Photos to take from each video"
                value={framesPerVideo}
                onChange={(e) => setFramesPerVideo(Number(e.target.value))}
                className="inline-select"
              >
                {FRAME_CHOICES.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>{" "}
              photos, spread evenly through the clip. MP4 works best.
            </p>
          </div>
        </div>
        <p className="small muted drop-hint">
          Or drag photos, a folder or a video onto this box. Duplicates are skipped and phone photos are turned upright. Aim for 50 to 500
          images of the scenes you care about.
        </p>
      </section>

      {upload && (
        <div className="panel stack" style={{ gap: "0.5rem" }}>
          <div className="row between">
            <span>
              {upload.phase ? (
                upload.phase
              ) : (
                <>
                  Uploaded <span className="num">{upload.done}</span> of <span className="num">{upload.total}</span>
                </>
              )}
            </span>
            {!upload.phase && upload.done === upload.total && upload.total > 0 && (
              <Link className="btn small" to="label">
                Auto-label them
              </Link>
            )}
          </div>
          <Progress value={upload.phase ? upload.phaseProgress ?? 0 : upload.total ? upload.done / upload.total : 0} />
          {upload.skipped.length > 0 && (
            <details className="small muted">
              <summary>{upload.skipped.length} skipped</summary>
              <ul>{upload.skipped.slice(0, 50).map((s) => <li key={s}>{s}</li>)}</ul>
            </details>
          )}
        </div>
      )}

      <div className="row between">
        <div className="filters" role="tablist" aria-label="Filter images">
          {FILTERS.map((f) => (
            <button key={f.key} role="tab" aria-selected={filter === f.key} className={filter === f.key ? "on" : ""} onClick={() => setFilter(f.key)}>
              {f.label}
            </button>
          ))}
        </div>
        <span className="small muted num">{total} images</span>
      </div>

      {items.length === 0 && !images.isLoading ? (
        <div className="empty-state">
          <p>{filter ? "No images in this state." : "No images yet. Drop a folder of photos above to begin."}</p>
        </div>
      ) : (
        <div className="thumbs">
          {items.map((img) => (
            <Link key={img.id} to={`review/${img.id}`} className={`thumb ${img.status}`} title={`${img.filename} (${STATUS_TEXT[img.status]})`}>
              <img src={fileUrl(img.thumb_url)} alt={img.filename} loading="lazy" />
              {img.status === "needs_review" && <GreaseCircle seed={img.id} strength={img.uncertainty} />}
              <span className="cap">
                <span>{STATUS_TEXT[img.status]}</span>
                <span className="num">{img.labelled || img.status === "reviewed" ? `${img.n_boxes} box${img.n_boxes === 1 ? "" : "es"}` : ""}</span>
              </span>
            </Link>
          ))}
        </div>
      )}
      {images.hasNextPage && (
        <button className="btn secondary" style={{ justifySelf: "center" }} onClick={() => images.fetchNextPage()} disabled={images.isFetchingNextPage}>
          Show more
        </button>
      )}
    </div>
  );
}

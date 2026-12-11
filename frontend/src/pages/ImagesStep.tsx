import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";

import { GreaseCircle, Progress } from "../components/bits";
import { api, fileUrl, type ImageItem, type Status } from "../lib/api";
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

export default function ImagesStep() {
  const { project, refresh } = useProject();
  const qc = useQueryClient();
  const [filter, setFilter] = useState("");
  const [over, setOver] = useState(false);
  const [upload, setUpload] = useState<{ done: number; total: number; skipped: string[] } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const images = useInfiniteQuery({
    queryKey: ["images", project.id, filter],
    queryFn: ({ pageParam }) => api.images(project.id, { status: filter, offset: pageParam, limit: PAGE, sort: filter === "needs_review" ? "uncertainty" : "newest" }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (pages.length * PAGE < last.total ? pages.length * PAGE : undefined),
  });
  const items: ImageItem[] = images.data?.pages.flatMap((p) => p.items) ?? [];
  const total = images.data?.pages[0]?.total ?? 0;

  async function handleFiles(list: FileList | File[]) {
    const files = Array.from(list).filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|bmp|tiff?)$/i.test(f.name));
    if (!files.length) return;
    const state = { done: 0, total: files.length, skipped: [] as string[] };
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
      <div
        className={`dropzone ${over ? "over" : ""}`}
        role="button"
        tabIndex={0}
        onClick={() => fileInput.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && fileInput.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void handleFiles(e.dataTransfer.files);
        }}
      >
        <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={(e) => e.target.files && handleFiles(e.target.files)} />
        <p style={{ margin: "0 auto", fontSize: "var(--step-1)", color: "var(--ink)" }}>Drop raw, unlabelled photos here, or click to choose</p>
        <p className="small" style={{ margin: "0.35rem auto 0" }}>
          JPG, PNG or WebP. Duplicates are skipped and phone photos are rotated upright automatically. Somewhere between 50 and 500 images of
          the scenes you care about works well.
        </p>
      </div>

      {upload && (
        <div className="panel stack" style={{ gap: "0.5rem" }}>
          <div className="row between">
            <span>
              Uploaded <span className="num">{upload.done}</span> of <span className="num">{upload.total}</span>
            </span>
            {upload.done === upload.total && (
              <Link className="btn small" to="label">
                Auto-label them
              </Link>
            )}
          </div>
          <Progress value={upload.done / upload.total} />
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

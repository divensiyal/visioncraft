// Turning whatever people have (folders, videos) into image files, in the browser.
// Nothing here talks to the server: frames are cut locally and uploaded like photos.

const IMAGE_RE = /\.(jpe?g|png|webp|bmp|tiff?)$/i;
const VIDEO_RE = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;

export const isImage = (f: File) => f.type.startsWith("image/") || IMAGE_RE.test(f.name);
export const isVideo = (f: File) => f.type.startsWith("video/") || VIDEO_RE.test(f.name);

/** Files from a drop, walking into dropped folders (Chrome, Edge, Firefox, Safari). */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items ?? [])
    .map((it) => (it.kind === "file" ? it.webkitGetAsEntry?.() : null))
    .filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return Array.from(dt.files);
  const out: File[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const f = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      out.push(f);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // readEntries returns results in chunks until it returns an empty array
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e);
      }
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

/** Cut ``count`` evenly spaced frames out of a video as JPEG files. */
export async function framesFromVideo(file: File, count: number, onProgress?: (frac: number) => void): Promise<File[]> {
  const url = URL.createObjectURL(file);
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = url;
  try {
    await new Promise<void>((res, rej) => {
      v.onloadeddata = () => res();
      v.onerror = () => rej(new Error(`${file.name}: this browser can't decode the video. MP4 (H.264) works everywhere.`));
    });
    const dur = v.duration;
    if (!Number.isFinite(dur) || dur <= 0 || !v.videoWidth) throw new Error(`${file.name}: couldn't read the video length.`);
    // at most two frames per second, so short clips don't produce near-duplicates
    const n = Math.max(1, Math.min(count, Math.floor(dur * 2)));
    const scale = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    const ctx = canvas.getContext("2d")!;
    const base = file.name.replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "_").slice(0, 60);
    const out: File[] = [];
    for (let i = 0; i < n; i++) {
      const t = (dur * (i + 0.5)) / n;
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`${file.name}: seeking timed out`)), 15000);
        v.onseeked = () => {
          clearTimeout(timer);
          res();
        };
        v.currentTime = t;
      });
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.9));
      if (blob) out.push(new File([blob], `${base}_${t.toFixed(1).replace(".", "s")}.jpg`, { type: "image/jpeg" }));
      onProgress?.((i + 1) / n);
    }
    return out;
  } finally {
    v.removeAttribute("src");
    v.load();
    URL.revokeObjectURL(url);
  }
}

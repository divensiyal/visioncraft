// Deleting images with an undo window.
//
// Images disappear from the UI at once, an "Undo" toast appears, and the delete is only
// sent to the server when the toast runs out (or the page is closed). This keeps deleting
// fast and forgiving without "are you sure?" dialogs.

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { API_BASE, api, type ImageItem, workspaceId } from "./api";
import { toast } from "./toast";

const UNDO_MS = 5000;

interface Batch {
  projectId: string;
  ids: string[];
  timer: ReturnType<typeof setTimeout>;
  toastId: number;
  sending: boolean;
}

let seq = 0;
const batches = new Map<number, Batch>();
let hidden: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function emit(animate = false) {
  const update = () => {
    hidden = new Set([...batches.values()].flatMap((b) => b.ids));
    listeners.forEach((l) => l());
  };
  // Let the grid glide into its new layout where the browser supports it.
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (animate && doc.startViewTransition && !reduce) doc.startViewTransition(() => flushSync(update));
  else update();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Ids of images that are deleted (or about to be) and should not be shown. */
export function useHiddenImages(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => hidden);
}

type ImagePages = InfiniteData<{ total: number; items: ImageItem[] }>;

function refreshAfterDelete(qc: QueryClient, projectId: string, ids: string[]) {
  const gone = new Set(ids);
  ids.forEach((id) => qc.removeQueries({ queryKey: ["image", id] }));
  // Prune cached lists too, so a grid that isn't on screen right now can't flash the
  // deleted images back for a moment when it is opened again.
  qc.setQueriesData<ImagePages>({ queryKey: ["images", projectId] }, (d) =>
    d && {
      ...d,
      pages: d.pages.map((p) => {
        const items = p.items.filter((i) => !gone.has(i.id));
        return { total: p.total - (p.items.length - items.length), items };
      }),
    },
  );
  qc.setQueryData<ImageItem[]>(["queue", projectId], (q) => q?.filter((i) => !gone.has(i.id)));
  return Promise.all([
    qc.invalidateQueries({ queryKey: ["images", projectId] }),
    qc.invalidateQueries({ queryKey: ["project", projectId] }),
    qc.invalidateQueries({ queryKey: ["queue", projectId] }),
    qc.invalidateQueries({ queryKey: ["quality", projectId] }),
    qc.invalidateQueries({ queryKey: ["projects"] }),
  ]);
}

async function send(key: number, qc: QueryClient) {
  const b = batches.get(key);
  if (!b || b.sending) return;
  b.sending = true;
  toast.dismiss(b.toastId);
  try {
    await api.deleteImages(b.projectId, b.ids);
    await refreshAfterDelete(qc, b.projectId, b.ids);
    batches.delete(key);
    emit();
  } catch (e) {
    batches.delete(key);
    emit(true);
    toast.error(`Couldn’t delete: ${(e as Error).message}`);
  }
}

/** Hide ``ids`` now and delete them for real after a short undo window. */
export function deleteImagesWithUndo(qc: QueryClient, projectId: string, ids: string[], opts: { animate?: boolean } = {}) {
  ids = ids.filter((id) => !hidden.has(id));
  if (!ids.length) return;
  const key = ++seq;
  const n = ids.length;
  const toastId = toast.show({
    message: n === 1 ? "Image deleted" : `${n} images deleted`,
    duration: UNDO_MS,
    action: {
      label: "Undo",
      run: () => {
        const b = batches.get(key);
        if (!b || b.sending) return;
        clearTimeout(b.timer);
        batches.delete(key);
        emit(opts.animate);
      },
    },
  });
  const timer = setTimeout(() => void send(key, qc), UNDO_MS);
  batches.set(key, { projectId, ids, timer, toastId, sending: false });
  emit(opts.animate);
}

// Closing or reloading the tab inside the undo window still deletes what was deleted.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const b of batches.values()) {
      if (b.sending) continue;
      clearTimeout(b.timer);
      for (let i = 0; i < b.ids.length; i += 1500) {
        // keepalive requests survive the page going away (bodies are capped at 64 kB)
        void fetch(`${API_BASE}/api/projects/${b.projectId}/images/delete`, {
          method: "POST",
          keepalive: true,
          headers: { "Content-Type": "application/json", "X-Workspace": workspaceId() },
          body: JSON.stringify({ ids: b.ids.slice(i, i + 1500) }),
        }).catch(() => {});
      }
      b.sending = true;
    }
  });
}

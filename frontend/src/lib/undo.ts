// Deleting things with an undo window.
//
// Whatever was deleted disappears at once and a popup offers "Undo". The server is only
// told when the popup runs out (or the page is closed), so undoing brings everything back
// exactly as it was, and there is no need for "are you sure?" questions.

import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { API_BASE, api, type ImageItem, workspaceId } from "./api";
import { toast } from "./toast";

export const UNDO_MS = 8000;

interface Pending {
  ids: string[];
  /** delete for real */
  commit: () => Promise<unknown>;
  /** delete for real while the page is closing (must use keepalive requests) */
  onPageClose: () => void;
  timer: ReturnType<typeof setTimeout>;
  toastId: number;
  sending?: Promise<void>;
}

let seq = 0;
const pending = new Map<number, Pending>();
let hidden: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function emit(animate = false) {
  const update = () => {
    hidden = new Set([...pending.values()].flatMap((b) => b.ids));
    listeners.forEach((l) => l());
  };
  // Let the grid glide into its new layout where the browser supports it.
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (animate && doc.startViewTransition && !reduce) doc.startViewTransition(() => flushSync(update));
  else update();
}

/** Ids (of images, detectors or models) that are deleted, or about to be, and should not be shown. */
export function useHidden(): ReadonlySet<string> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => hidden,
  );
}

function send(key: number): Promise<void> {
  const b = pending.get(key);
  if (!b) return Promise.resolve();
  if (b.sending) return b.sending;
  clearTimeout(b.timer);
  toast.dismiss(b.toastId);
  b.sending = (async () => {
    try {
      await b.commit();
      pending.delete(key);
      emit();
    } catch (e) {
      pending.delete(key);
      emit(true); // it still exists, so show it again
      toast.error(`Couldn’t delete: ${(e as Error).message}`);
    }
  })();
  return b.sending;
}

function deleteWithUndo(opts: { message: string; animate?: boolean } & Pick<Pending, "ids" | "commit" | "onPageClose">) {
  const ids = opts.ids.filter((id) => !hidden.has(id));
  if (!ids.length) return;
  const key = ++seq;
  const toastId = toast.show({
    message: opts.message,
    duration: UNDO_MS,
    action: {
      label: "Undo",
      run: () => {
        const b = pending.get(key);
        if (!b || b.sending) return;
        clearTimeout(b.timer);
        pending.delete(key);
        emit(opts.animate);
      },
    },
  });
  pending.set(key, { ids, commit: opts.commit, onPageClose: opts.onPageClose, toastId, timer: setTimeout(() => void send(key), UNDO_MS) });
  emit(opts.animate);
}

/** Finish waiting deletes now. Call before starting a job, so it doesn't work on deleted images. */
export async function finishDeletes() {
  await Promise.all([...pending.keys()].map(send));
}

const keepalive = (path: string, method: string, body?: unknown) =>
  void fetch(`${API_BASE}${path}`, {
    method,
    keepalive: true, // survives the page going away (bodies are capped at 64 kB)
    headers: { "X-Workspace": workspaceId(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => {});

if (typeof window !== "undefined") {
  // Closing or reloading the tab inside the undo window still deletes what was deleted.
  window.addEventListener("pagehide", () => {
    for (const b of pending.values()) {
      if (b.sending) continue;
      clearTimeout(b.timer);
      b.onPageClose();
      b.sending = Promise.resolve();
    }
  });
}

// ---------------------------------------------------------------- what can be deleted
type ImagePages = InfiniteData<{ total: number; items: ImageItem[] }>;

export function deleteImages(qc: QueryClient, projectId: string, ids: string[], opts: { animate?: boolean } = {}) {
  deleteWithUndo({
    ids,
    animate: opts.animate,
    message: ids.length === 1 ? "Photo deleted" : `${ids.length} photos deleted`,
    commit: async () => {
      await api.deleteImages(projectId, ids);
      const gone = new Set(ids);
      ids.forEach((id) => qc.removeQueries({ queryKey: ["image", id] }));
      // Prune cached lists too, so a grid that isn't on screen right now can't flash the
      // deleted photos back for a moment when it is opened again.
      qc.setQueriesData<ImagePages>({ queryKey: ["images", projectId] }, (d) =>
        d && {
          ...d,
          pages: d.pages.map((p) => {
            const items = p.items.filter((i) => !gone.has(i.id));
            return { total: p.total - (p.items.length - items.length), items };
          }),
        },
      );
      qc.setQueriesData<ImageItem[]>({ queryKey: ["queue", projectId] }, (q) => q?.filter((i) => !gone.has(i.id)));
      await Promise.all([
        ...["images", "project", "queue", "quality"].map((k) => qc.invalidateQueries({ queryKey: [k, projectId] })),
        qc.invalidateQueries({ queryKey: ["projects"] }),
      ]);
    },
    onPageClose: () => {
      for (let i = 0; i < ids.length; i += 1500) keepalive(`/api/projects/${projectId}/images/delete`, "POST", { ids: ids.slice(i, i + 1500) });
    },
  });
}

export function deleteDetector(qc: QueryClient, p: { id: string; name: string }) {
  deleteWithUndo({
    ids: [p.id],
    message: `“${p.name}” deleted`,
    commit: async () => {
      await api.deleteProject(p.id);
      await qc.invalidateQueries({ queryKey: ["projects"] });
    },
    onPageClose: () => keepalive(`/api/projects/${p.id}`, "DELETE"),
  });
}

export function deleteModel(qc: QueryClient, projectId: string, m: { id: string; name: string }) {
  deleteWithUndo({
    ids: [m.id],
    message: `Model “${m.name}” deleted`,
    commit: async () => {
      await api.deleteModel(m.id);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["models", projectId] }),
        qc.invalidateQueries({ queryKey: ["project", projectId] }),
      ]);
    },
    onPageClose: () => keepalive(`/api/models/${m.id}`, "DELETE"),
  });
}

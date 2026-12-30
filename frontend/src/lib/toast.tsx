// The popups at the bottom of the page. A module-level store, so anything (including code
// that outlives the component that started it, like a delayed delete) can show one.

import { RotateCcw, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  message: string;
  tone?: "default" | "error";
  action?: ToastAction;
  /** ms before it disappears on its own */
  duration: number;
  /** a new popup with the same slot replaces the old one instead of stacking up */
  slot?: string;
}

let seq = 0;
let toasts: Toast[] = [];
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const toast = {
  show(t: Omit<Toast, "id" | "duration"> & { duration?: number }): number {
    const id = ++seq;
    const item: Toast = { duration: t.tone === "error" ? 7000 : 4000, ...t, id };
    toasts = [...toasts.filter((x) => !item.slot || x.slot !== item.slot), item].slice(-3);
    timers.set(id, setTimeout(() => toast.dismiss(id), item.duration));
    emit();
    return id;
  },
  error(message: string) {
    return toast.show({ message, tone: "error" });
  },
  dismiss(id: number) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (!toasts.some((t) => t.id === id)) return;
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  },
  /** Run the newest popup's action (Ctrl+Z). Returns false when there is nothing to undo. */
  undoLast(): boolean {
    const t = [...toasts].reverse().find((x) => x.action?.label === "Undo");
    if (!t) return false;
    t.action!.run();
    toast.dismiss(t.id);
    return true;
  },
};

export function Toaster() {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key.toLowerCase() !== "z" || !(e.ctrlKey || e.metaKey) || e.shiftKey) return;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) return;
      if (toast.undoLast()) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast ${t.tone === "error" ? "error" : ""}`}>
          <span className="toast-msg">{t.message}</span>
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                t.action!.run();
                toast.dismiss(t.id);
              }}
            >
              {t.action.label === "Undo" && <RotateCcw size={15} />}
              {t.action.label}
            </button>
          )}
          <button className="toast-close" aria-label="Close" onClick={() => toast.dismiss(t.id)}>
            <X size={16} />
          </button>
          {t.action && <span className="toast-timer" style={{ animationDuration: `${t.duration}ms` }} />}
        </div>
      ))}
    </div>
  );
}

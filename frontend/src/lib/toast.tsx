// Tiny toast system: a module-level store, so anything (including code that outlives
// the component that started it, like a delayed delete) can show a message.

import { X } from "lucide-react";
import { useSyncExternalStore } from "react";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  message: string;
  tone?: "default" | "error";
  action?: ToastAction;
  /** ms before it disappears on its own; 0 keeps it until dismissed */
  duration: number;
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
    toasts = [...toasts, item].slice(-3);
    if (item.duration > 0) timers.set(id, setTimeout(() => toast.dismiss(id), item.duration));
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
};

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function Toaster() {
  const list = useSyncExternalStore(subscribe, () => toasts);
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
              {t.action.label}
            </button>
          )}
          <button className="toast-close" aria-label="Dismiss" onClick={() => toast.dismiss(t.id)}>
            <X size={15} />
          </button>
          {t.duration > 0 && <span className="toast-timer" style={{ animationDuration: `${t.duration}ms` }} />}
        </div>
      ))}
    </div>
  );
}

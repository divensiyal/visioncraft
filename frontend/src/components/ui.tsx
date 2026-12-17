import { type ReactNode, useEffect, useId, useRef, useState } from "react";

/** A button that opens a small floating menu. Closes on outside click, Escape, or picking an item. */
export function Menu({
  label,
  trigger,
  className = "btn secondary",
  align = "end",
  disabled,
  children,
}: {
  label: string;
  trigger: ReactNode;
  className?: string;
  align?: "start" | "end";
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        root.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    // move focus into the menu for keyboard users
    root.current?.querySelector<HTMLElement>(".menu [role=menuitem]")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="menu-root" ref={root}>
      <button className={className} aria-haspopup="menu" aria-expanded={open} aria-controls={id} aria-label={label} title={label} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        {trigger}
      </button>
      {open && (
        <div className={`menu ${align}`} role="menu" id={id}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function MenuItem({ icon, children, danger, onClick, hint }: { icon?: ReactNode; children: ReactNode; danger?: boolean; hint?: ReactNode; onClick: () => void }) {
  return (
    <button role="menuitem" className={`menu-item ${danger ? "danger" : ""}`} onClick={onClick}>
      {icon && <span className="menu-icon">{icon}</span>}
      <span className="menu-text">
        {children}
        {hint && <span className="menu-hint">{hint}</span>}
      </span>
    </button>
  );
}

/** Modal confirmation built on <dialog>, so focus trapping and Escape come for free. */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose(); // click on the backdrop
      }}
    >
      <div className="stack" style={{ gap: "0.75rem" }}>
        <h3>{title}</h3>
        <div className="muted">{children}</div>
        <div className="row" style={{ justifyContent: "flex-end", marginTop: "0.5rem" }}>
          <button className="btn ghost" onClick={onClose} autoFocus>
            Cancel
          </button>
          <button className="btn danger-solid" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/** A plain modal (same mechanics as ConfirmDialog) for showing information. */
export function Dialog({ open, title, children, onClose }: { open: boolean; title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="stack" style={{ gap: "0.9rem" }}>
        <div className="row between" style={{ flexWrap: "nowrap" }}>
          <h3>{title}</h3>
          <button className="btn ghost small icon" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

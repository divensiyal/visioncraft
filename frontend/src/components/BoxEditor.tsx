import { useRef, useState } from "react";

import type { LabelClass } from "../lib/api";

export interface EditorBox {
  key: string;
  class_id: number;
  x1: number; // normalised 0..1
  y1: number;
  x2: number;
  y2: number;
  /** suggested = a guess of the labelling models, drawn in red; saved like the others unless deleted */
  kind: "kept" | "suggested";
  conf?: number;
  votes?: number;
  support?: number;
  reason?: string;
}

type Drag =
  | { mode: "draw"; x0: number; y0: number; x: number; y: number }
  | { mode: "move"; key: string; dx: number; dy: number; orig: EditorBox }
  | { mode: "resize"; key: string; corner: "nw" | "ne" | "sw" | "se"; orig: EditorBox };

const clamp = (v: number) => Math.max(0, Math.min(1, v));

export default function BoxEditor({
  src,
  width,
  height,
  boxes,
  classes,
  selected,
  drawClassId,
  onChange,
  onSelect,
}: {
  src: string;
  width: number;
  height: number;
  boxes: EditorBox[];
  classes: LabelClass[];
  selected: string | null;
  drawClassId: number | null;
  onChange: (boxes: EditorBox[]) => void;
  onSelect: (key: string | null) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const color = (id: number) => classes.find((c) => c.id === id)?.color ?? "#888";
  const name = (id: number) => classes.find((c) => c.id === id)?.name ?? "?";

  // pointer -> normalised image coordinates
  const pt = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  };

  const onDown = (e: React.PointerEvent, target?: { key: string; corner?: "nw" | "ne" | "sw" | "se" }) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = pt(e);
    if (target) {
      const b = boxes.find((x) => x.key === target.key)!;
      onSelect(b.key);
      if (target.corner) setDrag({ mode: "resize", key: b.key, corner: target.corner, orig: b });
      else setDrag({ mode: "move", key: b.key, dx: p.x - b.x1, dy: p.y - b.y1, orig: b });
    } else {
      onSelect(null);
      if (drawClassId !== null) setDrag({ mode: "draw", x0: p.x, y0: p.y, x: p.x, y: p.y });
    }
  };

  const onMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const p = pt(e);
    if (drag.mode === "draw") {
      setDrag({ ...drag, x: p.x, y: p.y });
    } else if (drag.mode === "move") {
      const w = drag.orig.x2 - drag.orig.x1;
      const h = drag.orig.y2 - drag.orig.y1;
      const x1 = Math.max(0, Math.min(1 - w, p.x - drag.dx));
      const y1 = Math.max(0, Math.min(1 - h, p.y - drag.dy));
      onChange(boxes.map((b) => (b.key === drag.key ? { ...b, x1, y1, x2: x1 + w, y2: y1 + h } : b)));
    } else {
      const o = drag.orig;
      const n = { ...o };
      if (drag.corner.includes("w")) n.x1 = p.x;
      if (drag.corner.includes("e")) n.x2 = p.x;
      if (drag.corner.includes("n")) n.y1 = p.y;
      if (drag.corner.includes("s")) n.y2 = p.y;
      onChange(
        boxes.map((b) =>
          b.key === drag.key
            ? { ...b, x1: Math.min(n.x1, n.x2), x2: Math.max(n.x1, n.x2), y1: Math.min(n.y1, n.y2), y2: Math.max(n.y1, n.y2) }
            : b,
        ),
      );
    }
  };

  const onUp = () => {
    if (drag?.mode === "draw" && drawClassId !== null) {
      const x1 = Math.min(drag.x0, drag.x);
      const x2 = Math.max(drag.x0, drag.x);
      const y1 = Math.min(drag.y0, drag.y);
      const y2 = Math.max(drag.y0, drag.y);
      if ((x2 - x1) * width > 4 && (y2 - y1) * height > 4) {
        const key = `new-${Date.now()}`;
        onChange([...boxes, { key, class_id: drawClassId, x1, y1, x2, y2, kind: "kept" }]);
        onSelect(key);
      }
    } else if (drag && drag.mode !== "draw") {
      // editing a suggestion counts as accepting it
      onChange(boxes.map((b) => (b.key === drag.key && b.kind === "suggested" ? { ...b, kind: "kept" } : b)));
    }
    setDrag(null);
  };

  const W = width;
  const H = height;
  const hs = Math.max(W, H) / 110; // handle size in image px

  return (
    <div className="canvas" style={{ "--ratio": W / H } as React.CSSProperties}>
      <img src={src} alt="" draggable={false} style={{ aspectRatio: `${W} / ${H}` }} />
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        onPointerDown={(e) => onDown(e)}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => setDrag(null)}
        role="img"
        aria-label={`${boxes.length} boxes. Drag on empty space to draw a box.`}
      >
        {boxes.map((b) => {
          const c = b.kind === "suggested" ? "var(--look)" : color(b.class_id);
          const sel = b.key === selected;
          const x = b.x1 * W;
          const y = b.y1 * H;
          const w = (b.x2 - b.x1) * W;
          const h = (b.y2 - b.y1) * H;
          return (
            <g key={b.key} className={`bx ${b.kind === "suggested" ? "uncertain" : ""} ${sel ? "selected" : ""}`}>
              <rect className="fill" x={x} y={y} width={w} height={h} fill={c} opacity={sel ? 0.16 : 0.06} />
              {/* Only a box's edge grabs it (inside stays free for drawing more boxes);
                  once selected, its whole area can be dragged to move it. */}
              <rect className="body" x={x} y={y} width={w} height={h} stroke={c} onPointerDown={(e) => onDown(e, { key: b.key })} />
              <rect className="hit" x={x} y={y} width={w} height={h} onPointerDown={(e) => onDown(e, { key: b.key })} />
              {(sel || b.kind === "suggested") && (
                <text x={x + 3} y={Math.max(y - 5, hs * 2.2)} fill={c} fontSize={hs * 2.6} fontWeight={650} style={{ pointerEvents: "none", paintOrder: "stroke" }} stroke="white" strokeWidth={hs * 0.5}>
                  {name(b.class_id)}
                  {b.kind === "suggested" ? " ?" : ""}
                </text>
              )}
              {sel &&
                (["nw", "ne", "sw", "se"] as const).map((k) => (
                  <rect
                    key={k}
                    className="handle"
                    x={(k.includes("w") ? x : x + w) - hs / 2}
                    y={(k.includes("n") ? y : y + h) - hs / 2}
                    width={hs}
                    height={hs}
                    style={{ cursor: k === "nw" || k === "se" ? "nwse-resize" : "nesw-resize" }}
                    onPointerDown={(e) => onDown(e, { key: b.key, corner: k })}
                  />
                ))}
            </g>
          );
        })}
        {drag?.mode === "draw" && drawClassId !== null && (
          <rect
            x={Math.min(drag.x0, drag.x) * W}
            y={Math.min(drag.y0, drag.y) * H}
            width={Math.abs(drag.x - drag.x0) * W}
            height={Math.abs(drag.y - drag.y0) * H}
            fill="none"
            stroke={color(drawClassId)}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            strokeDasharray="4 3"
          />
        )}
      </svg>
    </div>
  );
}

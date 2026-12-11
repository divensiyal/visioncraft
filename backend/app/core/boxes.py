"""Box geometry helpers. All boxes are float arrays in normalised xyxy format."""

from __future__ import annotations

import numpy as np


def as_boxes(x) -> np.ndarray:
    a = np.asarray(x, dtype=np.float64)
    if a.size == 0:
        return np.zeros((0, 4), dtype=np.float64)
    return a.reshape(-1, 4)


def area(boxes: np.ndarray) -> np.ndarray:
    boxes = as_boxes(boxes)
    return np.clip(boxes[:, 2] - boxes[:, 0], 0, None) * np.clip(boxes[:, 3] - boxes[:, 1], 0, None)


def iou_matrix(a, b) -> np.ndarray:
    """Pairwise IoU between boxes ``a`` (N,4) and ``b`` (M,4) -> (N, M)."""
    a, b = as_boxes(a), as_boxes(b)
    if len(a) == 0 or len(b) == 0:
        return np.zeros((len(a), len(b)), dtype=np.float64)
    tl = np.maximum(a[:, None, :2], b[None, :, :2])
    br = np.minimum(a[:, None, 2:], b[None, :, 2:])
    wh = np.clip(br - tl, 0, None)
    inter = wh[..., 0] * wh[..., 1]
    union = area(a)[:, None] + area(b)[None, :] - inter
    return np.where(union > 0, inter / np.maximum(union, 1e-12), 0.0)


def hflip(boxes) -> np.ndarray:
    """Mirror normalised boxes horizontally (used to undo flip test-time augmentation)."""
    b = as_boxes(boxes).copy()
    x1 = 1.0 - b[:, 2]
    x2 = 1.0 - b[:, 0]
    b[:, 0], b[:, 2] = x1, x2
    return b


def clip01(boxes) -> np.ndarray:
    return np.clip(as_boxes(boxes), 0.0, 1.0)


def greedy_match(iou: np.ndarray, thr: float) -> list[tuple[int, int]]:
    """Greedy one-to-one matching on an IoU matrix (rows/cols already in priority order
    is NOT assumed: pairs are taken by descending IoU)."""
    if iou.size == 0:
        return []
    pairs = np.argwhere(iou >= thr)
    if len(pairs) == 0:
        return []
    order = np.argsort(-iou[pairs[:, 0], pairs[:, 1]], kind="stable")
    used_r, used_c, out = set(), set(), []
    for r, c in pairs[order]:
        if r in used_r or c in used_c:
            continue
        used_r.add(int(r))
        used_c.add(int(c))
        out.append((int(r), int(c)))
    return out

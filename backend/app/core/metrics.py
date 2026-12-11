"""Detection metrics (COCO-style AP) and label-quality metrics, in plain numpy.

Used to compare the foundation-model teacher and the distilled student against the
human-verified *gold* set with exactly the same code, so the comparison is fair.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

from .boxes import as_boxes, greedy_match, iou_matrix

# A prediction is (cls, x1, y1, x2, y2, score); a ground-truth box is (cls, x1, y1, x2, y2).
Pred = Sequence[float]
GT = Sequence[float]

IOU_THRESHOLDS = np.round(np.arange(0.5, 0.951, 0.05), 2)


_REC_THRS = np.linspace(0.0, 1.0, 101)


def _ap_from_pr(recall: np.ndarray, precision: np.ndarray) -> float:
    """COCO 101-point interpolated AP (same procedure as pycocotools).

    For each recall threshold r, take the best precision achieved at any recall >= r;
    thresholds beyond the maximum recall contribute 0.
    """
    if recall.size == 0:
        return 0.0
    env = np.flip(np.maximum.accumulate(np.flip(precision)))  # monotone precision envelope
    idx = np.searchsorted(recall, _REC_THRS, side="left")
    q = np.where(idx < len(env), env[np.minimum(idx, len(env) - 1)], 0.0)
    return float(q.mean())


def _match_class(preds_per_img, gts_per_img, cls, iou_thr):
    """Return (scores, is_tp) for every prediction of ``cls`` and the GT count."""
    scores, tps, n_gt = [], [], 0
    for preds, gts in zip(preds_per_img, gts_per_img, strict=True):
        p = [x for x in preds if int(x[0]) == cls]
        g = [x for x in gts if int(x[0]) == cls]
        n_gt += len(g)
        if not p:
            continue
        p = sorted(p, key=lambda x: -x[5])
        pb = as_boxes([x[1:5] for x in p])
        gb = as_boxes([x[1:5] for x in g])
        ious = iou_matrix(pb, gb)
        matched = set()
        for i in range(len(p)):
            scores.append(p[i][5])
            if len(g) == 0:
                tps.append(False)
                continue
            # best still-unmatched GT for this prediction (predictions in score order)
            cand = [(ious[i, j], j) for j in range(len(g)) if j not in matched and ious[i, j] >= iou_thr]
            if cand:
                _, j = max(cand)
                matched.add(j)
                tps.append(True)
            else:
                tps.append(False)
    return np.asarray(scores, dtype=np.float64), np.asarray(tps, dtype=bool), n_gt


def evaluate(
    preds_per_img: list[list[Pred]],
    gts_per_img: list[list[GT]],
    n_classes: int,
    conf_threshold: float = 0.25,
) -> dict:
    """mAP50, mAP50-95, plus precision/recall/F1 at ``conf_threshold``.

    Classes with no ground truth in the evaluation set are skipped (COCO convention).
    """
    assert len(preds_per_img) == len(gts_per_img)
    per_class = {}
    ap50s, ap5095s = [], []
    tp_at, fp_at, gt_total = 0, 0, 0

    for c in range(n_classes):
        aps = []
        for thr in IOU_THRESHOLDS:
            scores, tps, n_gt = _match_class(preds_per_img, gts_per_img, c, float(thr))
            if n_gt == 0:
                aps = None
                break
            order = np.argsort(-scores, kind="stable")
            tps_sorted = tps[order]
            ctp = np.cumsum(tps_sorted)
            cfp = np.cumsum(~tps_sorted)
            recall = ctp / n_gt
            precision = ctp / np.maximum(ctp + cfp, 1e-12)
            aps.append(_ap_from_pr(recall, precision))
            if thr == 0.5:
                keep = scores >= conf_threshold
                c_tp, c_fp = int(tps[keep].sum()), int((~tps[keep]).sum())
                tp_at += c_tp
                fp_at += c_fp
                gt_total += n_gt
                per_class[c] = {
                    "ap50": aps[0],
                    "precision": c_tp / max(c_tp + c_fp, 1),
                    "recall": c_tp / max(n_gt, 1),
                    "n_gt": n_gt,
                }
        if aps is None:
            continue
        per_class[c]["ap50_95"] = float(np.mean(aps))
        ap50s.append(aps[0])
        ap5095s.append(float(np.mean(aps)))

    precision = tp_at / max(tp_at + fp_at, 1)
    recall = tp_at / max(gt_total, 1)
    f1 = 2 * precision * recall / max(precision + recall, 1e-12)
    return {
        "map50": float(np.mean(ap50s)) if ap50s else 0.0,
        "map50_95": float(np.mean(ap5095s)) if ap5095s else 0.0,
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "n_images": len(gts_per_img),
        "n_gt": gt_total,
        "per_class": per_class,
    }


def label_agreement(proposed: list[list[GT]], final: list[list[GT]], iou_thr: float = 0.5) -> dict:
    """How well did auto-labels match what the human finally kept?

    Treats ``proposed`` as predictions without scores and ``final`` as truth.
    Returns precision (share of proposed boxes the human kept), recall (share of the
    final boxes the teacher had found) and counts of human edits.
    """
    tp = fp = fn = 0
    for prop, fin in zip(proposed, final, strict=True):
        pb = as_boxes([x[1:5] for x in prop])
        fb = as_boxes([x[1:5] for x in fin])
        ious = iou_matrix(pb, fb)
        # zero-out cross-class pairs so they can't match
        for i, p in enumerate(prop):
            for j, f in enumerate(fin):
                if int(p[0]) != int(f[0]):
                    ious[i, j] = 0.0
        m = greedy_match(ious, iou_thr)
        tp += len(m)
        fp += len(prop) - len(m)
        fn += len(fin) - len(m)
    precision = tp / max(tp + fp, 1)
    recall = tp / max(tp + fn, 1)
    return {
        "precision": precision,
        "recall": recall,
        "kept": tp,
        "removed_or_moved": fp,
        "added": fn,
        "n_images": len(final),
    }


def wilson_interval(successes: int, n: int, z: float = 1.96) -> tuple[float, float]:
    """95% Wilson score interval - used to put error bars on audited label precision."""
    if n == 0:
        return (0.0, 1.0)
    p = successes / n
    denom = 1 + z**2 / n
    centre = (p + z**2 / (2 * n)) / denom
    half = z * np.sqrt(p * (1 - p) / n + z**2 / (4 * n**2)) / denom
    return (float(max(0.0, centre - half)), float(min(1.0, centre + half)))

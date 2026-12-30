"""Consensus auto-labeling.

Several *voters* look at every image. A voter is one teacher pass, e.g.
``yoloe-26s | original image | primary prompt`` or ``yoloe-26s | flipped | synonym``.
Votes are fused per class with a Weighted-Boxes-Fusion style clustering, then each
fused box gets a confidence that rewards both *agreement* (how many voters found it)
and *localisation consistency* (how tightly their boxes overlap).

*Close-up* voters (see ``teachers.py``) form a second, separate panel for big objects. An
object seen by both panels keeps the more confident of the two boxes.

Boxes are then triaged:

* ``accept``    - confident; goes straight into the training set
* ``uncertain`` - shown to a human in the review queue
* ``reject``    - dropped

Images whose boxes are all accepted are auto-accepted; anything with an uncertain box
or a cross-class conflict goes to the review queue, ranked by an uncertainty score.

Everything here is pure numpy and runs in microseconds, which is why the raw votes
are stored and thresholds can be re-tuned interactively.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field

import numpy as np

from .boxes import as_boxes, iou_matrix

CLUSTER_IOU = 0.55  # members of one cluster must overlap the fused box this much
CONFLICT_IOU = 0.70  # different classes on (almost) the same box = conflict
CONFLICT_DOMINANCE = 2.0  # if one class is 2x as confident, the other is suppressed
CLOSEUP_SIDE = 0.45  # close-up voters are asked about boxes at least this long (share of the image)


@dataclass
class FusedBox:
    cls: int
    x1: float
    y1: float
    x2: float
    y2: float
    conf: float  # fused confidence in [0, 1]
    support: float  # share of applicable voters that found this object
    mean_score: float  # mean raw teacher score of the members
    loc_agreement: float  # mean IoU of members vs fused box
    votes: int
    decision: str = "accept"  # accept | uncertain | reject
    reason: str = ""

    def as_dict(self) -> dict:
        d = asdict(self)
        for k in ("x1", "y1", "x2", "y2", "conf", "support", "mean_score", "loc_agreement"):
            d[k] = round(float(d[k]), 5)
        return d


@dataclass
class ConsensusResult:
    boxes: list[FusedBox] = field(default_factory=list)
    uncertainty: float = 0.0
    status: str = "auto_accepted"  # auto_accepted | needs_review

    @property
    def accepted(self) -> list[FusedBox]:
        return [b for b in self.boxes if b.decision == "accept"]

    @property
    def uncertain(self) -> list[FusedBox]:
        return [b for b in self.boxes if b.decision == "uncertain"]

    def as_dict(self) -> dict:
        return {
            "boxes": [b.as_dict() for b in self.boxes if b.decision != "reject"],
            "uncertainty": round(float(self.uncertainty), 5),
            "status": self.status,
        }


def _panels(votes: dict) -> list[list[int]]:
    """Voter indices: the normal panel, then the close-up panel if there is one."""
    specs = votes.get("voter_specs") or []
    close = {vi for vi, spec in enumerate(specs) if spec.get("closeup")}
    everyone = range(len(votes.get("voters", [])))
    return [p for p in ([vi for vi in everyone if vi not in close], sorted(close)) if p]


def _applicable_voters(votes: dict, panel: list[int], n_classes: int) -> np.ndarray:
    """(n_classes,) number of voters of a panel that were asked about each class."""
    per_voter = votes.get("voter_classes")  # list[list[int]] | None
    counts = np.zeros(n_classes, dtype=np.int64)
    for vi in panel:
        classes = per_voter[vi] if per_voter and per_voter[vi] is not None else range(n_classes)
        for c in classes:
            if 0 <= c < n_classes:
                counts[c] += 1
    return counts


def _cluster_class(boxes: np.ndarray, scores: np.ndarray, voters: np.ndarray):
    """Greedy WBF-style clustering for a single class.

    Returns a list of (fused_box, member_indices).
    """
    order = np.argsort(-scores, kind="stable")
    clusters: list[dict] = []  # {"box": (4,), "members": [idx], "voters": set}
    for i in order:
        best = None
        if clusters:
            fused = np.stack([c["box"] for c in clusters])
            ious = iou_matrix(boxes[i : i + 1], fused)[0]
            for ci in np.argsort(-ious, kind="stable"):
                if ious[ci] < CLUSTER_IOU:
                    break
                if voters[i] in clusters[ci]["voters"]:
                    continue  # a voter may only vote once per object
                best = ci
                break
        if best is None:
            clusters.append({"box": boxes[i].copy(), "members": [i], "voters": {int(voters[i])}})
        else:
            c = clusters[best]
            c["members"].append(i)
            c["voters"].add(int(voters[i]))
            m = np.array(c["members"])
            w = scores[m][:, None]
            c["box"] = (boxes[m] * w).sum(0) / w.sum()
    return [(c["box"], c["members"]) for c in clusters]


def _fuse_panel(dets: np.ndarray, n_voters_per_class: np.ndarray) -> list[FusedBox]:
    """Fuse the votes of one panel. Voters that stayed silent count as a score of 0."""
    fused: list[FusedBox] = []
    for c, vc in enumerate(n_voters_per_class.tolist()):
        if vc == 0:
            continue
        sel = dets[dets[:, 1].astype(int) == c]
        if len(sel) == 0:
            continue
        voters = sel[:, 0].astype(int)
        boxes = as_boxes(sel[:, 2:6])
        scores = np.clip(sel[:, 6], 0.0, 1.0)

        for box, members in _cluster_class(boxes, scores, voters):
            m = np.asarray(members)
            # keep each voter's best member (they can't double-vote, but be defensive)
            member_voters = voters[m]
            uniq = len(set(member_voters.tolist()))
            support = uniq / vc
            mean_score = float(scores[m].mean())
            fused_score = float(scores[m].sum()) / vc  # WBF-style: absent voters count as 0
            if len(m) >= 2:
                loc = float(iou_matrix(boxes[m], box[None, :])[:, 0].mean())
            else:
                loc = 1.0
            conf = min(1.0, fused_score * loc)
            fused.append(
                FusedBox(
                    cls=c,
                    x1=float(box[0]),
                    y1=float(box[1]),
                    x2=float(box[2]),
                    y2=float(box[3]),
                    conf=conf,
                    support=support,
                    mean_score=mean_score,
                    loc_agreement=loc,
                    votes=uniq,
                )
            )
    return fused


def _add_closeups(fused: list[FusedBox], closeups: list[FusedBox], reject_threshold: float) -> list[FusedBox]:
    """Merge the close-up panel in: new big objects are added, known ones keep the surer box."""
    out = list(fused)
    for b in closeups:
        if b.conf < reject_threshold:
            continue
        same = [i for i, a in enumerate(out) if a.cls == b.cls and _iou(a, b) >= CLUSTER_IOU]
        if not same:
            out.append(b)
            continue
        i = max(same, key=lambda i: _iou(out[i], b))
        if b.conf > out[i].conf:
            out[i] = b
    return out


def _iou(a: FusedBox, b: FusedBox) -> float:
    return float(iou_matrix(np.array([[a.x1, a.y1, a.x2, a.y2]]), np.array([[b.x1, b.y1, b.x2, b.y2]]))[0, 0])


def fuse(
    votes: dict,
    n_classes: int,
    accept_threshold: float = 0.55,
    reject_threshold: float = 0.12,
) -> ConsensusResult:
    """Fuse raw votes for one image into triaged boxes."""
    dets = np.asarray(votes.get("detections", []), dtype=np.float64).reshape(-1, 7)
    fused: list[FusedBox] = []
    for i, panel in enumerate(_panels(votes)):
        sel = dets[np.isin(dets[:, 0].astype(int), panel)]
        counts = _applicable_voters(votes, panel, n_classes)
        if i == 0:
            fused = _fuse_panel(sel, counts)
        else:
            big = np.maximum(sel[:, 4] - sel[:, 2], sel[:, 5] - sel[:, 3]) >= CLOSEUP_SIDE
            fused = _add_closeups(fused, _fuse_panel(sel[big], counts), reject_threshold)

    # --- triage -----------------------------------------------------------------
    for b in fused:
        if b.conf >= accept_threshold:
            b.decision = "accept"
        elif b.conf < reject_threshold:
            b.decision, b.reason = "reject", "low confidence"
        else:
            b.decision, b.reason = "uncertain", "voters disagree"

    _resolve_class_conflicts(fused)

    # --- image-level uncertainty -------------------------------------------------
    band = max(accept_threshold - reject_threshold, 1e-6)
    p_clear = 1.0
    for b in fused:
        if b.decision == "uncertain":
            # 1.0 in the middle of the review band, ~0 near its edges
            t = (b.conf - reject_threshold) / band
            ambiguity = 1.0 - abs(2.0 * t - 1.0)
            ambiguity = max(ambiguity, 0.35)  # anything in the band is worth a look
            if b.reason == "class conflict":
                ambiguity = max(ambiguity, 0.8)
            p_clear *= 1.0 - min(ambiguity, 0.999)
    uncertainty = 1.0 - p_clear

    # Near-misses on an otherwise empty image: maybe the teacher missed everything.
    if not any(b.decision == "accept" for b in fused):
        near = [b.conf for b in fused if b.decision == "reject"]
        if near:
            uncertainty = max(uncertainty, 0.25 * max(near) / max(reject_threshold, 1e-6))

    status = "needs_review" if any(b.decision == "uncertain" for b in fused) else "auto_accepted"
    fused.sort(key=lambda b: -b.conf)
    return ConsensusResult(boxes=fused, uncertainty=float(min(uncertainty, 1.0)), status=status)


def _resolve_class_conflicts(boxes: list[FusedBox]) -> None:
    """Same region claimed by two classes: suppress the weak one, or flag both."""
    live = [b for b in boxes if b.decision != "reject"]
    if len(live) < 2:
        return
    arr = np.array([[b.x1, b.y1, b.x2, b.y2] for b in live])
    ious = iou_matrix(arr, arr)
    for i in range(len(live)):
        for j in range(i + 1, len(live)):
            a, b = live[i], live[j]
            if a.cls == b.cls or ious[i, j] < CONFLICT_IOU:
                continue
            if a.decision == "reject" or b.decision == "reject":
                continue
            hi, lo = (a, b) if a.conf >= b.conf else (b, a)
            if hi.conf >= CONFLICT_DOMINANCE * lo.conf:
                lo.decision, lo.reason = "reject", "suppressed by stronger class"
            else:
                for x in (hi, lo):
                    x.decision, x.reason = "uncertain", "class conflict"

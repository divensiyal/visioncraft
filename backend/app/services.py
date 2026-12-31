"""Glue between the database and the pure algorithms in ``core``."""

from __future__ import annotations

import hashlib
import json
import math
import zipfile
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from .core.consensus import ConsensusResult, fuse
from .core.metrics import evaluate, label_agreement, wilson_interval
from .core.trainer import DEFAULT_CONF
from .models import DEFAULT_PROJECT_SETTINGS, Annotation, Image, LabelClass, Project
from .storage import get_storage

TRAINABLE = ("auto_accepted", "reviewed")

# Thresholds used before December 2026. Accepting only above 0.55 kept most correct boxes
# out of training: open-vocabulary teachers are rarely that confident, even when right
# (docs/BENCHMARKS.md, section 3).
OLD_THRESHOLDS = {"accept_threshold": 0.55, "reject_threshold": 0.12}


def project_settings(project: Project) -> dict:
    return {**DEFAULT_PROJECT_SETTINGS, **(project.settings or {})}


# ---------------------------------------------------------------------------- votes
def class_payload(classes: list[LabelClass]) -> tuple[list[int], list[list[str]]]:
    ids = [c.id for c in classes]
    prompts = [list(c.prompts) or [c.name] for c in classes]
    return ids, prompts


def outdated(votes: dict, classes: list[LabelClass]) -> bool:
    """Would labelling this photo again help? Yes if the classes changed since, or if it was
    labelled before close-up voters existed."""
    specs = votes.get("voter_specs")
    return remap_votes(votes, classes)[1] or bool(specs and not any(v.get("closeup") for v in specs))


def attach_class_meta(votes: dict, classes: list[LabelClass]) -> dict:
    """Votes come back from a worker with class *indices*; pin them to class ids + prompts
    so later edits to the class list can be detected."""
    ids, prompts = class_payload(classes)
    votes = dict(votes)
    votes["class_ids"] = ids
    votes["class_prompts"] = {str(i): p for i, p in zip(ids, prompts, strict=True)}
    return votes


def remap_votes(votes: dict, classes: list[LabelClass]) -> tuple[dict, bool]:
    """Map stored votes onto the *current* class list.

    Returns (votes_in_current_indices, stale). A class is stale when it was added or its
    prompts changed after the image was labelled.
    """
    old_ids = votes.get("class_ids", [])
    old_prompts = votes.get("class_prompts", {})
    current = {c.id: i for i, c in enumerate(classes)}
    idx_map: dict[int, int] = {}
    for old_i, cid in enumerate(old_ids):
        if cid in current:
            cls = classes[current[cid]]
            if old_prompts.get(str(cid)) == (list(cls.prompts) or [cls.name]):
                idx_map[old_i] = current[cid]
    stale = len(idx_map) < len(classes)
    dets = [[d[0], idx_map[int(d[1])], *d[2:]] for d in votes.get("detections", []) if int(d[1]) in idx_map]
    vc = [[idx_map[c] for c in app if c in idx_map] for app in votes.get("voter_classes", [])]
    return {**votes, "detections": dets, "voter_classes": vc}, stale


def consensus_for(image: Image, classes: list[LabelClass], settings: dict) -> ConsensusResult | None:
    if not image.votes:
        return None
    votes, _ = remap_votes(image.votes, classes)
    return fuse(votes, len(classes), settings["accept_threshold"], settings["reject_threshold"])


def apply_consensus(db: Session, image: Image, classes: list[LabelClass], settings: dict) -> ConsensusResult | None:
    """Re-triage one image from its stored votes. Human-reviewed images are never touched."""
    if image.status in ("reviewed", "excluded"):
        return None
    r = consensus_for(image, classes, settings)
    if r is None:
        return None
    image.status = r.status
    image.uncertainty = r.uncertainty
    if r.status != "auto_accepted":
        image.audit = False  # the audit sample is drawn from auto-accepted images only
    db.query(Annotation).filter(Annotation.image_id == image.id).delete(synchronize_session=False)
    db.expire(image, ["annotations"])
    for b in r.accepted:
        db.add(
            Annotation(
                image_id=image.id,
                class_id=classes[b.cls].id,
                x1=b.x1,
                y1=b.y1,
                x2=b.x2,
                y2=b.y2,
                origin="auto",
                confidence=b.conf,
            )
        )
    return r


def retriage_project(db: Session, project: Project) -> dict:
    settings = project_settings(project)
    classes = list(project.classes)
    n = 0
    for img in db.scalars(select(Image).where(Image.project_id == project.id, Image.votes.is_not(None))):
        if apply_consensus(db, img, classes, settings):
            n += 1
    db.flush()
    refresh_audit_sample(db, project)
    db.commit()
    return {"retriaged": n}


def upgrade_old_thresholds(db: Session) -> int:
    """Move projects that still have the old default thresholds to the current ones.

    Runs at startup. The raw votes are stored, so nothing has to be labelled again, and
    images a person checked are never touched.
    """
    n = 0
    for p in list(db.scalars(select(Project))):
        cur = p.settings or {}
        if all(cur.get(k) == v for k, v in OLD_THRESHOLDS.items()):
            p.settings = {**cur, **{k: DEFAULT_PROJECT_SETTINGS[k] for k in OLD_THRESHOLDS}}
            db.commit()
            retriage_project(db, p)
            n += 1
    return n


MIN_AUDIT = 10


def refresh_audit_sample(db: Session, project: Project) -> int:
    """Pick the random spot-check sample among auto-accepted images.

    Deterministic (hash-ranked) so it is stable across re-runs, and with a floor of
    ``MIN_AUDIT`` images so small projects still get a usable quality estimate.
    Audits already reviewed count towards the target.
    """
    rate = project_settings(project)["audit_rate"]
    auto = list(db.scalars(select(Image).where(Image.project_id == project.id, Image.status == "auto_accepted")))
    done = (
        db.scalar(
            select(func.count()).where(
                Image.project_id == project.id, Image.status == "reviewed", Image.audit.is_(True)
            )
        )
        or 0
    )
    pool = len(auto) + done
    target = 0 if rate <= 0 else min(pool, max(math.ceil(rate * pool), MIN_AUDIT))
    need = max(target - done, 0)
    for i, img in enumerate(sorted(auto, key=lambda im: _h(im.id))):
        img.audit = i < need
    return need


def preview_thresholds(db: Session, project: Project, accept: float, reject: float) -> dict:
    """What would happen at these thresholds? (no writes) - powers the live slider."""
    classes = list(project.classes)
    settings = {**project_settings(project), "accept_threshold": accept, "reject_threshold": reject}
    auto = review = boxes = 0
    for img in db.scalars(
        select(Image).where(
            Image.project_id == project.id, Image.votes.is_not(None), Image.status.not_in(("reviewed", "excluded"))
        )
    ):
        r = consensus_for(img, classes, settings)
        if r is None:
            continue
        boxes += len(r.accepted)
        if r.status == "auto_accepted":
            auto += 1
        else:
            review += 1
    return {"auto_accepted": auto, "needs_review": review, "accepted_boxes": boxes}


# ---------------------------------------------------------------------------- stats
def has_box():
    """SQL condition: the image has at least one box."""
    return select(Annotation.id).where(Annotation.image_id == Image.id).correlate(Image).exists()


def nothing_found():
    """SQL condition: labelled automatically, and no box came out of it. Often the object is
    there and was missed, so these are worth a look."""
    return and_(Image.status == "auto_accepted", ~has_box())


def _usable_for_training(project: Project):
    """SQL condition: images training can learn from right now.

    An image that still waits for review counts when it has at least one sure box. Its
    doubtful regions are blanked out in the dataset (see ``build_dataset``).
    """
    return and_(
        Image.project_id == project.id,
        or_(Image.status.in_(TRAINABLE), and_(Image.status == "needs_review", has_box())),
    )


def project_stats(db: Session, project: Project) -> dict:
    rows = db.execute(
        select(Image.status, func.count()).where(Image.project_id == project.id).group_by(Image.status)
    ).all()
    by_status = {s: n for s, n in rows}
    total = sum(by_status.values())
    audit_pending = db.scalar(
        select(func.count()).where(
            Image.project_id == project.id, Image.audit.is_(True), Image.status == "auto_accepted"
        )
    )
    classes = list(project.classes)
    stale = 0
    if classes:
        for (votes,) in db.execute(
            select(Image.votes).where(
                Image.project_id == project.id, Image.votes.is_not(None), Image.status != "reviewed"
            )
        ):
            if outdated(votes, classes):
                stale += 1
    usable = _usable_for_training(project)
    n_boxes = db.scalar(select(func.count(Annotation.id)).join(Image, Image.id == Annotation.image_id).where(usable))

    def count(*where) -> int:
        return db.scalar(select(func.count(Image.id)).where(*where)) or 0

    with_boxes = count(usable, has_box())
    empty_checked = count(usable, ~has_box(), Image.status == "reviewed")
    empty = count(Image.project_id == project.id, nothing_found())
    return {
        "total": total,
        "by_status": {k: by_status.get(k, 0) for k in ("new", "needs_review", "auto_accepted", "reviewed", "excluded")},
        "audit_pending": audit_pending or 0,
        "stale": stale,
        "trainable_images": with_boxes + empty_checked + min(empty, empty_room(with_boxes, empty_checked)),
        "nothing_found": empty,
        "trainable_boxes": n_boxes or 0,
        "gold": db.scalar(select(func.count()).where(Image.project_id == project.id, Image.split == "gold")) or 0,
    }


def review_queue(db: Session, project: Project, limit: int = 50) -> list[Image]:
    """Most uncertain first, then random spot-check (audit) images."""
    q1 = list(
        db.scalars(
            select(Image)
            .where(Image.project_id == project.id, Image.status == "needs_review")
            .order_by(Image.uncertainty.desc(), Image.created_at)
            .limit(limit)
        )
    )
    if len(q1) >= limit:
        return q1
    q2 = db.scalars(
        select(Image)
        .where(Image.project_id == project.id, Image.status == "auto_accepted", Image.audit.is_(True))
        .order_by(Image.created_at)
        .limit(limit - len(q1))
    )
    return q1 + list(q2)


# ---------------------------------------------------------------------------- quality
def _boxes_of(anns: list[Annotation], class_index: dict[int, int]) -> list[tuple]:
    return [(class_index[a.class_id], a.x1, a.y1, a.x2, a.y2) for a in anns if a.class_id in class_index]


def quality_report(db: Session, project: Project) -> dict:
    """How trustworthy are the auto-labels? Measured on images a human has reviewed."""
    classes = list(project.classes)
    settings = project_settings(project)
    cidx = {c.id: i for i, c in enumerate(classes)}
    reviewed = list(
        db.scalars(
            select(Image).where(Image.project_id == project.id, Image.status == "reviewed", Image.votes.is_not(None))
        )
    )
    proposed_all, final_all, proposed_audit, final_audit = [], [], [], []
    for img in reviewed:
        votes, stale = remap_votes(img.votes, classes)
        if stale:
            continue
        r = fuse(votes, len(classes), settings["accept_threshold"], settings["reject_threshold"])
        suggested = [(b.cls, b.x1, b.y1, b.x2, b.y2) for b in r.boxes if b.decision != "reject"]
        accepted = [(b.cls, b.x1, b.y1, b.x2, b.y2) for b in r.accepted]
        fin = _boxes_of(img.annotations, cidx)
        proposed_all.append(suggested)
        final_all.append(fin)
        if img.audit:
            proposed_audit.append(accepted)
            final_audit.append(fin)

    out: dict = {"reviewed_images": len(final_all)}
    if final_all:
        # How useful were the suggestions (accepted + uncertain) shown to reviewers?
        out["reviewed"] = label_agreement(proposed_all, final_all)
    if final_audit:
        # Random spot-checks of auto-accepted images: an unbiased estimate of how
        # accurate the labels that skipped review are.
        a = label_agreement(proposed_audit, final_audit)
        lo, hi = wilson_interval(a["kept"], a["kept"] + a["removed_or_moved"])
        a["precision_ci95"] = [lo, hi]
        lo_r, hi_r = wilson_interval(a["kept"], a["kept"] + a["added"])
        a["recall_ci95"] = [lo_r, hi_r]
        out["audit"] = a
    return out


# ---------------------------------------------------------------------------- dataset
def _h(s: str) -> float:
    return int(hashlib.sha1(s.encode()).hexdigest()[:8], 16) / 2**32


def assign_gold(db: Session, project: Project, rate: float = 0.3, min_gold: int = 5) -> dict:
    """Hold out human-reviewed images as an untouched test set.

    Randomly-sampled *audit* images are preferred: images from the review queue were
    selected *because* the teacher struggled there, so a gold set made only of them
    would make the teacher look worse than it is (selection bias).
    """
    reviewed = list(db.scalars(select(Image).where(Image.project_id == project.id, Image.status == "reviewed")))
    gold = [i for i in reviewed if i.split == "gold"]
    target = max(min_gold, round(rate * len(reviewed))) if len(reviewed) >= 2 * min_gold else len(reviewed) // 2
    pool = sorted([i for i in reviewed if i.split is None], key=lambda i: (not i.audit, _h(i.id)))
    for img in pool:
        if len(gold) >= target:
            break
        img.split = "gold"
        gold.append(img)
    db.commit()
    return {
        "gold": len(gold),
        "gold_from_audit": sum(1 for i in gold if i.audit),
        "gold_from_queue": sum(1 for i in gold if not i.audit),
    }


# Share of training images allowed to be empty ("background"). Ultralytics suggests
# 0-10%; a little more helps against false alarms without drowning the real objects.
MAX_BACKGROUND_SHARE = 0.15


def empty_room(with_boxes: int, empty_checked: int) -> int:
    """How many unchecked photos without a box training may use."""
    return max(0, math.ceil(MAX_BACKGROUND_SHARE * with_boxes) - empty_checked)


def build_dataset(db: Session, project: Project, out_dir: Path, val_rate: float = 0.15) -> dict:
    """Write a YOLO-format dataset (gold images excluded) and return a summary."""
    storage = get_storage()
    classes = list(project.classes)
    settings = project_settings(project)
    cidx = {c.id: i for i, c in enumerate(classes)}
    candidates = list(
        db.scalars(
            select(Image).where(_usable_for_training(project), (Image.split.is_(None)) | (Image.split != "gold"))
        )
    )
    if not candidates:
        raise ValueError("No trainable images yet - run auto-labeling first.")

    # Images with no boxes. A person confirming "nothing here" is a real background
    # example, so those are always kept. An *unchecked* empty image often just means the
    # teacher missed the object (small, far away, unusual angle); hundreds of those would
    # teach the student that the object is background. Only a small share of them is used.
    def has_boxes(i: Image) -> bool:
        return any(a.class_id in cidx for a in i.annotations)

    pos = [i for i in candidates if has_boxes(i)]
    empty_checked = [i for i in candidates if not has_boxes(i) and i.status == "reviewed"]
    empty_unchecked = sorted(
        [i for i in candidates if not has_boxes(i) and i.status == "auto_accepted"], key=lambda i: _h(i.id)
    )
    empty_kept = empty_unchecked[: empty_room(len(pos), len(empty_checked))]
    empty_left_out = len(empty_unchecked) - len(empty_kept)
    if not pos:
        raise ValueError(
            "None of the labelled images contain a box, so there is nothing to learn from. "
            "Open Review and draw boxes on a few images, or check that the class names describe what is in your photos."
        )
    imgs = pos + empty_checked + empty_kept

    # Stratify: validation gets its share of images *with* objects, not just empties.
    pos = sorted(pos, key=lambda i: _h(i.id))
    neg = sorted(empty_checked + empty_kept, key=lambda i: _h(i.id))
    n_vp = max(1, round(val_rate * len(pos))) if len(pos) > 1 else 0
    n_vn = round(val_rate * len(neg))
    val = pos[:n_vp] + neg[:n_vn]
    train = pos[n_vp:] + neg[n_vn:]
    if not val:  # tiny datasets: validate on the training image rather than fail
        val = imgs[:1]
    splits = {"val": val, "train": train or imgs[:1]}
    n_boxes = n_blanked = 0
    sides = []  # how big each object is, in pixels, once its photo is scaled to 640 px
    for split, items in splits.items():
        (out_dir / "images" / split).mkdir(parents=True, exist_ok=True)
        (out_dir / "labels" / split).mkdir(parents=True, exist_ok=True)
        for img in items:
            ext = Path(img.storage_key).suffix or ".jpg"
            dest = out_dir / "images" / split / f"{img.id}{ext}"
            storage.download_to(img.storage_key, dest)
            if img.status == "needs_review":
                doubtful = consensus_for(img, classes, settings)
                n_blanked += blank_regions(dest, doubtful.uncertain if doubtful else [], img.annotations)
            lines = []
            for a in img.annotations:
                if a.class_id not in cidx:
                    continue
                cx, cy = (a.x1 + a.x2) / 2, (a.y1 + a.y2) / 2
                w, h = a.x2 - a.x1, a.y2 - a.y1
                if w <= 0 or h <= 0:
                    continue
                sides.append(640 / max(img.width, img.height) * math.sqrt(w * img.width * h * img.height))
                lines.append(f"{cidx[a.class_id]} {cx:.6f} {cy:.6f} {w:.6f} {h:.6f}")
                n_boxes += 1
            (out_dir / "labels" / split / f"{img.id}.txt").write_text("\n".join(lines))
    names = [c.name for c in classes]
    yaml = f"path: {out_dir.resolve()}\ntrain: images/train\nval: images/val\nnames:\n" + "".join(
        f"  {i}: {json.dumps(n)}\n" for i, n in enumerate(names)
    )
    (out_dir / "data.yaml").write_text(yaml)
    return {
        "train_images": len(splits["train"]),
        "val_images": len(splits["val"]),
        "boxes": n_boxes,
        "names": names,
        "human_images": sum(1 for i in imgs if i.status == "reviewed"),
        "auto_images": sum(1 for i in imgs if i.status == "auto_accepted"),
        "partly_checked_images": sum(1 for i in imgs if i.status == "needs_review"),
        "doubtful_regions_blanked": n_blanked,
        "suggested_imgsz": suggest_imgsz(sides),
        "background_images": len(empty_checked) + len(empty_kept),
        "empty_left_out": empty_left_out,
    }


SMALL_OBJECT = 24  # px at 640: about three cells of the finest grid YOLO looks at


def suggest_imgsz(sides: list[float]) -> int:
    """960 when a good share of the objects would be tiny at 640, otherwise 640 (faster)."""
    small = sum(1 for s in sides if s < SMALL_OBJECT)
    return 960 if sides and small / len(sides) >= 0.25 else 640


BLANK = 114  # the grey YOLO pads images with, so the model already reads it as "no information"


def blank_regions(path: Path, doubtful: list, keep: list) -> int:
    """Grey out ``doubtful`` boxes in an image file, leaving the ``keep`` boxes untouched.

    A doubtful box is neither a positive nor a negative example: labelling it could teach a
    mistake, and leaving it unlabelled would teach the model that a real object is
    background. Hiding those pixels lets the rest of the image be used without either.
    """
    if not doubtful:
        return 0
    import numpy as np
    from PIL import Image as PILImage

    with PILImage.open(path) as im:
        px = np.array(im.convert("RGB"))
    h, w = px.shape[:2]

    def region(b) -> tuple[slice, slice]:
        return (
            slice(max(0, math.floor(b.y1 * h)), min(h, math.ceil(b.y2 * h))),
            slice(max(0, math.floor(b.x1 * w)), min(w, math.ceil(b.x2 * w))),
        )

    original = px.copy()
    for b in doubtful:
        px[region(b)] = BLANK
    for b in keep:
        px[region(b)] = original[region(b)]
    PILImage.fromarray(px).save(path, quality=92)
    return len(doubtful)


def zip_dir(src: Path, dest: Path) -> Path:
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(src.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(src))
    return dest


# ---------------------------------------------------------------------------- report
def distillation_report(
    db: Session, project: Project, onnx_path: Path, imgsz: int, model_key: str, train_info: dict
) -> dict:
    """Compare single-pass teacher, consensus teacher and distilled student on the gold set."""
    from .core import inference

    classes = list(project.classes)
    settings = project_settings(project)
    cidx = {c.id: i for i, c in enumerate(classes)}
    gold = list(db.scalars(select(Image).where(Image.project_id == project.id, Image.split == "gold")))
    sess = inference.get_session(model_key, onnx_path)
    onnx_mb = onnx_path.stat().st_size / 1e6

    report: dict = {
        "generated_at": datetime.now(UTC).isoformat(),
        "gold_images": len(gold),
        "train": train_info,
        "student": {"onnx_mb": round(onnx_mb, 2)},
    }

    gts, p_student, p_consensus, p_single = [], [], [], []
    student_ms, teacher_total_ms, teacher_pass_ms, n_passes = [], [], [], None
    for img in gold:
        gts.append(_boxes_of(img.annotations, cidx))
        # student
        rgb = load_image_rgb(img.storage_key)
        dets, ms = inference.predict(sess, rgb, imgsz, conf=0.001)
        student_ms.append(ms)
        p_student.append([(d["cls"], *d["box"], d["score"]) for d in dets])
        # teachers (from stored votes - no need to re-run them)
        if img.votes:
            votes, stale = remap_votes(img.votes, classes)
            r = fuse(votes, len(classes), settings["accept_threshold"], settings["reject_threshold"])
            p_consensus.append([(b.cls, b.x1, b.y1, b.x2, b.y2, b.conf) for b in r.boxes])
            p_single.append([(int(d[1]), *d[2:6], d[6]) for d in votes["detections"] if int(d[0]) == 0])
            lat = img.votes.get("latency_ms", {})
            if lat:
                teacher_total_ms.append(lat.get("total", 0))
                teacher_pass_ms.append(lat.get("per_pass", 0))
            n_passes = len(votes.get("voters", []))
        else:
            p_consensus.append([])
            p_single.append([])

    if student_ms:
        # warm latency: drop the first (session warm-up) measurement when we can
        warm = student_ms[1:] or student_ms
        report["student"]["latency_ms_cpu"] = round(sum(warm) / len(warm), 1)
    if teacher_pass_ms:
        report["teacher"] = {
            "passes": n_passes,
            "latency_ms_per_pass": round(sum(teacher_pass_ms) / len(teacher_pass_ms), 1),
            "latency_ms_total": round(sum(teacher_total_ms) / len(teacher_total_ms), 1),
            "device": train_info.get("teacher_device"),
        }
    if gold:
        n = len(classes)
        report["gold"] = {
            "student": _slim(evaluate(p_student, gts, n, conf_threshold=DEFAULT_CONF)),
            "teacher_consensus": _slim(evaluate(p_consensus, gts, n)),
            "teacher_single_pass": _slim(evaluate(p_single, gts, n)),
        }
    return report


def _slim(m: dict) -> dict:
    return {k: (round(v, 4) if isinstance(v, float) else v) for k, v in m.items() if k != "per_class"} | {
        "per_class": {
            str(k): {kk: round(vv, 4) if isinstance(vv, float) else vv for kk, vv in v.items()}
            for k, v in m["per_class"].items()
        }
    }


def load_image_rgb(key: str):
    """Load a stored image as an RGB uint8 numpy array."""
    import io

    import numpy as np
    from PIL import Image as PILImage

    storage = get_storage()
    if hasattr(storage, "local_path"):
        with PILImage.open(storage.local_path(key)) as im:
            return np.asarray(im.convert("RGB"))
    with PILImage.open(io.BytesIO(storage.get_bytes(key))) as im:
        return np.asarray(im.convert("RGB"))

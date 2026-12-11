"""Background jobs (auto-labeling and training).

Jobs are persisted in the database so the UI can poll them and so a restart marks
interrupted jobs as failed instead of leaving them "running" forever. A single
worker thread executes ML jobs in order: on a laptop/CPU box running two models at
once would only make both slower. (With VC_WORKER=modal the thread just
orchestrates; the heavy lifting fans out to GPUs.)
"""

from __future__ import annotations

import logging
import shutil
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import select

from .config import get_settings
from .core.trainer import EPOCH_PRESETS
from .db import session_scope
from .models import Image, Job, Project, TrainedModel
from .services import (
    apply_consensus,
    assign_gold,
    attach_class_meta,
    build_dataset,
    class_payload,
    distillation_report,
    project_settings,
    refresh_audit_sample,
    remap_votes,
)
from .storage import get_storage
from .workers.base import LabelTask, TrainTask, get_worker

log = logging.getLogger("visioncraft.jobs")
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="vc-job")
_cancel: set[str] = set()
_lock = threading.Lock()


def _now():
    return datetime.now(UTC)


def submit(job_id: str) -> None:
    _executor.submit(_run, job_id)


def request_cancel(job_id: str) -> None:
    with _lock:
        _cancel.add(job_id)


class Cancelled(Exception):
    pass


class _Progress:
    """Throttled progress writer (at most ~2 DB writes per second)."""

    def __init__(self, job_id: str):
        self.job_id = job_id
        self._last = 0.0

    def __call__(self, frac: float, msg: str, force: bool = False):
        with _lock:
            if self.job_id in _cancel:
                raise Cancelled()
        now = time.monotonic()
        if not force and now - self._last < 0.5 and frac < 1.0:
            return
        self._last = now
        with session_scope() as db:
            job = db.get(Job, self.job_id)
            if job:
                job.progress = max(0.0, min(1.0, frac))
                job.message = msg


def _run(job_id: str) -> None:
    with session_scope() as db:
        job = db.get(Job, job_id)
        if job is None:
            return
        job.status, job.started_at = "running", _now()
        kind = job.kind
    try:
        result = {"label": _run_label, "train": _run_train}[kind](job_id)
        with session_scope() as db:
            job = db.get(Job, job_id)
            job.status, job.progress, job.result = "succeeded", 1.0, result
            job.finished_at = _now()
            job.message = "done"
    except Cancelled:
        with session_scope() as db:
            job = db.get(Job, job_id)
            job.status, job.finished_at, job.message = "cancelled", _now(), "cancelled by user"
    except Exception as e:  # noqa: BLE001
        log.exception("job %s failed", job_id)
        with session_scope() as db:
            job = db.get(Job, job_id)
            job.status, job.finished_at = "failed", _now()
            job.error = f"{type(e).__name__}: {e}"
            job.message = "failed"
            job.result = {"traceback": traceback.format_exc()[-4000:]}
    finally:
        with _lock:
            _cancel.discard(job_id)


# ------------------------------------------------------------------------------ label
def _run_label(job_id: str) -> dict:
    progress = _Progress(job_id)
    with session_scope() as db:
        job = db.get(Job, job_id)
        project = db.get(Project, job.project_id)
        scope = job.params.get("scope", "new")
        preset = job.params.get("preset") or project_settings(project)["preset"]
        classes = list(project.classes)
        if not classes:
            raise ValueError("Add at least one class to detect before auto-labeling.")
        _, prompts = class_payload(classes)
        q = select(Image).where(Image.project_id == project.id, Image.status != "excluded")
        images = list(db.scalars(q.order_by(Image.created_at)))
        if scope == "new":
            images = [i for i in images if i.votes is None]
        elif scope == "stale":
            images = [i for i in images if i.votes is None or remap_votes(i.votes, classes)[1]]
        # never relabel human-reviewed images
        images = [i for i in images if i.status != "reviewed"]
        items = [(i.id, i.storage_key) for i in images]
        project_id = project.id

    if not items:
        return {"labelled": 0, "message": "nothing to label"}

    counts = {"auto_accepted": 0, "needs_review": 0}

    def on_votes(image_id: str, votes: dict):
        with session_scope() as db:
            project = db.get(Project, project_id)
            classes = list(project.classes)
            img = db.get(Image, image_id)
            if img is None:
                return
            img.votes = attach_class_meta(votes, classes)
            img.teacher_latency_ms = votes.get("latency_ms", {}).get("total")
            r = apply_consensus(db, img, classes, project_settings(project))
            if r is not None:
                counts[r.status] = counts.get(r.status, 0) + 1

    t0 = time.time()
    meta = get_worker().label(LabelTask(items, prompts, preset, job_id), on_votes, progress)
    elapsed = time.time() - t0
    with session_scope() as db:
        audits = refresh_audit_sample(db, db.get(Project, project_id))
    return {
        "labelled": len(items),
        "preset": preset,
        "seconds": round(elapsed, 1),
        "seconds_per_image": round(elapsed / len(items), 3),
        **counts,
        "audit_sample": audits,
        **meta,
    }


# ------------------------------------------------------------------------------ train
def _run_train(job_id: str) -> dict:
    s = get_settings()
    storage = get_storage()
    progress = _Progress(job_id)
    work = Path(tempfile.mkdtemp(prefix=f"vc-train-{job_id}-"))
    try:
        with session_scope() as db:
            job = db.get(Job, job_id)
            project = db.get(Project, job.project_id)
            params = job.params
            gold = assign_gold(db, project)
            ds = build_dataset(db, project, work / "dataset")
            project_id = project.id
            label_device = None
            last_label = db.scalars(
                select(Job)
                .where(Job.project_id == project.id, Job.kind == "label", Job.status == "succeeded")
                .order_by(Job.created_at.desc())
            ).first()
            if last_label and last_label.result:
                label_device = last_label.result.get("device")

        epochs = int(params.get("epochs") or EPOCH_PRESETS.get(params.get("budget", "standard"), 60))
        imgsz = int(params.get("imgsz") or 640)
        base = params.get("base") or s.student_base
        progress(0.03, f"dataset ready: {ds['train_images']} train / {ds['val_images']} val images", force=True)

        result = get_worker().train(TrainTask(work / "dataset", work / "out", base, epochs, imgsz, job_id), progress)

        progress(0.95, "evaluating on gold set", force=True)
        with session_scope() as db:
            project = db.get(Project, project_id)
            model = TrainedModel(
                project_id=project_id,
                job_id=job_id,
                name=params.get("name") or f"{base.replace('.pt', '')} v{len(project.trained_models) + 1}",
                base=base,
                imgsz=imgsz,
                class_names=ds["names"],
                onnx_key="",
                pt_key="",
            )
            db.add(model)
            db.flush()
            prefix = f"projects/{project_id}/models/{model.id}"
            model.onnx_key, model.pt_key = f"{prefix}/model.onnx", f"{prefix}/model.pt"
            storage.put_file(model.onnx_key, Path(result["onnx"]))
            storage.put_file(model.pt_key, Path(result["pt"]))
            model.onnx_bytes = Path(result["onnx"]).stat().st_size
            train_info = {
                "dataset": ds,
                "gold": gold,
                "epochs": epochs,
                "imgsz": imgsz,
                "seconds": result.get("train_seconds"),
                "device": result.get("device"),
                "val_vs_teacher_labels": result.get("val"),
                "teacher_device": label_device,
            }
            model.report = distillation_report(db, project, Path(result["onnx"]), imgsz, model.id, train_info)
            model_id = model.id
        return {"model_id": model_id, "epochs": epochs, "train_seconds": result.get("train_seconds")}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def recover_interrupted() -> None:
    """Called at startup: anything left running died with the previous process."""
    with session_scope() as db:
        for job in db.scalars(select(Job).where(Job.status.in_(("queued", "running")))):
            job.status, job.message, job.finished_at = "failed", "interrupted by server restart", _now()
            job.error = "Server restarted while the job was running. Start it again."

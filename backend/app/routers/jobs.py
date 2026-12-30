from __future__ import annotations

import io
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import jobs
from ..core.teachers import PRESETS
from ..core.trainer import DEFAULT_CONF, EPOCH_PRESETS
from ..db import get_db
from ..deps import get_model, get_project, workspace
from ..models import Job, Project, TrainedModel
from ..services import build_dataset, zip_dir
from ..storage import get_storage, safe_delete_prefix
from .images import serve_blob

router = APIRouter(prefix="/api", tags=["jobs"])


def job_out(j: Job) -> dict:
    return {
        "id": j.id,
        "project_id": j.project_id,
        "kind": j.kind,
        "status": j.status,
        "progress": round(j.progress or 0.0, 4),
        "message": j.message,
        "params": j.params,
        "result": {k: v for k, v in (j.result or {}).items() if k != "traceback"} if j.result else None,
        "error": j.error,
        "created_at": j.created_at.isoformat(),
        "started_at": j.started_at.isoformat() if j.started_at else None,
        "finished_at": j.finished_at.isoformat() if j.finished_at else None,
    }


def _active(db: Session, project_id: str) -> Job | None:
    return db.scalars(select(Job).where(Job.project_id == project_id, Job.status.in_(("queued", "running")))).first()


def _start(db: Session, p: Project, kind: str, params: dict) -> dict:
    if _active(db, p.id):
        raise HTTPException(409, "another job is already running for this project")
    job = Job(project_id=p.id, kind=kind, params=params)
    db.add(job)
    db.commit()
    jobs.submit(job.id)
    return job_out(job)


class LabelIn(BaseModel):
    scope: str = Field("new", pattern="^(new|stale|all)$")
    preset: str | None = None


@router.post("/projects/{project_id}/label", status_code=202)
def start_label(body: LabelIn, p: Project = Depends(get_project), db: Session = Depends(get_db)):
    if body.preset and body.preset not in PRESETS:
        raise HTTPException(400, "unknown preset")
    if not p.classes:
        raise HTTPException(400, "add at least one class first")
    return _start(db, p, "label", body.model_dump())


class TrainIn(BaseModel):
    budget: str = Field("standard", pattern="^(quick|standard|max)$")
    imgsz: int = Field(0, ge=0, le=1280)  # 0 = choose from the size of the boxes
    base: str = Field("yolo26n.pt", pattern=r"^yolo26[nsm]\.pt$")
    name: str | None = None


@router.post("/projects/{project_id}/train", status_code=202)
def start_train(body: TrainIn, p: Project = Depends(get_project), db: Session = Depends(get_db)):
    if 0 < body.imgsz < 320:
        raise HTTPException(422, "imgsz must be at least 320, or 0 to choose automatically")
    params = body.model_dump() | {"epochs": EPOCH_PRESETS[body.budget]}
    return _start(db, p, "train", params)


@router.get("/projects/{project_id}/jobs")
def list_jobs(p: Project = Depends(get_project), db: Session = Depends(get_db), limit: int = 20):
    rows = db.scalars(select(Job).where(Job.project_id == p.id).order_by(Job.created_at.desc()).limit(limit))
    return [job_out(j) for j in rows]


@router.get("/jobs/{job_id}")
def get_job(job_id: str, db: Session = Depends(get_db), ws: str = Depends(workspace)):
    j = db.get(Job, job_id)
    if j is None or j.project.workspace != ws:
        raise HTTPException(404, "job not found")
    return job_out(j)


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: str, db: Session = Depends(get_db), ws: str = Depends(workspace)):
    j = db.get(Job, job_id)
    if j is None or j.project.workspace != ws:
        raise HTTPException(404, "job not found")
    if j.status in ("queued", "running"):
        jobs.request_cancel(j.id)
    return job_out(j)


# ------------------------------------------------------------------------------ export
@router.get("/projects/{project_id}/export/yolo")
def export_yolo(background: BackgroundTasks, p: Project = Depends(get_project), db: Session = Depends(get_db)):
    """Download the verified dataset in YOLO format (gold images excluded)."""
    tmp = Path(tempfile.mkdtemp(prefix="vc-export-"))
    try:
        build_dataset(db, p, tmp / "dataset")
    except ValueError as e:
        shutil.rmtree(tmp, ignore_errors=True)
        raise HTTPException(400, str(e)) from e
    z = zip_dir(tmp / "dataset", tmp / "dataset.zip")
    background.add_task(shutil.rmtree, tmp, True)
    safe = "".join(ch if ch.isalnum() else "-" for ch in p.name).strip("-") or "dataset"
    return FileResponse(z, media_type="application/zip", filename=f"{safe}-yolo.zip")


# ------------------------------------------------------------------------------ models
def model_out(m: TrainedModel) -> dict:
    return {
        "id": m.id,
        "project_id": m.project_id,
        "name": m.name,
        "base": m.base,
        "imgsz": m.imgsz,
        "class_names": m.class_names,
        "report": m.report,
        "onnx_bytes": m.onnx_bytes,
        "onnx_url": f"/api/files/models/{m.id}/model.onnx",
        "pt_url": f"/api/files/models/{m.id}/model.pt",
        "created_at": m.created_at.isoformat(),
    }


@router.get("/projects/{project_id}/models")
def list_models(p: Project = Depends(get_project), db: Session = Depends(get_db)):
    rows = db.scalars(
        select(TrainedModel).where(TrainedModel.project_id == p.id).order_by(TrainedModel.created_at.desc())
    )
    return [model_out(m) for m in rows]


@router.get("/models/{model_id}")
def get_model_info(m: TrainedModel = Depends(get_model)):
    return model_out(m)


@router.delete("/models/{model_id}", status_code=204, response_class=Response)
def delete_model(background: BackgroundTasks, m: TrainedModel = Depends(get_model), db: Session = Depends(get_db)):
    prefix = f"projects/{m.project_id}/models/{m.id}"
    db.delete(m)
    db.commit()
    background.add_task(safe_delete_prefix, prefix)


@router.get("/files/models/{model_id}/{fname}", include_in_schema=False)
def model_file(model_id: str, fname: str, db: Session = Depends(get_db)):
    m = db.get(TrainedModel, model_id)
    if m is None or fname not in ("model.onnx", "model.pt"):
        raise HTTPException(404)
    key = m.onnx_key if fname == "model.onnx" else m.pt_key
    return serve_blob(
        key, "application/octet-stream", filename=f"visioncraft-{m.id}.{fname.split('.')[-1]}", proxy=True
    )


@router.post("/models/{model_id}/predict")
async def predict(
    model_id: str, file: UploadFile = File(...), conf: float | None = None, db: Session = Depends(get_db)
):
    """Public inference endpoint for a trained model (send an image, get boxes)."""
    import numpy as np
    from PIL import Image as PILImage
    from PIL import ImageOps

    from ..core import inference

    m = db.get(TrainedModel, model_id)
    if m is None:
        raise HTTPException(404, "model not found")
    storage = get_storage()
    if hasattr(storage, "local_path"):
        onnx_path = storage.local_path(m.onnx_key)
    else:
        onnx_path = Path(tempfile.gettempdir()) / "vc-models" / f"{m.id}.onnx"
        if not onnx_path.exists():
            storage.download_to(m.onnx_key, onnx_path)
    data = await file.read()
    try:
        with PILImage.open(io.BytesIO(data)) as im:
            rgb = np.asarray(ImageOps.exif_transpose(im).convert("RGB"))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, "could not read image") from e
    sess = inference.get_session(m.id, onnx_path)
    if conf is None:  # the cut-off that suits this model best
        conf = ((m.report or {}).get("student") or {}).get("conf", DEFAULT_CONF)
    dets, ms = inference.predict(sess, rgb, m.imgsz, conf=conf)
    h, w = rgb.shape[:2]
    return {
        "model_id": m.id,
        "latency_ms": round(ms, 1),
        "width": w,
        "height": h,
        "detections": [
            {
                "class": m.class_names[d["cls"]] if d["cls"] < len(m.class_names) else str(d["cls"]),
                "class_index": d["cls"],
                "score": round(d["score"], 4),
                "box": d["box"],
                "box_px": [
                    round(d["box"][0] * w),
                    round(d["box"][1] * h),
                    round(d["box"][2] * w),
                    round(d["box"][3] * h),
                ],
            }
            for d in dets
        ],
    }

from __future__ import annotations

import hashlib
import io
from datetime import UTC, datetime

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, RedirectResponse, Response, StreamingResponse
from PIL import Image as PILImage
from PIL import ImageOps, UnidentifiedImageError
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..config import get_settings
from ..db import get_db
from ..deps import get_image, get_project
from ..models import Annotation, Image, Project
from ..services import consensus_for, project_settings, remap_votes, review_queue
from ..storage import get_storage, safe_delete_prefix

router = APIRouter(prefix="/api", tags=["images"])

MAX_SIDE = 2048
THUMB = 360


def _normalise(data: bytes) -> tuple[bytes, bytes, int, int]:
    """Apply EXIF rotation, convert to RGB, cap resolution, re-encode as JPEG.

    Doing this once at upload means the browser, the teachers and the student all see
    exactly the same pixels (phone photos otherwise come out sideways).
    """
    with PILImage.open(io.BytesIO(data)) as im:
        im = ImageOps.exif_transpose(im)
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA")
            bg = PILImage.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.split()[-1])
            im = bg
        else:
            im = im.convert("RGB")
        im.thumbnail((MAX_SIDE, MAX_SIDE), PILImage.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=92)
        thumb = im.copy()
        thumb.thumbnail((THUMB, THUMB), PILImage.LANCZOS)
        tbuf = io.BytesIO()
        thumb.save(tbuf, "JPEG", quality=80)
        return buf.getvalue(), tbuf.getvalue(), im.width, im.height


def image_out(img: Image) -> dict:
    d = {
        "id": img.id,
        "filename": img.filename,
        "width": img.width,
        "height": img.height,
        "status": img.status,
        "uncertainty": round(img.uncertainty or 0.0, 4),
        "audit": img.audit,
        "split": img.split,
        "labelled": img.votes is not None,
        "n_boxes": len(img.annotations),
        "url": f"/api/files/images/{img.id}",
        "thumb_url": f"/api/files/images/{img.id}?thumb=1",
        "created_at": img.created_at.isoformat(),
    }
    return d


@router.post("/projects/{project_id}/images", status_code=201)
async def upload_images(
    files: list[UploadFile] = File(...), p: Project = Depends(get_project), db: Session = Depends(get_db)
):
    s = get_settings()
    storage = get_storage()
    count = db.scalar(select(func.count()).where(Image.project_id == p.id)) or 0
    created, skipped = [], []
    for f in files:
        if count >= s.max_images_per_project:
            skipped.append({"filename": f.filename, "reason": "project image limit reached"})
            continue
        data = await f.read()
        if len(data) > s.max_upload_mb * 1024 * 1024:
            skipped.append({"filename": f.filename, "reason": f"larger than {s.max_upload_mb} MB"})
            continue
        sha = hashlib.sha256(data).hexdigest()
        if db.scalar(select(Image.id).where(Image.project_id == p.id, Image.sha256 == sha)):
            skipped.append({"filename": f.filename, "reason": "duplicate"})
            continue
        try:
            full, thumb, w, h = _normalise(data)
        except (UnidentifiedImageError, OSError):
            skipped.append({"filename": f.filename, "reason": "not an image"})
            continue
        img = Image(
            project_id=p.id,
            filename=(f.filename or "image")[:255],
            storage_key="",
            thumb_key="",
            width=w,
            height=h,
            sha256=sha,
        )
        db.add(img)
        db.flush()
        img.storage_key = f"projects/{p.id}/images/{img.id}.jpg"
        img.thumb_key = f"projects/{p.id}/thumbs/{img.id}.jpg"
        storage.put_bytes(img.storage_key, full, "image/jpeg")
        storage.put_bytes(img.thumb_key, thumb, "image/jpeg")
        created.append(img)
        count += 1
    db.commit()
    return {"created": [image_out(i) for i in created], "skipped": skipped}


@router.get("/projects/{project_id}/images")
def list_images(
    p: Project = Depends(get_project),
    db: Session = Depends(get_db),
    status: str | None = None,
    sort: str = Query("newest", pattern="^(newest|oldest|uncertainty)$"),
    offset: int = 0,
    limit: int = Query(60, le=500),
):
    q = select(Image).where(Image.project_id == p.id)
    if status:
        q = q.where(Image.status.in_(status.split(",")))
    total = db.scalar(select(func.count()).select_from(q.subquery()))
    order = {
        "newest": Image.created_at.desc(),
        "oldest": Image.created_at.asc(),
        "uncertainty": Image.uncertainty.desc(),
    }[sort]
    rows = db.scalars(q.order_by(order).offset(offset).limit(limit))
    return {"total": total, "items": [image_out(i) for i in rows]}


@router.get("/projects/{project_id}/review/queue")
def get_review_queue(p: Project = Depends(get_project), db: Session = Depends(get_db), limit: int = 50):
    return [image_out(i) for i in review_queue(db, p, limit)]


@router.get("/images/{image_id}")
def image_detail(img: Image = Depends(get_image)):
    """Everything the review editor needs: current boxes plus the teacher's proposals
    (accepted + uncertain, with the evidence behind each)."""
    project = img.project
    classes = list(project.classes)
    settings = project_settings(project)
    proposals, stale = [], False
    r = consensus_for(img, classes, settings)
    if r is not None:
        _, stale = remap_votes(img.votes, classes)
        proposals = [{**b.as_dict(), "class_id": classes[b.cls].id} for b in r.boxes if b.decision != "reject"]
    votes_summary = None
    if img.votes:
        votes_summary = {
            "voters": img.votes.get("voters", []),
            "latency_ms": img.votes.get("latency_ms"),
        }
    return {
        **image_out(img),
        "annotations": [
            {
                "id": a.id,
                "class_id": a.class_id,
                "x1": a.x1,
                "y1": a.y1,
                "x2": a.x2,
                "y2": a.y2,
                "origin": a.origin,
                "confidence": a.confidence,
            }
            for a in img.annotations
        ],
        "proposals": proposals,
        "stale": stale,
        "votes": votes_summary,
    }


class BoxIn(BaseModel):
    class_id: int
    x1: float = Field(ge=0, le=1)
    y1: float = Field(ge=0, le=1)
    x2: float = Field(ge=0, le=1)
    y2: float = Field(ge=0, le=1)


class ReviewIn(BaseModel):
    boxes: list[BoxIn] = Field(default_factory=list, max_length=500)


@router.put("/images/{image_id}/annotations")
def save_review(body: ReviewIn, img: Image = Depends(get_image), db: Session = Depends(get_db)):
    """Human verdict for an image: becomes ground truth and is never auto-overwritten."""
    valid = {c.id for c in img.project.classes}
    auto = {
        (a.class_id, round(a.x1, 4), round(a.y1, 4), round(a.x2, 4), round(a.y2, 4))
        for a in img.annotations
        if a.origin == "auto"
    }
    db.query(Annotation).filter(Annotation.image_id == img.id).delete(synchronize_session=False)
    db.expire(img, ["annotations"])
    for b in body.boxes:
        if b.class_id not in valid:
            raise HTTPException(400, f"unknown class id {b.class_id}")
        x1, x2 = sorted((b.x1, b.x2))
        y1, y2 = sorted((b.y1, b.y2))
        if x2 - x1 < 1e-4 or y2 - y1 < 1e-4:
            continue
        key = (b.class_id, round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4))
        db.add(
            Annotation(
                image_id=img.id,
                class_id=b.class_id,
                x1=x1,
                y1=y1,
                x2=x2,
                y2=y2,
                origin="auto" if key in auto else "human",
            )
        )
    img.status = "reviewed"
    img.reviewed_at = datetime.now(UTC)
    db.commit()
    db.refresh(img)
    return image_out(img)


class StatusIn(BaseModel):
    status: str = Field(pattern="^(excluded|restore)$")


@router.post("/images/{image_id}/status")
def set_status(body: StatusIn, img: Image = Depends(get_image), db: Session = Depends(get_db)):
    if body.status == "excluded":
        img.status = "excluded"
    else:
        img.status = "new"
        if img.votes:
            from ..services import apply_consensus

            apply_consensus(db, img, list(img.project.classes), project_settings(img.project))
    db.commit()
    return image_out(img)


@router.delete("/images/{image_id}", status_code=204)
def delete_image(background: BackgroundTasks, img: Image = Depends(get_image), db: Session = Depends(get_db)):
    keys = (img.storage_key, img.thumb_key)
    db.delete(img)
    db.commit()
    for k in keys:
        background.add_task(safe_delete_prefix, k)


# ---- file serving (capability URLs: ids are unguessable, no header required) ----------
def serve_blob(key: str, media_type: str, filename: str | None = None, proxy: bool = False):
    """Serve a stored file. In S3 mode, images redirect to a short-lived presigned URL
    (cheap for the API); ``proxy=True`` streams through the API instead, for files the
    browser fetches with ``fetch()`` (model weights), so no bucket CORS setup is needed."""
    storage = get_storage()
    if proxy and hasattr(storage, "iter_chunks"):
        disp = {"Content-Disposition": f'attachment; filename="{filename}"'} if filename else {}
        return StreamingResponse(storage.iter_chunks(key), media_type=media_type, headers=disp)
    url = storage.presigned_get(key, 3600)
    if url:
        return RedirectResponse(url, status_code=307)
    if hasattr(storage, "local_path"):
        path = storage.local_path(key)
        if not path.exists():
            raise HTTPException(404, "file missing")
        headers = {"Cache-Control": "private, max-age=86400"}
        return FileResponse(path, media_type=media_type, filename=filename, headers=headers)
    return Response(storage.get_bytes(key), media_type=media_type)


@router.get("/files/images/{image_id}", include_in_schema=False)
def image_file(image_id: str, thumb: int = 0, db: Session = Depends(get_db)):
    img = db.get(Image, image_id)
    if img is None:
        raise HTTPException(404)
    return serve_blob(img.thumb_key if thumb else img.storage_key, "image/jpeg")

from __future__ import annotations

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..config import get_settings
from ..core.teachers import PRESET_INFO
from ..db import get_db
from ..deps import get_project, workspace
from ..models import DEFAULT_PROJECT_SETTINGS, Image, LabelClass, Project
from ..services import preview_thresholds, project_settings, project_stats, quality_report, retriage_project
from ..storage import safe_delete_prefix

router = APIRouter(prefix="/api/projects", tags=["projects"])

PALETTE = ["#22d3ee", "#f472b6", "#a3e635", "#fb923c", "#a78bfa", "#facc15", "#34d399", "#f87171", "#60a5fa", "#e879f9"]


class ClassIn(BaseModel):
    id: int | None = None
    name: str = Field(min_length=1, max_length=80)
    prompts: list[str] = Field(default_factory=list, max_length=6)
    color: str | None = None


class ProjectIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = ""
    classes: list[ClassIn] = Field(default_factory=list, max_length=30)


class ProjectPatch(BaseModel):
    name: str | None = None
    description: str | None = None
    settings: dict | None = None


def _class_out(c: LabelClass) -> dict:
    return {"id": c.id, "name": c.name, "prompts": c.prompts, "color": c.color, "position": c.position}


def project_out(db: Session, p: Project, with_stats: bool = True) -> dict:
    d = {
        "id": p.id,
        "name": p.name,
        "description": p.description,
        "settings": project_settings(p),
        "classes": [_class_out(c) for c in p.classes],
        "created_at": p.created_at.isoformat(),
        "model_count": len(p.trained_models),
    }
    if with_stats:
        d["stats"] = project_stats(db, p)
    return d


def _clean_prompts(c: ClassIn) -> list[str]:
    prompts = [x.strip() for x in c.prompts if x.strip()]
    name = c.name.strip()
    if not prompts or prompts[0].lower() != name.lower():
        prompts = [name] + [x for x in prompts if x.lower() != name.lower()]
    return prompts[:6]


@router.get("")
def list_projects(db: Session = Depends(get_db), ws: str = Depends(workspace)):
    rows = db.scalars(select(Project).where(Project.workspace == ws).order_by(Project.created_at.desc()))
    out = []
    for p in rows:
        n = db.scalar(select(func.count()).where(Image.project_id == p.id)) or 0
        thumb = db.scalar(select(Image.id).where(Image.project_id == p.id).order_by(Image.created_at).limit(1))
        out.append(
            {
                **project_out(db, p, with_stats=False),
                "image_count": n,
                "cover_image": thumb,
            }
        )
    return out


@router.post("", status_code=201)
def create_project(body: ProjectIn, db: Session = Depends(get_db), ws: str = Depends(workspace)):
    n = db.scalar(select(func.count()).where(Project.workspace == ws)) or 0
    if n >= get_settings().max_projects_per_workspace:
        raise HTTPException(429, "project limit reached for this workspace")
    p = Project(
        workspace=ws, name=body.name.strip(), description=body.description, settings=dict(DEFAULT_PROJECT_SETTINGS)
    )
    db.add(p)
    db.flush()
    for i, c in enumerate(body.classes):
        db.add(
            LabelClass(
                project_id=p.id,
                name=c.name.strip(),
                prompts=_clean_prompts(c),
                color=c.color or PALETTE[i % len(PALETTE)],
                position=i,
            )
        )
    db.commit()
    db.refresh(p)
    return project_out(db, p)


@router.get("/{project_id}")
def get_one(p: Project = Depends(get_project), db: Session = Depends(get_db)):
    return project_out(db, p)


@router.patch("/{project_id}")
def patch_project(body: ProjectPatch, p: Project = Depends(get_project), db: Session = Depends(get_db)):
    if body.name is not None:
        p.name = body.name.strip() or p.name
    if body.description is not None:
        p.description = body.description
    retriage = False
    if body.settings is not None:
        s = project_settings(p)
        for k, v in body.settings.items():
            if k not in DEFAULT_PROJECT_SETTINGS:
                raise HTTPException(400, f"unknown setting {k}")
            s[k] = v
        if not (0 <= s["reject_threshold"] < s["accept_threshold"] <= 1):
            raise HTTPException(400, "need 0 <= reject_threshold < accept_threshold <= 1")
        if s["preset"] not in PRESET_INFO:
            raise HTTPException(400, "unknown preset")
        old = project_settings(p)
        retriage = any(old[k] != s[k] for k in ("accept_threshold", "reject_threshold", "audit_rate"))
        p.settings = s
    db.commit()
    if retriage:
        retriage_project(db, p)
    db.refresh(p)
    return project_out(db, p)


@router.put("/{project_id}/classes")
def put_classes(body: list[ClassIn], p: Project = Depends(get_project), db: Session = Depends(get_db)):
    """Replace the class list. Existing classes keep their id (and their labels);
    images whose votes predate a prompt change are reported as *stale*."""
    if len(body) > 30:
        raise HTTPException(400, "at most 30 classes")
    existing = {c.id: c for c in p.classes}
    keep_ids = set()
    for i, c in enumerate(body):
        if c.id is not None and c.id in existing:
            lc = existing[c.id]
            lc.name, lc.prompts, lc.position = c.name.strip(), _clean_prompts(c), i
            if c.color:
                lc.color = c.color
            keep_ids.add(c.id)
        else:
            used = {x.color for x in p.classes}
            color = c.color or next((x for x in PALETTE if x not in used), PALETTE[i % len(PALETTE)])
            db.add(LabelClass(project_id=p.id, name=c.name.strip(), prompts=_clean_prompts(c), color=color, position=i))
    for cid, lc in existing.items():
        if cid not in keep_ids:
            db.delete(lc)
    db.commit()
    db.refresh(p)
    retriage_project(db, p)
    db.refresh(p)
    return project_out(db, p)


@router.delete("/{project_id}", status_code=204, response_class=Response)
def delete_project(background: BackgroundTasks, p: Project = Depends(get_project), db: Session = Depends(get_db)):
    """Remove the project from the database right away; its files are cleaned up after
    the response is sent (a slow or failing storage service can't block the delete)."""
    from .. import jobs

    for j in p.jobs:
        if j.status in ("queued", "running"):
            jobs.request_cancel(j.id)
    prefix = f"projects/{p.id}"
    db.delete(p)
    db.commit()
    background.add_task(safe_delete_prefix, prefix)


@router.get("/{project_id}/threshold-preview")
def threshold_preview(accept: float, reject: float, p: Project = Depends(get_project), db: Session = Depends(get_db)):
    if not (0 <= reject < accept <= 1):
        raise HTTPException(400, "need 0 <= reject < accept <= 1")
    return preview_thresholds(db, p, accept, reject)


@router.get("/{project_id}/quality")
def quality(p: Project = Depends(get_project), db: Session = Depends(get_db)):
    return quality_report(db, p)

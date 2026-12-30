"""ORM models.

Key design choice: the *raw votes* from every teacher pass are stored per image
(``Image.votes``). Consensus (fusion, uncertainty, accept/review decisions) is a
cheap pure-numpy step computed from those votes, so thresholds can be re-tuned
instantly without re-running any model.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def _now() -> datetime:
    return datetime.now(UTC)


DEFAULT_PROJECT_SETTINGS = {
    "preset": "balanced",  # fast | balanced | thorough
    "accept_threshold": 0.35,  # fused confidence >= this -> auto-accept box (docs/BENCHMARKS.md, section 3)
    "reject_threshold": 0.12,  # fused confidence <  this -> drop box (tuned on COCO128, docs/BENCHMARKS.md)
    "audit_rate": 0.10,  # share of auto-accepted images spot-checked (min 10 images)
    "imgsz": 640,
}


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[str] = mapped_column(String(12), primary_key=True, default=new_id)
    workspace: Mapped[str] = mapped_column(String(64), index=True)
    name: Mapped[str] = mapped_column(String(120))
    description: Mapped[str] = mapped_column(Text, default="")
    settings: Mapped[dict] = mapped_column(JSON, default=lambda: dict(DEFAULT_PROJECT_SETTINGS))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)

    classes: Mapped[list[LabelClass]] = relationship(
        back_populates="project", cascade="all, delete-orphan", order_by="LabelClass.position", passive_deletes=True
    )
    images: Mapped[list[Image]] = relationship(
        back_populates="project", cascade="all, delete-orphan", passive_deletes=True
    )
    jobs: Mapped[list[Job]] = relationship(back_populates="project", cascade="all, delete-orphan", passive_deletes=True)
    trained_models: Mapped[list[TrainedModel]] = relationship(
        back_populates="project", cascade="all, delete-orphan", passive_deletes=True
    )


class LabelClass(Base):
    __tablename__ = "label_classes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(80))
    # Natural-language prompts sent to the open-vocabulary teacher. The first is
    # the primary prompt; extra ones are synonyms/descriptions used as extra voters.
    prompts: Mapped[list] = mapped_column(JSON, default=list)
    color: Mapped[str] = mapped_column(String(9), default="#22d3ee")
    position: Mapped[int] = mapped_column(Integer, default=0)

    project: Mapped[Project] = relationship(back_populates="classes")


class Image(Base):
    __tablename__ = "images"

    id: Mapped[str] = mapped_column(String(12), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    filename: Mapped[str] = mapped_column(String(255))
    storage_key: Mapped[str] = mapped_column(String(255))
    thumb_key: Mapped[str] = mapped_column(String(255))
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64), index=True)

    # new | needs_review | auto_accepted | reviewed | excluded
    status: Mapped[str] = mapped_column(String(20), default="new", index=True)
    uncertainty: Mapped[float] = mapped_column(Float, default=0.0)
    audit: Mapped[bool] = mapped_column(Boolean, default=False)  # random spot-check sample
    split: Mapped[str | None] = mapped_column(String(8), nullable=True)  # "gold" = held-out test
    votes: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    teacher_latency_ms: Mapped[float | None] = mapped_column(Float, nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)

    project: Mapped[Project] = relationship(back_populates="images")
    annotations: Mapped[list[Annotation]] = relationship(
        back_populates="image", cascade="all, delete-orphan", passive_deletes=True
    )


class Annotation(Base):
    """Current ground truth for an image (what training uses).

    Coordinates are normalised to [0, 1] in xyxy order.
    """

    __tablename__ = "annotations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    image_id: Mapped[str] = mapped_column(ForeignKey("images.id", ondelete="CASCADE"), index=True)
    class_id: Mapped[int] = mapped_column(ForeignKey("label_classes.id", ondelete="CASCADE"))
    x1: Mapped[float] = mapped_column(Float)
    y1: Mapped[float] = mapped_column(Float)
    x2: Mapped[float] = mapped_column(Float)
    y2: Mapped[float] = mapped_column(Float)
    origin: Mapped[str] = mapped_column(String(8), default="auto")  # auto | human
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)

    image: Mapped[Image] = relationship(back_populates="annotations")


class Job(Base):
    __tablename__ = "jobs"

    id: Mapped[str] = mapped_column(String(12), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    kind: Mapped[str] = mapped_column(String(16))  # label | train
    status: Mapped[str] = mapped_column(String(16), default="queued")  # queued|running|succeeded|failed
    progress: Mapped[float] = mapped_column(Float, default=0.0)
    message: Mapped[str] = mapped_column(Text, default="")
    params: Mapped[dict] = mapped_column(JSON, default=dict)
    result: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    project: Mapped[Project] = relationship(back_populates="jobs")


class TrainedModel(Base):
    __tablename__ = "trained_models"

    id: Mapped[str] = mapped_column(String(12), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    job_id: Mapped[str | None] = mapped_column(String(12), nullable=True)
    name: Mapped[str] = mapped_column(String(120))
    base: Mapped[str] = mapped_column(String(40))
    imgsz: Mapped[int] = mapped_column(Integer, default=640)
    class_names: Mapped[list] = mapped_column(JSON, default=list)
    # Distillation report: student vs teacher on the human-verified gold set,
    # plus speed/size numbers. See core/report.py.
    report: Mapped[dict] = mapped_column(JSON, default=dict)
    onnx_key: Mapped[str] = mapped_column(String(255))
    pt_key: Mapped[str] = mapped_column(String(255))
    onnx_bytes: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now)

    project: Mapped[Project] = relationship(back_populates="trained_models")

"""Compute backends. The API (control plane) never runs models directly; it hands
work to a Worker, which can run in-process (local) or on serverless GPUs (Modal)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from ..config import get_settings

ProgressFn = Callable[[float, str], None]
VotesFn = Callable[[str, dict], None]


@dataclass
class LabelTask:
    items: list[tuple[str, str]]  # (image_id, storage_key)
    class_prompts: list[list[str]]
    preset: str
    job_id: str


@dataclass
class TrainTask:
    dataset_dir: Path
    out_dir: Path
    base: str
    epochs: int
    imgsz: int
    job_id: str


class Worker(ABC):
    name = "base"

    @abstractmethod
    def label(self, task: LabelTask, on_votes: VotesFn, on_progress: ProgressFn) -> dict:
        """Produce raw votes for each image, streaming them through ``on_votes``."""

    @abstractmethod
    def train(self, task: TrainTask, on_progress: ProgressFn) -> dict:
        """Train + export a student; returned dict has local paths ``pt`` and ``onnx``."""

    def describe(self) -> dict:
        return {"name": self.name}


@lru_cache
def get_worker() -> Worker:
    s = get_settings()
    if s.worker == "modal":
        from .modal_worker import ModalWorker

        return ModalWorker()
    from .local import LocalWorker

    return LocalWorker()

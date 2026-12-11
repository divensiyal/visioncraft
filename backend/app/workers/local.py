"""Run models in this process. Used for local development and single-box self-hosting.
Picks up a CUDA / Apple-silicon GPU automatically, otherwise runs on CPU."""

from __future__ import annotations

import tempfile
import threading
from pathlib import Path

from ..config import get_settings
from ..storage import get_storage
from .base import LabelTask, ProgressFn, TrainTask, VotesFn, Worker

_teacher = None
_teacher_lock = threading.Lock()


def _get_teacher():
    global _teacher
    with _teacher_lock:
        if _teacher is None:
            from ..core.teachers import YOLOETeacher

            s = get_settings()
            _teacher = YOLOETeacher(s.teacher_small, s.teacher_large, s.device)
        return _teacher


class LocalWorker(Worker):
    name = "local"

    def label(self, task: LabelTask, on_votes: VotesFn, on_progress: ProgressFn) -> dict:
        from ..core.teachers import label_images

        storage = get_storage()
        teacher = _get_teacher()
        n = len(task.items)
        on_progress(0.01, "loading teacher models")
        with tempfile.TemporaryDirectory() as tmp:
            for i, (image_id, key) in enumerate(task.items):
                if hasattr(storage, "local_path"):
                    path = storage.local_path(key)
                else:
                    path = storage.download_to(key, Path(tmp) / f"{image_id}{Path(key).suffix}")
                label_images(teacher, [(image_id, path)], task.class_prompts, task.preset, on_result=on_votes)
                on_progress((i + 1) / n, f"labelled {i + 1}/{n} images")
        return {"device": teacher.device}

    def train(self, task: TrainTask, on_progress: ProgressFn) -> dict:
        from ..core.trainer import train_student

        on_progress(0.02, "starting training")
        return train_student(
            task.dataset_dir / "data.yaml",
            task.out_dir,
            base=task.base,
            epochs=task.epochs,
            imgsz=task.imgsz,
            device=get_settings().device,
            on_progress=on_progress,
        )

    def describe(self) -> dict:
        try:
            from ..core.teachers import _auto_device

            dev = get_settings().device or _auto_device()
        except Exception:
            dev = "unavailable"
        return {"name": self.name, "device": dev}

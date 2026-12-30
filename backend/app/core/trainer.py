"""Distil the verified dataset into a small, fast YOLO26 student and export it to ONNX."""

from __future__ import annotations

import os
import shutil
import time
from collections.abc import Callable
from pathlib import Path

import numpy as np

EPOCH_PRESETS = {"quick": 25, "standard": 60, "max": 120}
SMALL_VAL_IMAGES = 10
DEFAULT_CONF = 0.25


def best_confidence(box) -> float:
    """The confidence cut-off with the best balance of missed objects and false alarms.

    Every model has its own: showing everything above a fixed 0.25 makes one model miss
    objects and another see them everywhere. Clamped, because a small validation set can
    put the peak anywhere.
    """
    try:
        curve = box.f1_curve.mean(0)  # classes x thresholds -> thresholds
        smooth = np.convolve(curve, np.ones(51) / 51, mode="same")  # a broad top beats a lucky spike
        best = float(box.px[int(smooth.argmax())])
    except (AttributeError, IndexError, TypeError, ValueError):
        return DEFAULT_CONF
    return round(min(max(best, 0.15), 0.6), 2)


def train_student(
    data_yaml: Path,
    out_dir: Path,
    base: str = "yolo26n.pt",
    epochs: int = 60,
    imgsz: int = 640,
    device: str = "",
    on_progress: Callable[[float, str], None] | None = None,
) -> dict:
    """Fine-tune ``base`` on ``data_yaml``. Returns paths + validation metrics.

    The exported ONNX graph is end-to-end (NMS-free): output is (1, N, 6) =
    x1, y1, x2, y2, score, class in letterboxed input pixels, which keeps browser and
    server post-processing trivial.
    """
    from ultralytics import YOLO

    from .teachers import _auto_device

    device = device or _auto_device()
    out_dir.mkdir(parents=True, exist_ok=True)
    model = YOLO(base)
    t0 = time.time()

    def _epoch_end(trainer):
        if on_progress:
            ep = trainer.epoch + 1
            frac = ep / max(trainer.epochs, 1)
            m = trainer.metrics or {}
            map50 = m.get("metrics/mAP50(B)")
            msg = f"round {ep} of {trainer.epochs}" + (f", score {map50:.0%} so far" if map50 is not None else "")
            on_progress(0.05 + 0.85 * frac, msg)

    model.add_callback("on_fit_epoch_end", _epoch_end)
    on_cpu = device == "cpu"
    # With only a handful of validation images, "best epoch" is mostly noise: early
    # stopping can quit while the model is still poor and best.pt can be an early, weak
    # epoch. Small datasets therefore train for the full schedule and keep the last epoch
    # (the cosine schedule ends at a low learning rate, so it is the settled model).
    val_dir = Path(data_yaml).parent / "images" / "val"
    n_val = sum(1 for _ in val_dir.iterdir()) if val_dir.is_dir() else 0
    small_val = n_val < SMALL_VAL_IMAGES
    model.train(
        data=str(data_yaml),
        epochs=epochs,
        imgsz=imgsz,
        batch=8 if on_cpu else 16,
        device=device,
        workers=(min(4, (os.cpu_count() or 1) // 2) if (os.cpu_count() or 1) > 4 else 0) if on_cpu else 4,
        patience=epochs + 1 if small_val else max(10, epochs // 4),  # epochs + 1: never stops early
        project=str(out_dir),
        name="run",
        exist_ok=True,
        plots=False,
        verbose=False,
        cos_lr=True,
        close_mosaic=min(10, max(epochs // 5, 1)),
    )
    train_seconds = time.time() - t0
    run_dir = out_dir / "run"
    best = run_dir / "weights" / ("last.pt" if small_val else "best.pt")
    if not best.exists():
        best = run_dir / "weights" / "last.pt"

    if on_progress:
        on_progress(0.92, "packing the model")
    best_model = YOLO(str(best))
    val = best_model.val(data=str(data_yaml), imgsz=imgsz, device=device, verbose=False, plots=False)
    onnx_path = Path(best_model.export(format="onnx", imgsz=imgsz, simplify=True, nms=False, dynamic=False))

    final_pt = out_dir / "model.pt"
    final_onnx = out_dir / "model.onnx"
    shutil.copyfile(best, final_pt)
    shutil.copyfile(onnx_path, final_onnx)
    box = val.box
    return {
        "pt": str(final_pt),
        "onnx": str(final_onnx),
        "train_seconds": round(train_seconds, 1),
        "device": device,
        "epochs_requested": epochs,
        "kept": "last epoch" if small_val else "best epoch",
        "val": {
            "map50": float(box.map50),
            "map50_95": float(box.map),
            "precision": float(box.mp),
            "recall": float(box.mr),
            "best_conf": best_confidence(box),
        },
    }

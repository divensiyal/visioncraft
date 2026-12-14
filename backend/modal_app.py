"""Serverless worker for VisionCraft (Modal).

Deploy once with:   modal deploy modal_app.py
Then run the API with VC_WORKER=modal and VC_STORAGE=s3.

Runs on CPU containers by default, which works on any Modal account. Set
VC_MODAL_GPU=T4 (or A10G, L4, ...) when deploying to use a GPU instead; Modal requires a
payment method on the account for GPU functions.

Both functions are stateless and talk to storage only through presigned URLs.
"""

from __future__ import annotations

import io
import os
import time
import zipfile
from pathlib import Path

import modal

APP_NAME = "visioncraft-worker"
app = modal.App(APP_NAME)

# Read at deploy time. Inside the running container the device is auto-detected,
# so the code never has to know which hardware it was deployed on.
GPU = os.environ.get("VC_MODAL_GPU", "").strip() or None
LABEL_RESOURCES = {"gpu": GPU, "cpu": 2.0 if GPU else 4.0, "memory": 4096}
# Enough CPU for the data loader to keep a GPU busy, or to train on CPU directly.
TRAIN_RESOURCES = {"gpu": GPU, "cpu": 4.0 if GPU else 8.0, "memory": 8192}

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("libgl1", "libglib2.0-0", "git")
    .pip_install(
        "ultralytics>=8.4.0",
        "onnx",
        "onnxslim",
        "onnxruntime",
        "pillow",
        "numpy",
        "httpx",
        "git+https://github.com/ultralytics/CLIP.git",
    )
    .env({"YOLO_CONFIG_DIR": "/weights/.ultralytics"})
    .add_local_python_source("app")
)

# Model weights are cached across cold starts.
weights = modal.Volume.from_name("visioncraft-weights", create_if_missing=True)
progress = modal.Dict.from_name("visioncraft-progress", create_if_missing=True)


def _fetch(url: str) -> bytes:
    import httpx

    for attempt in range(3):
        try:
            r = httpx.get(url, timeout=120, follow_redirects=True)
            r.raise_for_status()
            return r.content
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2)
    raise RuntimeError("unreachable")


def _put(url: str, path: Path) -> None:
    import httpx

    data = path.read_bytes()
    for attempt in range(3):
        try:
            httpx.put(url, content=data, timeout=600).raise_for_status()
            return
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2)


@app.function(image=image, volumes={"/weights": weights}, timeout=1800, max_containers=4, **LABEL_RESOURCES)
def label_batch(items: list[tuple[str, str]], class_prompts: list[list[str]], preset: str) -> dict:
    import numpy as np
    from PIL import Image, ImageOps

    from app.core.teachers import YOLOETeacher, label_images

    os.chdir("/weights")  # ultralytics downloads weights into the CWD
    teacher = YOLOETeacher("yoloe-26s-seg.pt", "yoloe-26m-seg.pt")  # device auto-detected

    def gen():
        for image_id, url in items:
            with Image.open(io.BytesIO(_fetch(url))) as im:
                yield image_id, np.asarray(ImageOps.exif_transpose(im).convert("RGB"))

    votes = label_images(teacher, gen(), class_prompts, preset)
    weights.commit()
    return {"votes": votes, "device": "modal-cpu" if teacher.device == "cpu" else "modal-gpu"}


@app.function(image=image, volumes={"/weights": weights}, timeout=4 * 3600, **TRAIN_RESOURCES)
def train(urls: dict, base: str, epochs: int, imgsz: int, job_id: str) -> dict:
    from app.core.trainer import train_student

    os.chdir("/weights")
    work = Path("/tmp/vc") / job_id
    ds = work / "dataset"
    ds.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(_fetch(urls["dataset"]))) as zf:
        zf.extractall(ds)
    # rewrite the absolute dataset path for this container
    yaml = (ds / "data.yaml").read_text().splitlines()
    yaml = [f"path: {ds}" if line.startswith("path:") else line for line in yaml]
    (ds / "data.yaml").write_text("\n".join(yaml) + "\n")

    def on_progress(p: float, msg: str):
        progress[job_id] = {"progress": p, "message": msg}

    result = train_student(
        ds / "data.yaml", work / "out", base=base, epochs=epochs, imgsz=imgsz, device="", on_progress=on_progress
    )
    _put(urls["pt"], Path(result["pt"]))
    _put(urls["onnx"], Path(result["onnx"]))
    weights.commit()
    progress.pop(job_id, None)
    result.pop("pt"), result.pop("onnx")
    return result

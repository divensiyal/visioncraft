"""Dispatch labeling/training to serverless GPUs on Modal (see ``backend/modal_app.py``).

The remote functions are stateless: they get presigned URLs to read images/datasets
and to write artifacts, so they never need database or bucket credentials.
"""

from __future__ import annotations

from ..config import get_settings
from ..services import zip_dir
from ..storage import get_storage, safe_delete_prefix
from .base import LabelTask, ProgressFn, TrainTask, VotesFn, Worker

CHUNK = 24  # photos per container: small enough that the progress bar keeps moving


class ModalWorker(Worker):
    name = "modal"

    def __init__(self):
        import modal  # noqa: F401 - fail fast if the SDK is missing

        s = get_settings()
        if s.storage != "s3":
            raise RuntimeError("VC_WORKER=modal requires VC_STORAGE=s3 so remote workers can fetch images")
        self.app_name = s.modal_app_name

    def _fn(self, name: str):
        import modal

        return modal.Function.from_name(self.app_name, name)

    def label(self, task: LabelTask, on_votes: VotesFn, on_progress: ProgressFn) -> dict:
        storage = get_storage()
        fn = self._fn("label_batch")
        n, done, device = len(task.items), 0, "modal"
        on_progress(0.01, "starting up, this can take a minute")
        chunks = [task.items[i : i + CHUNK] for i in range(0, n, CHUNK)]
        payloads = [[(iid, storage.presigned_get(key, 3600)) for iid, key in chunk] for chunk in chunks]
        # Fan out: chunks run in parallel containers, results come back as each one finishes.
        kwargs = {"class_prompts": task.class_prompts, "preset": task.preset}
        for result in fn.map(payloads, kwargs=kwargs, order_outputs=False):
            device = result.get("device", device)
            for image_id, votes in result["votes"].items():
                on_votes(image_id, votes)
                done += 1
                on_progress(done / n, f"{done} of {n} photos")
        return {"device": device}

    def train(self, task: TrainTask, on_progress: ProgressFn) -> dict:
        import modal
        import modal.exception

        storage = get_storage()
        prefix = f"tmp/{task.job_id}"
        on_progress(0.01, "sending your photos")
        zip_path = zip_dir(task.dataset_dir, task.out_dir.parent / "dataset.zip")
        storage.put_file(f"{prefix}/dataset.zip", zip_path, "application/zip")
        urls = {
            "dataset": storage.presigned_get(f"{prefix}/dataset.zip", 4 * 3600),
            "pt": storage.presigned_put(f"{prefix}/model.pt", 4 * 3600),
            "onnx": storage.presigned_put(f"{prefix}/model.onnx", 4 * 3600),
        }
        progress = modal.Dict.from_name("visioncraft-progress", create_if_missing=True)
        call = self._fn("train").spawn(urls, task.base, task.epochs, task.imgsz, task.job_id)
        on_progress(0.03, "starting up, this can take a minute")
        while True:
            try:
                result = call.get(timeout=5)
                break
            except (TimeoutError, modal.exception.TimeoutError):
                p = progress.get(task.job_id)
                if p:
                    on_progress(float(p["progress"]), p["message"])
        task.out_dir.mkdir(parents=True, exist_ok=True)
        for kind in ("pt", "onnx"):
            dest = task.out_dir / f"model.{kind}"
            storage.download_to(f"{prefix}/model.{kind}", dest)
            result[kind] = str(dest)
        safe_delete_prefix(prefix)  # temp files; never fail a finished training run over cleanup
        return result

    def describe(self) -> dict:
        gpu = get_settings().modal_gpu
        return {"name": self.name, "device": f"Modal {gpu} GPU" if gpu else "Modal CPU", "gpu": bool(gpu)}

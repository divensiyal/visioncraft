"""VisionCraft API - describe what to detect, get a deployable detector."""

from __future__ import annotations

import logging
import threading
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from .config import get_settings
from .core.teachers import PRESET_INFO
from .core.trainer import EPOCH_PRESETS
from .db import init_db, session_scope
from .jobs import recover_interrupted
from .routers import images, jobs, projects
from .services import upgrade_old_thresholds
from .workers.base import get_worker

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("visioncraft")


def _upgrade_projects() -> None:
    try:
        with session_scope() as db:
            n = upgrade_old_thresholds(db)
        if n:
            log.info("moved %d detectors to the current label thresholds", n)
    except Exception:  # noqa: BLE001 - the app works without it, so never block the start
        log.exception("could not upgrade old label thresholds")


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    recover_interrupted()
    threading.Thread(target=_upgrade_projects, daemon=True).start()
    yield


settings = get_settings()
app = FastAPI(
    title="VisionCraft API",
    version=__version__,
    description="Turn a sentence and a folder of raw images into a deployable object detector.",
    lifespan=lifespan,
)
app.add_middleware(GZipMiddleware, minimum_size=1024)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(projects.router)
app.include_router(images.router)
app.include_router(jobs.router)


@app.get("/api/health", tags=["meta"])
def health():
    return {"ok": True, "version": __version__}


@app.get("/api/info", tags=["meta"])
def info():
    try:
        worker = get_worker().describe()
    except Exception as e:  # noqa: BLE001
        worker = {"name": settings.worker, "error": str(e)}
    return {
        "version": __version__,
        "worker": worker,
        "storage": settings.storage,
        "presets": PRESET_INFO,
        "train_budgets": EPOCH_PRESETS,
        "limits": {
            "max_images_per_project": settings.max_images_per_project,
            "max_upload_mb": settings.max_upload_mb,
        },
    }


# Optional: serve the built frontend from the same container (single-box deploys).
_dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if _dist.is_dir():
    app.mount("/assets", StaticFiles(directory=_dist / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        f = _dist / path
        if path and f.is_file() and _dist in f.resolve().parents:
            return FileResponse(f)
        return FileResponse(_dist / "index.html")

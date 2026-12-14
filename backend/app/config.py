"""Runtime configuration, loaded from environment variables (prefix ``VC_``)."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="VC_", env_file=".env", extra="ignore")

    # --- core -------------------------------------------------------------
    env: Literal["dev", "prod"] = "dev"
    data_dir: Path = Path("./data")
    database_url: str = ""  # defaults to sqlite inside data_dir
    cors_origins: str = "*"  # comma-separated list

    # --- storage ----------------------------------------------------------
    storage: Literal["local", "s3"] = "local"
    s3_bucket: str = ""
    s3_endpoint_url: str = ""  # e.g. Supabase / R2 / MinIO endpoint
    s3_region: str = "auto"
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""

    # --- compute ------------------------------------------------------------
    # "local": run labeling + training in this process (needs the ML extras).
    # "modal": dispatch to serverless GPU functions defined in modal_app.py.
    worker: Literal["local", "modal"] = "local"
    modal_app_name: str = "visioncraft-worker"
    modal_gpu: str = ""  # mirror of the VC_MODAL_GPU the worker was deployed with ("" = CPU)
    device: str = ""  # "" = auto (cuda if available else cpu)

    # --- model defaults ---------------------------------------------------------
    teacher_small: str = "yoloe-26s-seg.pt"
    teacher_large: str = "yoloe-26m-seg.pt"
    student_base: str = "yolo26n.pt"

    # --- guard rails for a public demo -------------------------------------------
    max_projects_per_workspace: int = 20
    max_images_per_project: int = 2000
    max_upload_mb: int = 15

    @property
    def resolved_database_url(self) -> str:
        if self.database_url:
            url = self.database_url
            # Render / Heroku style URLs
            if url.startswith("postgres://"):
                url = url.replace("postgres://", "postgresql+psycopg://", 1)
            elif url.startswith("postgresql://"):
                url = url.replace("postgresql://", "postgresql+psycopg://", 1)
            return url
        self.data_dir.mkdir(parents=True, exist_ok=True)
        return f"sqlite:///{(self.data_dir / 'visioncraft.db').resolve()}"

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()

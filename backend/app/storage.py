"""Blob storage: local filesystem for dev/self-hosting, any S3-compatible bucket in prod
(Supabase Storage, Cloudflare R2, MinIO, AWS S3)."""

from __future__ import annotations

import shutil
from abc import ABC, abstractmethod
from functools import lru_cache
from pathlib import Path

from .config import get_settings


class Storage(ABC):
    @abstractmethod
    def put_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> None: ...

    @abstractmethod
    def put_file(self, key: str, path: Path, content_type: str = "application/octet-stream") -> None: ...

    @abstractmethod
    def get_bytes(self, key: str) -> bytes: ...

    @abstractmethod
    def download_to(self, key: str, dest: Path) -> Path: ...

    @abstractmethod
    def delete_prefix(self, prefix: str) -> None: ...

    @abstractmethod
    def exists(self, key: str) -> bool: ...

    def delete_keys(self, keys: list[str]) -> None:
        """Delete exact keys (no prefix listing). Backends override this with a batch call."""
        for k in keys:
            self.delete_prefix(k)

    def presigned_get(self, key: str, expires: int = 3600) -> str | None:
        """URL a remote worker can GET. ``None`` when the backend has no URLs."""
        return None

    def presigned_put(self, key: str, expires: int = 3600) -> str | None:
        return None


class LocalStorage(Storage):
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        p = (self.root / key).resolve()
        if self.root not in p.parents and p != self.root:
            raise ValueError("invalid storage key")
        return p

    def put_bytes(self, key, data, content_type="application/octet-stream"):
        p = self._path(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    def put_file(self, key, path, content_type="application/octet-stream"):
        p = self._path(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, p)

    def get_bytes(self, key):
        return self._path(key).read_bytes()

    def download_to(self, key, dest):
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(self._path(key), dest)
        return dest

    def delete_prefix(self, prefix):
        p = self._path(prefix)
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        elif p.exists():
            p.unlink()

    def exists(self, key):
        return self._path(key).exists()

    def delete_keys(self, keys):
        for k in keys:
            self._path(k).unlink(missing_ok=True)

    def local_path(self, key: str) -> Path:
        return self._path(key)


class S3Storage(Storage):
    def __init__(self):
        import boto3  # lazy: only needed in s3 mode
        from botocore.config import Config

        s = get_settings()
        if not s.s3_bucket:
            raise RuntimeError("VC_STORAGE=s3 needs VC_S3_BUCKET")
        self.bucket = s.s3_bucket
        self.client = boto3.client(
            "s3",
            endpoint_url=s.s3_endpoint_url or None,
            region_name=s.s3_region,
            aws_access_key_id=s.s3_access_key_id or None,
            aws_secret_access_key=s.s3_secret_access_key or None,
            # Supabase Storage, MinIO and most S3-compatible services need path-style
            # addressing and SigV4 (also required for presigned URLs). They also reject the
            # CRC32 checksum headers newer boto3 versions add by default, so only send
            # checksums when an operation strictly requires one.
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                retries={"max_attempts": 4},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def iter_chunks(self, key: str, chunk: int = 1 << 16):
        """Stream an object (used to proxy model files without loading them in memory)."""
        body = self.client.get_object(Bucket=self.bucket, Key=key)["Body"]
        yield from body.iter_chunks(chunk)

    def put_bytes(self, key, data, content_type="application/octet-stream"):
        self.client.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType=content_type)

    def put_file(self, key, path, content_type="application/octet-stream"):
        self.client.upload_file(str(path), self.bucket, key, ExtraArgs={"ContentType": content_type})

    def get_bytes(self, key):
        return self.client.get_object(Bucket=self.bucket, Key=key)["Body"].read()

    def download_to(self, key, dest):
        dest.parent.mkdir(parents=True, exist_ok=True)
        self.client.download_file(self.bucket, key, str(dest))
        return dest

    def delete_prefix(self, prefix):
        keys = []
        paginator = self.client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
            keys.extend(o["Key"] for o in page.get("Contents", []))
        self.delete_keys(keys)

    def delete_keys(self, keys):
        keys = list(keys)
        if not keys:
            return
        try:
            for i in range(0, len(keys), 1000):
                chunk = [{"Key": k} for k in keys[i : i + 1000]]
                self.client.delete_objects(Bucket=self.bucket, Delete={"Objects": chunk, "Quiet": True})
        except Exception:  # noqa: BLE001
            # Multi-object delete needs a request checksum that several S3-compatible
            # services (Supabase Storage among them) reject. Single deletes need none.
            from concurrent.futures import ThreadPoolExecutor

            with ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(lambda k: self.client.delete_object(Bucket=self.bucket, Key=k), keys))

    def exists(self, key):
        try:
            self.client.head_object(Bucket=self.bucket, Key=key)
            return True
        except Exception:
            return False

    def presigned_get(self, key, expires=3600):
        return self.client.generate_presigned_url(
            "get_object", Params={"Bucket": self.bucket, "Key": key}, ExpiresIn=expires
        )

    def presigned_put(self, key, expires=3600):
        return self.client.generate_presigned_url(
            "put_object", Params={"Bucket": self.bucket, "Key": key}, ExpiresIn=expires
        )


def safe_delete_prefix(prefix: str) -> None:
    """Best-effort cleanup: a failed delete must never fail the action around it."""
    import logging

    try:
        get_storage().delete_prefix(prefix)
    except Exception:  # noqa: BLE001
        logging.getLogger("visioncraft.storage").exception("could not delete %s", prefix)


def safe_delete_keys(keys: list[str]) -> None:
    """Best-effort removal of exact keys (e.g. the files of deleted images)."""
    import logging

    try:
        get_storage().delete_keys(keys)
    except Exception:  # noqa: BLE001
        logging.getLogger("visioncraft.storage").exception("could not delete %d files", len(keys))


@lru_cache
def get_storage() -> Storage:
    s = get_settings()
    if s.storage == "s3":
        return S3Storage()
    return LocalStorage(s.data_dir / "blobs")

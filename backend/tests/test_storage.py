"""S3 storage path (what Supabase Storage / R2 / MinIO use in production), emulated with moto."""

import boto3
import pytest
from moto import mock_aws

from app import config


@pytest.fixture
def s3_settings(monkeypatch):
    for k, v in {
        "VC_STORAGE": "s3",
        "VC_S3_BUCKET": "vc-test",
        "VC_S3_REGION": "us-east-1",
        "VC_S3_ACCESS_KEY_ID": "testing",
        "VC_S3_SECRET_ACCESS_KEY": "testing",
    }.items():
        monkeypatch.setenv(k, v)
    config.get_settings.cache_clear()
    yield
    config.get_settings.cache_clear()


def test_s3_roundtrip_and_presigned_urls(s3_settings, tmp_path):
    with mock_aws():
        boto3.client("s3", region_name="us-east-1").create_bucket(Bucket="vc-test")
        from app.storage import S3Storage

        st = S3Storage()
        st.put_bytes("projects/p1/images/a.jpg", b"jpeg-bytes", "image/jpeg")
        f = tmp_path / "m.onnx"
        f.write_bytes(b"x" * 200_000)
        st.put_file("projects/p1/models/m/model.onnx", f)

        assert st.exists("projects/p1/images/a.jpg")
        assert st.get_bytes("projects/p1/images/a.jpg") == b"jpeg-bytes"
        assert b"".join(st.iter_chunks("projects/p1/models/m/model.onnx", 4096)) == b"x" * 200_000
        out = st.download_to("projects/p1/images/a.jpg", tmp_path / "dl" / "a.jpg")
        assert out.read_bytes() == b"jpeg-bytes"

        # presigned URLs must be SigV4 and path-style (bucket in the path), as Supabase requires
        for url in (st.presigned_get("projects/p1/images/a.jpg"), st.presigned_put("tmp/x.zip")):
            assert "X-Amz-Algorithm=AWS4-HMAC-SHA256" in url
            assert "/vc-test/" in url and "vc-test.s3" not in url

        st.delete_prefix("projects/p1/")
        assert not st.exists("projects/p1/images/a.jpg")
        assert not st.exists("projects/p1/models/m/model.onnx")


def test_s3_requires_bucket(monkeypatch):
    monkeypatch.setenv("VC_STORAGE", "s3")
    monkeypatch.setenv("VC_S3_BUCKET", "")
    config.get_settings.cache_clear()
    try:
        from app.storage import S3Storage

        with pytest.raises(RuntimeError, match="VC_S3_BUCKET"):
            S3Storage()
    finally:
        config.get_settings.cache_clear()


def test_delete_falls_back_when_bulk_delete_is_rejected(s3_settings):
    """Supabase Storage rejects DeleteObjects (checksum headers); single deletes must take over."""
    from botocore.exceptions import ClientError

    with mock_aws():
        boto3.client("s3", region_name="us-east-1").create_bucket(Bucket="vc-test")
        from app.storage import S3Storage

        st = S3Storage()
        for i in range(25):
            st.put_bytes(f"projects/p2/images/{i}.jpg", b"x")

        def reject(**_):
            raise ClientError(
                {"Error": {"Code": "InvalidRequest", "Message": "checksum not supported"}}, "DeleteObjects"
            )

        st.client.delete_objects = reject
        st.delete_prefix("projects/p2/")
        assert not any(st.exists(f"projects/p2/images/{i}.jpg") for i in range(25))


def test_delete_keys_removes_only_the_named_files(s3_settings, tmp_path):
    with mock_aws():
        boto3.client("s3", region_name="us-east-1").create_bucket(Bucket="vc-test")
        from app.storage import LocalStorage, S3Storage

        for st in (S3Storage(), LocalStorage(tmp_path / "blobs")):
            for name in ("a", "b", "c"):
                st.put_bytes(f"projects/p3/images/{name}.jpg", b"x")
            st.delete_keys(["projects/p3/images/a.jpg", "projects/p3/images/b.jpg", "projects/p3/images/gone.jpg"])
            st.delete_keys([])
            assert not st.exists("projects/p3/images/a.jpg")
            assert not st.exists("projects/p3/images/b.jpg")
            assert st.exists("projects/p3/images/c.jpg")


def test_client_sends_checksums_only_when_required(s3_settings):
    with mock_aws():
        from app.storage import S3Storage

        cfg = S3Storage().client.meta.config
        assert cfg.request_checksum_calculation == "when_required"
        assert cfg.response_checksum_validation == "when_required"

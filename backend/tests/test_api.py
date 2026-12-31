"""End-to-end API flow with a fake worker (no ML models needed)."""

import io
import math
import time

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import jobs as jobs_mod
from app.main import app
from app.workers.base import Worker

WS = {"X-Workspace": "test-workspace-1"}


class FakeWorker(Worker):
    """Votes: 3 voters. Even-numbered images get a box all voters agree on; odd ones get
    a box only one voter sees (-> review queue)."""

    name = "fake"

    def label(self, task, on_votes, on_progress):
        for i, (image_id, _key) in enumerate(task.items):
            dets = [[v, 0, 0.1, 0.1, 0.5, 0.6, 0.9] for v in range(3)]
            if i % 2 == 1:
                dets = [[0, 0, 0.2, 0.2, 0.4, 0.4, 0.9]]
            on_votes(
                image_id,
                {
                    "voters": ["a", "b", "c"],
                    "voter_classes": [[0], [0], [0]],
                    "detections": dets,
                    "latency_ms": {"total": 30.0, "per_pass": 10.0},
                },
            )
            on_progress((i + 1) / len(task.items), "x")
        return {"device": "fake"}

    def train(self, task, on_progress):  # pragma: no cover - not exercised here
        raise NotImplementedError


@pytest.fixture(scope="module")
def client():
    jobs_mod.get_worker = lambda: FakeWorker()
    with TestClient(app) as c:
        yield c


def _png(color, size=(64, 48)):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "PNG")
    return buf.getvalue()


def _wait(client, job_id, timeout=10):
    t = time.time()
    while time.time() - t < timeout:
        j = client.get(f"/api/jobs/{job_id}", headers=WS).json()
        if j["status"] in ("succeeded", "failed", "cancelled"):
            return j
        time.sleep(0.05)
    raise AssertionError("job timed out")


def test_full_flow(client):
    # create project with a class
    r = client.post(
        "/api/projects",
        json={"name": "Helmets", "classes": [{"name": "hard hat", "prompts": ["safety helmet"]}]},
        headers=WS,
    )
    assert r.status_code == 201, r.text
    p = r.json()
    pid = p["id"]
    assert p["classes"][0]["prompts"] == ["hard hat", "safety helmet"]

    # workspace isolation
    assert client.get(f"/api/projects/{pid}", headers={"X-Workspace": "someone-else"}).status_code == 404

    # upload 6 images (+1 duplicate, +1 junk)
    files = [("files", (f"img{i}.png", _png((i * 40, 10, 10)), "image/png")) for i in range(6)]
    files.append(("files", ("dup.png", _png((0, 10, 10)), "image/png")))
    files.append(("files", ("junk.png", b"not an image", "image/png")))
    r = client.post(f"/api/projects/{pid}/images", files=files, headers=WS)
    assert r.status_code == 201
    body = r.json()
    assert len(body["created"]) == 6
    assert {s["reason"] for s in body["skipped"]} == {"duplicate", "not an image"}
    img0 = body["created"][0]
    assert client.get(img0["thumb_url"]).status_code == 200

    # auto-label
    r = client.post(f"/api/projects/{pid}/label", json={"scope": "new"}, headers=WS)
    assert r.status_code == 202
    job = _wait(client, r.json()["id"])
    assert job["status"] == "succeeded", job
    assert job["result"]["labelled"] == 6
    stats = client.get(f"/api/projects/{pid}", headers=WS).json()["stats"]
    assert stats["by_status"]["auto_accepted"] == 3
    assert stats["by_status"]["needs_review"] == 3

    # review queue: uncertain images first, then the random audit sample (min 10 -> all 3 here)
    queue = client.get(f"/api/projects/{pid}/review/queue", headers=WS).json()
    assert [i["status"] for i in queue] == ["needs_review"] * 3 + ["auto_accepted"] * 3
    assert all(i["audit"] for i in queue[3:])
    q = queue[:3]
    detail = client.get(f"/api/images/{q[0]['id']}", headers=WS).json()
    assert detail["proposals"] and detail["proposals"][0]["decision"] == "uncertain"

    # threshold preview: lowering accept threshold auto-accepts everything
    pv = client.get(f"/api/projects/{pid}/threshold-preview", params={"accept": 0.25, "reject": 0.1}, headers=WS).json()
    assert pv["auto_accepted"] == 6 and pv["needs_review"] == 0

    # human review of every queued image (accept the proposed box)
    cid = p["classes"][0]["id"]
    for item in q:
        d = client.get(f"/api/images/{item['id']}", headers=WS).json()
        boxes = [{"class_id": cid, **{k: b[k] for k in ("x1", "y1", "x2", "y2")}} for b in d["proposals"]]
        r = client.put(f"/api/images/{item['id']}/annotations", json={"boxes": boxes}, headers=WS)
        assert r.status_code == 200 and r.json()["status"] == "reviewed"

    quality = client.get(f"/api/projects/{pid}/quality", headers=WS).json()
    assert quality["reviewed_images"] >= 3
    # reviewer kept every suggested box -> suggestions were 100% precise and complete
    assert quality["reviewed"]["recall"] == pytest.approx(1.0)
    assert quality["reviewed"]["precision"] == pytest.approx(1.0)

    # settings change re-triages, reviewed images are untouched
    r = client.patch(
        f"/api/projects/{pid}", json={"settings": {"accept_threshold": 0.25, "reject_threshold": 0.1}}, headers=WS
    )
    st = r.json()["stats"]["by_status"]
    assert st["reviewed"] == len(q) and st["needs_review"] == 0

    # changing a class prompt makes old votes stale
    r = client.put(
        f"/api/projects/{pid}/classes",
        json=[{"id": cid, "name": "hard hat", "prompts": ["construction helmet"]}],
        headers=WS,
    )
    assert r.json()["stats"]["stale"] > 0

    # dataset export works
    r = client.get(f"/api/projects/{pid}/export/yolo", headers=WS)
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"

    # cannot start two jobs at once / bad params rejected
    assert client.post(f"/api/projects/{pid}/label", json={"scope": "bogus"}, headers=WS).status_code == 422

    # delete
    assert client.delete(f"/api/projects/{pid}", headers=WS).status_code == 204
    assert client.get(f"/api/projects/{pid}", headers=WS).status_code == 404


def test_info(client):
    r = client.get("/api/info").json()
    assert "balanced" in r["presets"]


def test_delete_project_survives_storage_failure(client, monkeypatch):
    """Deleting a detector must work even if the storage service misbehaves."""
    from app import storage as storage_mod

    r = client.post("/api/projects", json={"name": "To delete", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]
    client.post(f"/api/projects/{pid}/images", files=[("files", ("a.png", _png((1, 2, 3)), "image/png"))], headers=WS)

    def boom(prefix):
        raise RuntimeError("storage down")

    monkeypatch.setattr(storage_mod.get_storage(), "delete_prefix", boom)
    assert client.delete(f"/api/projects/{pid}", headers=WS).status_code == 204
    assert client.get(f"/api/projects/{pid}", headers=WS).status_code == 404


def test_delete_images(client):
    r = client.post("/api/projects", json={"name": "Cleanup", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]
    files = [("files", (f"c{i}.png", _png((i * 30, 200, 9)), "image/png")) for i in range(5)]
    created = client.post(f"/api/projects/{pid}/images", files=files, headers=WS).json()["created"]
    ids = [c["id"] for c in created]

    # ids endpoint powers "select all"
    assert sorted(client.get(f"/api/projects/{pid}/images/ids", headers=WS).json()) == sorted(ids)
    assert client.get(f"/api/projects/{pid}/images/ids", params={"status": "reviewed"}, headers=WS).json() == []

    # another workspace can't delete them
    r = client.post(f"/api/projects/{pid}/images/delete", json={"ids": ids}, headers={"X-Workspace": "someone-else"})
    assert r.status_code == 404

    # bulk delete: unknown ids are ignored, files go too
    r = client.post(f"/api/projects/{pid}/images/delete", json={"ids": ids[:3] + ["nope"]}, headers=WS)
    assert r.status_code == 200 and r.json() == {"deleted": 3}
    assert client.get(f"/api/files/images/{ids[0]}").status_code == 404
    assert client.get(f"/api/projects/{pid}", headers=WS).json()["stats"]["total"] == 2

    # single delete
    assert client.delete(f"/api/images/{ids[3]}", headers=WS).status_code == 204
    assert client.get(f"/api/images/{ids[3]}", headers=WS).status_code == 404
    left = client.get(f"/api/projects/{pid}/images", headers=WS).json()
    assert [i["id"] for i in left["items"]] == [ids[4]]

    # a deleted image can be uploaded again (it is no longer a duplicate)
    again = client.post(f"/api/projects/{pid}/images", files=files[:1], headers=WS).json()
    assert len(again["created"]) == 1

    assert client.post(f"/api/projects/{pid}/images/delete", json={"ids": []}, headers=WS).status_code == 422


def test_cannot_delete_images_while_a_job_runs(client):
    from app.db import SessionLocal
    from app.models import Job

    r = client.post("/api/projects", json={"name": "Busy", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]
    img = client.post(
        f"/api/projects/{pid}/images", files=[("files", ("b.png", _png((5, 6, 7)), "image/png"))], headers=WS
    ).json()["created"][0]
    with SessionLocal() as db:
        db.add(Job(project_id=pid, kind="label", status="running"))
        db.commit()
    r = client.post(f"/api/projects/{pid}/images/delete", json={"ids": [img["id"]]}, headers=WS)
    assert r.status_code == 409 and "auto-labeling" in r.json()["detail"]
    assert client.delete(f"/api/images/{img['id']}", headers=WS).status_code == 409


def test_image_redirects_are_cacheable(client, monkeypatch):
    """In S3 mode images redirect to a presigned URL; the redirect must be cacheable so the
    browser doesn't hit the API and re-download every thumbnail on each visit."""
    from app.routers import images as images_mod

    class Signed:
        def presigned_get(self, key, expires=3600):
            return f"https://bucket.example/{key}?sig=1"

    r = client.post("/api/projects", json={"name": "Cache", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]
    img = client.post(
        f"/api/projects/{pid}/images", files=[("files", ("k.png", _png((9, 9, 9)), "image/png"))], headers=WS
    ).json()["created"][0]
    monkeypatch.setattr(images_mod, "get_storage", lambda: Signed())
    r = client.get(img["thumb_url"], follow_redirects=False)
    assert r.status_code == 307
    assert r.headers["location"].startswith("https://bucket.example/")
    max_age = int(r.headers["cache-control"].split("max-age=")[1])
    assert 0 < max_age < images_mod.PRESIGN_SECONDS


def test_dataset_keeps_few_unchecked_empty_images(client, tmp_path):
    """Images the teacher found nothing in are mostly missed objects, not backgrounds.
    Training must not be flooded with them, but human-confirmed empties always count."""
    from app.db import SessionLocal
    from app.models import Annotation, Project
    from app.models import Image as Img
    from app.services import MAX_BACKGROUND_SHARE, build_dataset

    r = client.post("/api/projects", json={"name": "Balls", "classes": [{"name": "soccer ball"}]}, headers=WS)
    pid, cid = r.json()["id"], r.json()["classes"][0]["id"]
    files = [("files", (f"b{i}.png", _png((i * 9 % 256, i * 5 % 256, 77)), "image/png")) for i in range(40)]
    ids = [c["id"] for c in client.post(f"/api/projects/{pid}/images", files=files, headers=WS).json()["created"]]

    with SessionLocal() as db:
        imgs = {i.id: i for i in db.query(Img).filter(Img.project_id == pid)}
        for k, iid in enumerate(ids):
            img = imgs[iid]
            if k < 10:  # 10 images with a ball
                img.status = "auto_accepted"
                db.add(Annotation(image_id=iid, class_id=cid, x1=0.1, y1=0.1, x2=0.3, y2=0.3))
            elif k < 12:  # 2 a person checked and confirmed empty
                img.status = "reviewed"
            else:  # 28 the teacher found nothing in
                img.status = "auto_accepted"
        db.commit()
        summary = build_dataset(db, db.get(Project, pid), tmp_path / "ds")

    room = max(0, math.ceil(MAX_BACKGROUND_SHARE * 10) - 2)  # share of 10 positives, minus the 2 checked empties
    assert summary["background_images"] == 2 + room
    assert summary["empty_left_out"] == 28 - room
    assert summary["train_images"] + summary["val_images"] == 10 + 2 + room
    labels = list((tmp_path / "ds" / "labels").rglob("*.txt"))
    assert sum(1 for f in labels if f.read_text().strip()) == 10


def test_dataset_refuses_when_nothing_was_found(client, tmp_path):
    from app.db import SessionLocal
    from app.models import Image as Img
    from app.models import Project
    from app.services import build_dataset

    r = client.post("/api/projects", json={"name": "Nothing", "classes": [{"name": "unicorn"}]}, headers=WS)
    pid = r.json()["id"]
    files = [("files", (f"n{i}.png", _png((i, 99, 199)), "image/png")) for i in range(3)]
    client.post(f"/api/projects/{pid}/images", files=files, headers=WS)
    with SessionLocal() as db:
        for img in db.query(Img).filter(Img.project_id == pid):
            img.status = "auto_accepted"
        db.commit()
        with pytest.raises(ValueError, match="nothing to learn from"):
            build_dataset(db, db.get(Project, pid), tmp_path / "ds")
    r = client.get(f"/api/projects/{pid}/export/yolo", headers=WS)
    assert r.status_code == 400 and "nothing to learn from" in r.json()["detail"]


def test_empty_replies_carry_no_content_type(client):
    """204 replies must not claim to be JSON: CDNs (Cloudflare in front of Render) then
    compress the empty body, and strict proxies reject that, so the browser reports
    "Failed to fetch" although the delete succeeded."""
    r = client.post("/api/projects", json={"name": "Empty", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]
    img = client.post(
        f"/api/projects/{pid}/images", files=[("files", ("e.png", _png((1, 2, 3)), "image/png"))], headers=WS
    ).json()["created"][0]
    for url in (f"/api/images/{img['id']}", f"/api/projects/{pid}"):
        r = client.delete(url, headers={**WS, "Accept-Encoding": "gzip, br"})
        assert r.status_code == 204
        assert "content-type" not in r.headers and "content-encoding" not in r.headers
        assert r.content == b""


def _votes(*boxes, cid):
    """Three voters; each box is (x1, y1, x2, y2, score, how many of them saw it)."""
    return {
        "voters": ["a", "b", "c"],
        "voter_classes": [[0], [0], [0]],
        "class_ids": [cid],
        "class_prompts": {str(cid): ["ball"]},
        "detections": [[v, 0, x1, y1, x2, y2, s] for x1, y1, x2, y2, s, seen in boxes for v in range(seen)],
    }


def test_training_uses_sure_boxes_and_hides_doubtful_ones(client, tmp_path):
    """A photo with one sure and one doubtful box still teaches the sure one. The doubtful
    region is greyed out, so it counts neither as the object nor as background."""
    import numpy as np

    from app.db import SessionLocal
    from app.models import Image as Img
    from app.models import Project
    from app.services import BLANK, apply_consensus, build_dataset, project_settings, project_stats

    r = client.post("/api/projects", json={"name": "Partly", "classes": [{"name": "ball"}]}, headers=WS)
    pid, cid = r.json()["id"], r.json()["classes"][0]["id"]
    files = [("files", (f"p{i}.png", _png((200, i * 20, 40), (200, 100)), "image/png")) for i in range(4)]
    ids = [c["id"] for c in client.post(f"/api/projects/{pid}/images", files=files, headers=WS).json()["created"]]
    sure, doubtful = (0.1, 0.1, 0.4, 0.8, 0.9, 3), (0.3, 0.1, 0.9, 0.8, 0.6, 1)
    with SessionLocal() as db:
        project = db.get(Project, pid)
        for k, iid in enumerate(ids):
            img = db.get(Img, iid)
            img.votes = _votes(*([sure, doubtful] if k < 3 else [doubtful]), cid=cid)
            apply_consensus(db, img, list(project.classes), project_settings(project))
        db.commit()
        stats = project_stats(db, project)
        assert stats["by_status"]["needs_review"] == 4
        assert stats["trainable_images"] == 3 and stats["trainable_boxes"] == 3  # the 4th has nothing sure in it
        summary = build_dataset(db, project, tmp_path / "ds")
    assert summary["partly_checked_images"] == 3 and summary["doubtful_regions_blanked"] == 3
    assert summary["boxes"] == 3
    photo = np.asarray(Image.open(next((tmp_path / "ds" / "images").rglob(f"{ids[0]}.*"))).convert("RGB")).astype(int)
    assert abs(photo[50, 150] - BLANK).max() < 8  # inside the doubtful box only
    assert abs(photo[50, 70] - [200, 0, 40]).max() < 12  # where both overlap, the sure object stays visible
    assert abs(photo[50, 10] - [200, 0, 40]).max() < 8  # the rest of the photo is untouched


def test_photos_where_nothing_was_found_are_counted_and_listed(client, tmp_path):
    """The Train page says how many photos are really used, and links to the empty ones."""
    from app.db import SessionLocal
    from app.models import Image as Img
    from app.models import Project
    from app.services import apply_consensus, build_dataset, project_settings, project_stats

    r = client.post("/api/projects", json={"name": "Empty", "classes": [{"name": "ball"}]}, headers=WS)
    pid, cid = r.json()["id"], r.json()["classes"][0]["id"]
    files = [("files", (f"e{i}.png", _png((90, i * 20, 40), (200, 100)), "image/png")) for i in range(9)]
    ids = [c["id"] for c in client.post(f"/api/projects/{pid}/images", files=files, headers=WS).json()["created"]]
    with SessionLocal() as db:
        project = db.get(Project, pid)
        for k, iid in enumerate(ids):
            img = db.get(Img, iid)
            img.votes = _votes(*([(0.1, 0.1, 0.4, 0.8, 0.9, 3)] if k < 4 else []), cid=cid)
            apply_consensus(db, img, list(project.classes), project_settings(project))
        db.commit()
        stats = project_stats(db, project)
        summary = build_dataset(db, project, tmp_path / "ds")
    assert stats["nothing_found"] == 5
    assert stats["trainable_images"] == summary["train_images"] + summary["val_images"] == 5  # 4, and 1 empty one
    listed = client.get(f"/api/projects/{pid}/images?status=empty", headers=WS).json()
    assert listed["total"] == 5 and {i["id"] for i in listed["items"]} == set(ids[4:])
    assert set(client.get(f"/api/projects/{pid}/images/ids?status=empty", headers=WS).json()) == set(ids[4:])


def test_photos_labelled_before_closeup_voters_are_offered_again():
    from types import SimpleNamespace

    from app.services import outdated

    classes = [SimpleNamespace(id=1, name="ball", prompts=["ball"], sort=0)]
    votes = _votes(cid=1)
    assert not outdated({**votes, "voter_specs": [{"imgsz": 640}, {"imgsz": 320, "closeup": True}]}, classes)
    assert outdated({**votes, "voter_specs": [{"imgsz": 640}]}, classes)
    assert outdated({**votes, "class_prompts": {"1": ["net"]}}, classes)  # the words changed


def test_old_projects_move_to_the_new_thresholds(client):
    from app.db import SessionLocal
    from app.models import DEFAULT_PROJECT_SETTINGS, Annotation, Project
    from app.models import Image as Img
    from app.services import OLD_THRESHOLDS, upgrade_old_thresholds

    ids = {}
    for name, extra in (("Old", OLD_THRESHOLDS), ("Own", {"accept_threshold": 0.7, "reject_threshold": 0.2})):
        r = client.post("/api/projects", json={"name": name, "classes": [{"name": "ball"}]}, headers=WS)
        pid, cid = r.json()["id"], r.json()["classes"][0]["id"]
        up = client.post(
            f"/api/projects/{pid}/images", files=[("files", ("o.png", _png((9, 8, 7)), "image/png"))], headers=WS
        )
        ids[name] = (pid, up.json()["created"][0]["id"])
        with SessionLocal() as db:
            p = db.get(Project, pid)
            p.settings = {**p.settings, **extra}
            img = db.get(Img, ids[name][1])
            img.votes, img.status = _votes((0.1, 0.1, 0.5, 0.5, 0.45, 3), cid=cid), "needs_review"
            db.commit()
    with SessionLocal() as db:
        assert upgrade_old_thresholds(db) >= 1
        assert upgrade_old_thresholds(db) == 0  # only once
        old, own = db.get(Project, ids["Old"][0]), db.get(Project, ids["Own"][0])
        assert old.settings["accept_threshold"] == DEFAULT_PROJECT_SETTINGS["accept_threshold"]
        assert own.settings["accept_threshold"] == 0.7  # someone chose this, so it stays
        assert db.get(Img, ids["Old"][1]).status == "auto_accepted"
        assert db.query(Annotation).filter(Annotation.image_id == ids["Old"][1]).count() == 1
        assert db.get(Img, ids["Own"][1]).status == "needs_review"


def test_photo_detail_follows_object_size(client):
    from app.services import suggest_imgsz

    assert suggest_imgsz([]) == 640
    assert suggest_imgsz([120, 80, 200, 15]) == 960  # a quarter of them would be tiny
    assert suggest_imgsz([120, 80, 200, 90, 15]) == 640
    r = client.post("/api/projects", json={"name": "Size", "classes": [{"name": "ball"}]}, headers=WS)
    assert client.post(f"/api/projects/{r.json()['id']}/train", json={"imgsz": 100}, headers=WS).status_code == 422


def test_two_uploads_at_once_both_arrive(client):
    """The browser uploads two batches in parallel; neither may fail on a locked database."""
    from concurrent.futures import ThreadPoolExecutor

    r = client.post("/api/projects", json={"name": "Parallel", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]

    def send(k):
        files = [("files", (f"{k}-{i}.png", _png((k * 40, i * 20, 9), (900, 700)), "image/png")) for i in range(6)]
        return client.post(f"/api/projects/{pid}/images", files=files, headers=WS)

    with ThreadPoolExecutor(4) as pool:
        replies = list(pool.map(send, range(4)))
    assert [r.status_code for r in replies] == [201] * 4
    assert client.get(f"/api/projects/{pid}", headers=WS).json()["stats"]["total"] == 24


def _photo(size, exif=None, quality=90):
    import random

    small = Image.frombytes("RGB", (64, 48), random.Random(size[0]).randbytes(64 * 48 * 3))
    buf = io.BytesIO()
    small.resize(size).save(buf, "JPEG", quality=quality, **({"exif": exif} if exif else {}))
    return buf.getvalue()


def test_photos_are_stored_upright_small_and_without_location():
    from app.routers.images import MAX_SIDE, _normalise

    ready = _photo((1280, 960))
    full, thumb, w, h = _normalise(ready)
    assert full == ready and (w, h) == (1280, 960)  # nothing to do, so no quality or time is lost
    assert max(Image.open(io.BytesIO(thumb)).size) == 360

    exif = Image.Exif()
    exif[0x0112] = 6  # the camera was held sideways
    exif[0x8825] = {1: "N", 2: (12.0, 58.0, 0.0)}  # where the photo was taken
    full, _, w, h = _normalise(_photo((1280, 960), exif))
    assert (w, h) == (960, 1280)
    assert not Image.open(io.BytesIO(full)).getexif()

    full, _, w, h = _normalise(_photo((5000, 3000)))
    assert (w, h) == (MAX_SIDE, round(MAX_SIDE * 0.6)) and Image.open(io.BytesIO(full)).size == (w, h)

    with pytest.raises(OSError):
        _normalise(ready[: len(ready) // 2])  # cut off half way


def test_the_site_stays_responsive_during_an_upload(client, monkeypatch):
    """Uploads once blocked the whole server, so the host restarted it in the middle."""
    import threading

    from app.routers import images as images_mod

    r = client.post("/api/projects", json={"name": "Slow", "classes": [{"name": "cup"}]}, headers=WS)
    pid = r.json()["id"]
    started, normalise = threading.Event(), images_mod._normalise

    def slow(data):
        started.set()
        time.sleep(1.5)
        return normalise(data)

    monkeypatch.setattr(images_mod, "_normalise", slow)
    files = [("files", ("s.jpg", _photo((640, 480)), "image/jpeg"))]
    t = threading.Thread(target=lambda: client.post(f"/api/projects/{pid}/images", files=files, headers=WS))
    t.start()
    assert started.wait(5)
    t0 = time.time()
    assert client.get("/api/health").status_code == 200
    assert client.get(f"/api/projects/{pid}/images", headers=WS).status_code == 200
    assert time.time() - t0 < 1
    t.join()
    assert client.get(f"/api/projects/{pid}", headers=WS).json()["stats"]["total"] == 1

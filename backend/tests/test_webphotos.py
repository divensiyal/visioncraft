"""'Find photos online': the server searches Wikimedia Commons, then Openverse, page by page."""

import io
import json
import random
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import webphotos
from app.main import app

WS = {"X-Workspace": "web-photos-test"}


def _jpeg(seed: int) -> bytes:
    im = Image.frombytes("RGB", (400, 300), random.Random(seed).randbytes(400 * 300 * 3))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=90)
    return buf.getvalue()


def _wiki_page(title, url, mime="image/jpeg", size=(800, 600), index=1):
    return {
        "title": f"File:{title}",
        "index": index,
        "imageinfo": [
            {
                "mime": mime,
                "width": size[0],
                "height": size[1],
                "url": url + "-orig",
                "thumburl": url,
                "descriptionurl": f"https://commons.example/{title}",
                "extmetadata": {"Artist": {"value": "<a>Ana</a>"}, "LicenseShortName": {"value": "CC BY-SA 4.0"}},
            }
        ],
    }


class Fake(BaseHTTPRequestHandler):
    base = ""
    openverse_status = 200

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        b = Fake.base
        if u.path == "/wiki":
            if q["gsroffset"] == "0":
                pages = [
                    _wiki_page("Ball 2.jpg", f"{b}/img/2", index=2),
                    _wiki_page("Ball 1.jpg", f"{b}/img/1", index=1),
                    _wiki_page("Logo.svg", f"{b}/img/9", mime="image/svg+xml", index=3),
                    _wiki_page("Tiny.jpg", f"{b}/img/8", size=(100, 80), index=4),
                    _wiki_page("Broken thumb.jpg", f"{b}/missing/3", index=5),  # falls back to the original
                ]
                body = {"query": {"pages": pages}, "continue": {"gsroffset": 50}}
            else:
                body = {
                    "query": {
                        "pages": [_wiki_page("Ball 1 again.jpg", f"{b}/img/1"), _wiki_page("Ball 4.jpg", f"{b}/img/4")]
                    }
                }
            return self._send(200, json.dumps(body).encode())
        if u.path == "/openverse/":
            if Fake.openverse_status != 200:
                return self._send(Fake.openverse_status, b"{}")
            results = [
                {
                    "url": f"{b}/img/5",
                    "width": 640,
                    "height": 480,
                    "title": "Match",
                    "license": "by",
                    "license_version": "2.0",
                }
            ]
            return self._send(200, json.dumps({"results": results, "page_count": 1}).encode())
        if u.path.startswith("/img/"):
            return self._send(200, _jpeg(int(u.path.split("/")[2])), "image/jpeg")
        if u.path == "/missing/3-orig":
            return self._send(200, _jpeg(3), "image/jpeg")
        return self._send(404, b"not found", "text/plain")


@pytest.fixture
def client(monkeypatch):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    Fake.base = f"http://127.0.0.1:{srv.server_address[1]}"
    Fake.openverse_status = 200
    monkeypatch.setattr(webphotos, "WIKIMEDIA_API", f"{Fake.base}/wiki")
    monkeypatch.setattr(webphotos, "OPENVERSE_API", f"{Fake.base}/openverse/")
    with TestClient(app) as c:
        yield c
    srv.shutdown()


def _project(client, name="Balls"):
    r = client.post("/api/projects", json={"name": name, "classes": [{"name": "ball"}]}, headers=WS)
    return r.json()["id"]


def _import_all(client, pid, query="soccer ball", want=25):
    """What the browser does: call again with the cursor until it comes back empty."""
    cursor, pages = None, []
    while True:
        r = client.post(
            f"/api/projects/{pid}/images/import", json={"query": query, "want": want, "cursor": cursor}, headers=WS
        )
        assert r.status_code == 200, r.text
        pages.append(r.json())
        cursor = r.json()["cursor"]
        if cursor is None:
            return pages


def test_finds_photos_page_by_page_and_skips_the_unusable(client):
    pid = _project(client)
    pages = _import_all(client, pid)
    assert [p["source"] for p in pages] == ["Wikimedia Commons", "Wikimedia Commons", "Openverse"]
    first = pages[0]
    # search rank order; svg and tiny pictures dropped; broken thumbnail replaced by the original
    assert [c["title"] for c in first["credits"]] == ["Ball 1.jpg", "Ball 2.jpg", "Broken thumb.jpg"]
    assert first["credits"][0]["creator"] == "Ana" and first["credits"][0]["license"] == "CC BY-SA 4.0"
    assert pages[1]["skipped"] == 1  # "Ball 1 again" is the same picture
    assert pages[2]["credits"][0]["license"] == "CC BY 2.0"
    names = sorted(i["filename"] for i in client.get(f"/api/projects/{pid}/images", headers=WS).json()["items"])
    assert names == ["Ball 1.jpg", "Ball 2.jpg", "Ball 4.jpg", "Broken thumb.jpg", "Match"]


def test_want_caps_each_call(client):
    pid = _project(client, "Few")
    r = client.post(f"/api/projects/{pid}/images/import", json={"query": "ball", "want": 2}, headers=WS).json()
    assert len(r["created"]) == 2 and r["cursor"] == "wikimedia:25"


def test_a_busy_source_is_skipped_not_fatal(client):
    pid = _project(client, "Busy")
    Fake.openverse_status = 429
    r = client.post(f"/api/projects/{pid}/images/import", json={"query": "ball", "cursor": "openverse:1"}, headers=WS)
    assert r.status_code == 200
    assert r.json()["created"] == [] and r.json()["cursor"] is None
    assert "busy" in r.json()["note"]


def test_bad_cursor_is_refused(client):
    pid = _project(client, "Bad")
    r = client.post(f"/api/projects/{pid}/images/import", json={"query": "ball", "cursor": "google:1"}, headers=WS)
    assert r.status_code == 422

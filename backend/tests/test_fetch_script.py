"""scripts/fetch_test_images.py against a fake Openverse + Wikimedia (no real network)."""

import csv
import hashlib
import importlib.util
import io
import json
import random
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from PIL import Image

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "fetch_test_images.py"


def _jpeg(seed: int) -> bytes:
    # Noisy pixels so the file is a realistic size (solid colours compress to almost
    # nothing), and the same seed always gives the same bytes, so duplicates are real.
    im = Image.frombytes("RGB", (400, 300), random.Random(seed).randbytes(400 * 300 * 3))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=90)
    return buf.getvalue()


class FakeApis(BaseHTTPRequestHandler):
    wiki_calls = 0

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
        base = f"http://{self.headers['Host']}"
        if u.path == "/openverse/":
            page = int(q["page"])
            if int(q["page_size"]) > 20 or page > 2:
                return self._send(401, b'{"detail": "pagination depth may not exceed 240"}')
            results = []
            for i in range(20):
                n = (page - 1) * 20 + i
                url = f"{base}/img/o{n}.jpg"
                if n == 3:
                    url = f"{base}/broken.html"  # serves HTML, not a picture
                if n == 4:
                    url = f"{base}/missing.jpg"  # 404, but the thumbnail works
                if n == 5:
                    url = f"{base}/img/o0.jpg?copy"  # same picture as #0 under another URL
                results.append(
                    {
                        "url": url,
                        "thumbnail": f"{base}/img/thumb{n}.jpg",
                        "title": f"Ball {n}",
                        "creator": "someone",
                        "license": "by",
                        "license_version": "2.0",
                        "foreign_landing_url": f"https://example.org/{n}",
                        "width": 200 if n == 6 else 1024,  # too small, skipped
                        "height": 768,
                    }
                )
            return self._send(200, json.dumps({"page_count": 2, "results": results}).encode())
        if u.path == "/wiki":
            FakeApis.wiki_calls += 1
            if FakeApis.wiki_calls == 1:
                return self._send(200, b'{"error": {"code": "cirrussearch-too-busy-error"}}')
            off = int(q.get("gsroffset", 0))
            pages = [
                {
                    "title": f"File:Match {off + i}.jpg",
                    "imageinfo": [
                        {
                            "thumburl": f"{base}/img/w{off + i}.jpg",
                            "url": f"{base}/img/w{off + i}.jpg?orig",
                            "descriptionurl": f"https://commons.example/{off + i}",
                            "mime": "image/svg+xml" if i == 0 else "image/jpeg",
                            "width": 3000,
                            "height": 2000,
                            "extmetadata": {
                                "LicenseShortName": {"value": "CC BY-SA 4.0"},
                                "Artist": {"value": '<a href="//x">Mark &amp; Co</a>'},
                            },
                        }
                    ],
                }
                for i in range(10)
            ]
            body = {"query": {"pages": pages}}
            if off < 20:
                body["continue"] = {"gsroffset": off + 10}
            return self._send(200, json.dumps(body).encode())
        if u.path == "/broken.html":
            return self._send(200, b"<html>not here</html>", "text/html")
        if u.path.startswith("/img/"):
            name = u.path.rsplit("/", 1)[1].split(".")[0]
            seed = int(hashlib.md5(name.encode()).hexdigest()[:8], 16)
            return self._send(200, _jpeg(seed), "image/jpeg")
        return self._send(404, b"{}")


@pytest.fixture
def fetch(monkeypatch):
    spec = importlib.util.spec_from_file_location("fetch_test_images", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "fetch_test_images", mod)  # dataclasses look the module up
    spec.loader.exec_module(mod)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeApis)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    monkeypatch.setattr(mod, "OPENVERSE_API", f"{base}/openverse/")
    monkeypatch.setattr(mod, "WIKIMEDIA_API", f"{base}/wiki")
    monkeypatch.setattr(mod.time, "sleep", lambda s: None)
    FakeApis.wiki_calls = 0
    yield mod
    srv.shutdown()


def test_downloads_valid_unique_photos_with_credits(fetch, tmp_path):
    out = tmp_path / "balls"
    # Openverse has 40 results, 3 unusable and 1 duplicate; Wikimedia tops up the rest.
    assert fetch.main(["soccer ball", "--count", "50", "--out", str(out), "--holdout", "5"]) == 0

    train = sorted(out.glob("*.jpg"))
    # set aside *next to* the folder: VisionCraft's Folder upload would take subfolders too
    held = sorted((tmp_path / "balls-holdout").glob("*.jpg"))
    assert not any(p.is_dir() for p in out.iterdir())
    assert len(train) == 45 and len(held) == 5
    blobs = [p.read_bytes() for p in train + held]
    assert len(set(blobs)) == 50  # no duplicate pictures
    assert all(b[:3] == b"\xff\xd8\xff" for b in blobs)  # only real JPEGs, no HTML pages

    with open(out / "credits.csv", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == 50
    assert {r["source"] for r in rows} == {"openverse", "wikimedia"}
    wiki = next(r for r in rows if r["source"] == "wikimedia")
    assert wiki["creator"] == "Mark & Co" and wiki["license"] == "CC BY-SA 4.0"
    assert sum(r["file"].startswith("balls-holdout/") for r in rows) == 5
    assert all((tmp_path / r["file"]).is_file() for r in rows)
    # the 404'd original fell back to its thumbnail; the too-small picture was skipped
    assert any(r["title"] == "Ball 4" for r in rows)
    assert not any(r["title"] == "Ball 6" for r in rows)


def test_stops_when_sources_run_dry(fetch, tmp_path):
    out = tmp_path / "few"
    assert fetch.main(["ball", "--count", "200", "--out", str(out), "--source", "openverse"]) == 0
    # 40 results: the too-small one is skipped and the duplicate is dropped. The HTML page
    # and the 404 both fall back to their thumbnails, so they still count.
    assert len(list(out.glob("*.jpg"))) == 38


def test_argument_checks(fetch):
    with pytest.raises(SystemExit):
        fetch.parse_args(["ball", "--count", "0"])
    with pytest.raises(SystemExit):
        fetch.parse_args(["ball", "--count", "10", "--holdout", "10"])
    with pytest.raises(SystemExit):
        fetch.parse_args(["ball", "--source", "pexels", "--pexels-key", ""])


def test_running_again_adds_without_overwriting(fetch, tmp_path):
    out = tmp_path / "again"
    assert fetch.main(["ball", "--count", "10", "--out", str(out), "--source", "openverse"]) == 0
    first = {p.name: p.read_bytes() for p in out.glob("*.jpg")}
    assert fetch.main(["ball", "--count", "10", "--out", str(out), "--source", "wikimedia"]) == 0
    files = {p.name: p.read_bytes() for p in out.glob("*.jpg")}
    assert len(files) == 20
    assert all(files[name] == data for name, data in first.items())


class ChunkedJson(BaseHTTPRequestHandler):
    """Sends JSON in 16 KB chunks, like Openverse and Wikimedia do behind their CDNs."""

    protocol_version = "HTTP/1.1"
    body = json.dumps({"results": [{"title": "x" * 100} for _ in range(400)]}).encode()

    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for i in range(0, len(self.body), 16384):
            part = self.body[i : i + 16384]
            self.wfile.write(b"%x\r\n" % len(part) + part + b"\r\n")
        self.wfile.write(b"0\r\n\r\n")


def test_reads_chunked_json_on_every_python(fetch):
    # Python before 3.12 corrupted chunked replies read with read(-1) ("Invalid control character").
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ChunkedJson)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        data = fetch.get_json(f"http://127.0.0.1:{srv.server_address[1]}/")
        assert len(data["results"]) == 400
    finally:
        srv.shutdown()

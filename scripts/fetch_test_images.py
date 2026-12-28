#!/usr/bin/env python3
"""Download a folder of real photos to test VisionCraft with.

    python scripts/fetch_test_images.py "soccer ball" --count 300

Photos come from free, openly licensed collections:

* Openverse   - Creative Commons photos (mostly Flickr). No key needed.
* Wikimedia   - Wikimedia Commons. No key needed.
* Pexels      - high quality stock photos and videos. Needs a free API key
                (https://www.pexels.com/api/), passed as --pexels-key or the
                PEXELS_API_KEY environment variable.

Every file's source, author and licence go into credits.csv. These photos are for
testing your detector. Check each licence before publishing them anywhere.

Only the Python standard library is used, so there is nothing to install.

Examples
--------
    # 300 photos, 30 of them kept aside to test the trained model on
    python scripts/fetch_test_images.py "soccer ball" --count 300 --holdout 30

    # several search terms give more variety (each source has a cap per term)
    python scripts/fetch_test_images.py "soccer ball" "football match" "kids playing football" --count 500

    # high quality stock photos plus 3 short video clips (free Pexels key)
    python scripts/fetch_test_images.py "soccer ball" --source pexels --videos 3 --pexels-key YOUR_KEY

Then in VisionCraft: Images -> Add images -> Folder, and pick the photo folder.
Photos set aside with --holdout go to a separate "<folder>-holdout" folder next to it
(and videos to "<folder>-videos"), because the Folder upload also takes subfolders.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import html
import json
import os
import random
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

OPENVERSE_API = "https://api.openverse.org/v1/images/"
WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php"
PEXELS_API = "https://api.pexels.com/v1/search"
PEXELS_VIDEO_API = "https://api.pexels.com/videos/search"

# Wikimedia asks every client to identify itself with a contact.
USER_AGENT = "VisionCraft-test-images/1.0 (https://github.com/divensiyal/visioncraft)"
MIN_SIDE = 320  # smaller pictures are mostly icons and thumbnails
MAX_BYTES = 15 * 1024 * 1024  # VisionCraft's upload limit
OPENVERSE_MAX = 240  # anonymous Openverse requests see at most 240 results per search term


@dataclass
class Candidate:
    url: str
    source: str
    title: str = ""
    creator: str = ""
    license: str = ""
    page: str = ""
    fallback_url: str = ""  # tried when ``url`` fails (e.g. a smaller copy)


# ------------------------------------------------------------------------ http helpers
def http_get(
    url: str, headers: dict | None = None, timeout: int = 30, max_bytes: int | None = None, tries: int = 3
) -> bytes:
    """GET with a polite user agent, retries on rate limits and flaky servers."""
    hdrs = {"User-Agent": USER_AGENT, **(headers or {})}
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=hdrs), timeout=timeout) as r:
                if max_bytes is not None and int(r.headers.get("Content-Length") or 0) > max_bytes:
                    raise ValueError("file too large")
                # read() with no size, never read(-1): before Python 3.12, read(-1) on a chunked reply
                # keeps the chunk markers in the data and corrupts JSON (seen with Anaconda on Windows).
                data = r.read(max_bytes + 1) if max_bytes is not None else r.read()
                if max_bytes is not None and len(data) > max_bytes:
                    raise ValueError("file too large")
                return data
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504) and attempt < tries - 1:
                wait = e.headers.get("Retry-After") if e.headers else None
                time.sleep(min(float(wait), 60) if wait and wait.isdigit() else 2 * (attempt + 1))
                continue
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt < tries - 1:
                time.sleep(2 * (attempt + 1))
                continue
            raise
    raise RuntimeError("unreachable")


def get_json(url: str, headers: dict | None = None) -> dict:
    return json.loads(http_get(url, headers=headers).decode("utf-8"))


def image_kind(data: bytes) -> str | None:
    """File extension for JPEG/PNG/WebP data, None for anything else (HTML error pages etc.)."""
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def strip_html(s: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()


# ------------------------------------------------------------------------------ sources
def openverse(query: str, commercial: bool = False) -> Iterator[Candidate]:
    page_size = 20  # the most anonymous requests may ask for
    for page in range(1, OPENVERSE_MAX // page_size + 1):
        params = {"q": query, "page": page, "page_size": page_size}
        if commercial:
            params["license_type"] = "commercial"
        try:
            data = get_json(f"{OPENVERSE_API}?{urllib.parse.urlencode(params)}")
        except urllib.error.HTTPError as e:
            if e.code in (400, 401):  # past the anonymous page limit
                return
            raise
        for r in data.get("results", []):
            if (r.get("width") or MIN_SIDE) < MIN_SIDE or (r.get("height") or MIN_SIDE) < MIN_SIDE:
                continue
            lic = f"CC {r.get('license', '').upper()} {r.get('license_version', '')}".strip()
            yield Candidate(
                url=r["url"],
                fallback_url=r.get("thumbnail") or "",
                source="openverse",
                title=r.get("title") or "",
                creator=r.get("creator") or "",
                license=lic if r.get("license") not in ("cc0", "pdm") else r["license"].upper(),
                page=r.get("foreign_landing_url") or "",
            )
        if page >= (data.get("page_count") or 0):
            return


def wikimedia(query: str, commercial: bool = False) -> Iterator[Candidate]:
    offset: int | None = 0
    while offset is not None and offset < 2000:
        params = {
            "action": "query",
            "format": "json",
            "formatversion": 2,
            "generator": "search",
            "gsrsearch": f"filetype:bitmap {query}",
            "gsrnamespace": 6,
            "gsrlimit": 50,
            "gsroffset": offset,
            "prop": "imageinfo",
            "iiprop": "url|mime|size|extmetadata",
            "iiurlwidth": 1280,
            "iiextmetadatafilter": "LicenseShortName|Artist",
        }
        data = None
        for attempt in range(4):
            data = get_json(f"{WIKIMEDIA_API}?{urllib.parse.urlencode(params)}")
            if data.get("error", {}).get("code") == "cirrussearch-too-busy-error":
                time.sleep(3 * (attempt + 1))  # search is briefly overloaded now and then
                continue
            break
        if not data or "error" in data:
            return
        for p in data.get("query", {}).get("pages", []):
            info = (p.get("imageinfo") or [{}])[0]
            if info.get("mime") not in ("image/jpeg", "image/png", "image/webp"):
                continue
            if min(info.get("width", 0), info.get("height", 0)) < MIN_SIDE:
                continue
            meta = info.get("extmetadata", {})
            lic = strip_html(meta.get("LicenseShortName", {}).get("value", ""))
            if commercial and "NC" in lic.upper():
                continue
            yield Candidate(
                url=info.get("thumburl") or info.get("url", ""),
                fallback_url=info.get("url", ""),
                source="wikimedia",
                title=p.get("title", "").removeprefix("File:"),
                creator=strip_html(meta.get("Artist", {}).get("value", "")),
                license=lic,
                page=info.get("descriptionurl", ""),
            )
        offset = data.get("continue", {}).get("gsroffset")


def pexels(query: str, key: str) -> Iterator[Candidate]:
    page = 1
    while True:
        data = get_json(
            f"{PEXELS_API}?{urllib.parse.urlencode({'query': query, 'per_page': 80, 'page': page})}",
            headers={"Authorization": key},
        )
        for p in data.get("photos", []):
            src = p.get("src", {})
            yield Candidate(
                url=src.get("large2x") or src.get("original", ""),
                fallback_url=src.get("large", ""),
                source="pexels",
                title=p.get("alt") or "",
                creator=p.get("photographer") or "",
                license="Pexels License",
                page=p.get("url") or "",
            )
        if not data.get("next_page"):
            return
        page += 1


def pexels_videos(query: str, key: str, n: int) -> list[Candidate]:
    """Short clips (preferably under a minute), in a size close to 1280 px wide."""
    data = get_json(
        f"{PEXELS_VIDEO_API}?{urllib.parse.urlencode({'query': query, 'per_page': 30})}",
        headers={"Authorization": key},
    )
    out = []
    for v in sorted(data.get("videos", []), key=lambda v: (v.get("duration", 999) > 60, v.get("duration", 999))):
        files = [
            f for f in v.get("video_files", []) if f.get("file_type") == "video/mp4" and (f.get("width") or 0) <= 1920
        ]
        if not files:
            continue
        best = min(files, key=lambda f: abs((f.get("width") or 0) - 1280))
        out.append(
            Candidate(
                url=best["link"],
                source="pexels",
                creator=v.get("user", {}).get("name", ""),
                license="Pexels License",
                page=v.get("url", ""),
            )
        )
        if len(out) >= n:
            break
    return out


# ----------------------------------------------------------------------------- download
class Downloader:
    def __init__(self, out: Path, target: int, workers: int):
        self.out = out
        self.target = target
        self.workers = workers
        self.saved: list[tuple[Path, Candidate]] = []
        self.seen_urls: set[str] = set()
        self.seen_hashes: set[str] = set()
        self.lock = threading.Lock()
        self.failed = 0

    def done(self) -> bool:
        return len(self.saved) >= self.target

    def _fetch_one(self, c: Candidate) -> None:
        if self.done():
            return
        for url in (c.url, c.fallback_url):
            if not url:
                continue
            try:
                data = http_get(url, max_bytes=MAX_BYTES, tries=2)
            except Exception:  # noqa: BLE001 - any failure just means "try the next one"
                continue
            kind = image_kind(data)
            if kind is None or len(data) < 8_000:
                continue
            digest = hashlib.sha1(data).hexdigest()
            with self.lock:
                if digest in self.seen_hashes or self.done():
                    return
                self.seen_hashes.add(digest)
                # the hash keeps names unique, so running again never overwrites earlier photos
                path = self.out / f"{len(self.saved) + 1:04d}_{c.source}_{digest[:8]}.{kind}"
                path.write_bytes(data)
                self.saved.append((path, c))
                n = len(self.saved)
            if n % 10 == 0 or n == self.target:
                print(f"  {n}/{self.target} photos", flush=True)
            return
        with self.lock:
            self.failed += 1

    def take(self, candidates: Iterator[Candidate]) -> None:
        """Download from ``candidates`` until the target is reached or they run out."""
        with ThreadPoolExecutor(self.workers) as pool:
            batch: list[Candidate] = []
            for c in candidates:
                if self.done():
                    break
                if c.url in self.seen_urls:
                    continue
                self.seen_urls.add(c.url)
                batch.append(c)
                # ask for a few more than needed, since some downloads fail
                if len(batch) >= max(self.workers, int((self.target - len(self.saved)) * 1.3)):
                    list(pool.map(self._fetch_one, batch))
                    batch = []
            if batch and not self.done():
                list(pool.map(self._fetch_one, batch))


def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40] or "photos"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Download openly licensed photos to test a VisionCraft detector.")
    ap.add_argument("queries", nargs="+", help='what to search for, e.g. "soccer ball" (several terms add variety)')
    ap.add_argument("--count", type=int, default=200, help="how many photos to download (default 200)")
    ap.add_argument("--out", type=Path, help="folder to save into (default: test_images/<first search term>)")
    ap.add_argument(
        "--source",
        choices=["auto", "openverse", "wikimedia", "pexels"],
        default="auto",
        help="auto = Pexels if you have a key, then Openverse, then Wikimedia",
    )
    ap.add_argument(
        "--holdout",
        type=int,
        default=0,
        help="move this many photos to a separate <out>-holdout folder, to test the trained model on photos it never saw",
    )
    ap.add_argument(
        "--videos", type=int, default=0, help="also download this many short video clips (Pexels key needed)"
    )
    ap.add_argument(
        "--pexels-key",
        default=os.environ.get("PEXELS_API_KEY", ""),
        help="free key from pexels.com/api (or set PEXELS_API_KEY)",
    )
    ap.add_argument("--commercial", action="store_true", help="only licences that allow commercial use")
    ap.add_argument("--workers", type=int, default=4, help="parallel downloads (default 4; please be polite)")
    ap.add_argument("--seed", type=int, default=0, help="random seed for picking the holdout photos")
    a = ap.parse_args(argv)
    if not 1 <= a.count <= 2000:
        ap.error("--count must be between 1 and 2000")
    if a.holdout < 0 or a.holdout >= a.count:
        ap.error("--holdout must be smaller than --count")
    if (a.source == "pexels" or a.videos) and not a.pexels_key:
        ap.error("Pexels needs a free API key: get one at https://www.pexels.com/api/ and pass --pexels-key KEY")
    a.out = a.out or Path("test_images") / slug(a.queries[0])
    return a


def main(argv: list[str] | None = None) -> int:
    a = parse_args(argv)
    a.out.mkdir(parents=True, exist_ok=True)
    if any(a.out.iterdir()):
        print(f"Note: {a.out} is not empty; new files are added next to the old ones.")

    if a.source == "auto":
        sources = (["pexels"] if a.pexels_key else []) + ["openverse", "wikimedia"]
    else:
        sources = [a.source]

    dl = Downloader(a.out, a.count, max(1, min(a.workers, 8)))
    print(f"Downloading {a.count} photos of {', '.join(repr(q) for q in a.queries)} into {a.out}/")
    for src in sources:
        for q in a.queries:
            if dl.done():
                break
            print(f"- {src}: {q!r}")
            try:
                if src == "openverse":
                    dl.take(openverse(q, a.commercial))
                elif src == "wikimedia":
                    dl.take(wikimedia(q, a.commercial))
                else:
                    dl.take(pexels(q, a.pexels_key))
            except (urllib.error.URLError, ValueError, KeyError) as e:
                print(f"  {src} stopped early: {e}")

    videos: list[tuple[Path, Candidate]] = []
    if a.videos:
        vdir = a.out.parent / f"{a.out.name}-videos"
        vdir.mkdir(exist_ok=True)
        print(f"- pexels videos: {a.queries[0]!r}")
        for i, c in enumerate(pexels_videos(a.queries[0], a.pexels_key, a.videos), 1):
            try:
                path = vdir / f"clip_{i:02d}.mp4"
                path.write_bytes(http_get(c.url, timeout=120, max_bytes=200 * 1024 * 1024))
                videos.append((path, c))
                print(f"  saved {path.name}")
            except Exception as e:  # noqa: BLE001
                print(f"  skipped a clip: {e}")

    saved = dl.saved
    held: set[Path] = set()
    if a.holdout and len(saved) > a.holdout:
        hdir = a.out.parent / f"{a.out.name}-holdout"
        hdir.mkdir(exist_ok=True)
        picks = random.Random(a.seed).sample(range(len(saved)), a.holdout)
        for i in picks:
            path, c = saved[i]
            new = hdir / path.name
            shutil.move(str(path), new)
            saved[i] = (new, c)
            held.add(new)

    with open(a.out / "credits.csv", "w", newline="", encoding="utf-8-sig") as f:  # -sig: Excel shows accents right
        w = csv.writer(f)
        w.writerow(["file", "source", "title", "creator", "license", "page"])
        for path, c in saved + videos:
            w.writerow([path.relative_to(a.out.parent).as_posix(), c.source, c.title, c.creator, c.license, c.page])

    print()
    print(f"Done: {len(saved) - len(held)} photos for training in {a.out}")
    if held:
        print(f"      {len(held)} photos set aside for testing in {a.out.parent / (a.out.name + '-holdout')}")
    if videos:
        print(f"      {len(videos)} video clips in {a.out.parent / (a.out.name + '-videos')}")
    if len(saved) < a.count:
        print(f"Only found {len(saved)} usable photos. Add more search terms, or use --source pexels with a free key.")
    print("Licences and authors are listed in credits.csv.")
    print(f"Next: in VisionCraft open your detector -> Images -> Add images -> Folder, and pick {a.out}")
    return 0 if saved else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nStopped.")
        sys.exit(130)

"""Free photos from the web, for trying VisionCraft before you have photos of your own.

Wikimedia Commons comes first: it needs no key and allows plenty of requests. Openverse
comes next. Anonymous callers get 20 results a page and at most 240 per search term, and
it answers "429 Too Many Requests" when asked too often.

The search is cut into pages and moves along with a cursor ("wikimedia:50",
"openverse:3"). Each API call then finishes in seconds, and the page in the browser can
show progress and stop at any time.
"""

from __future__ import annotations

import html
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php"
OPENVERSE_API = "https://api.openverse.org/v1/images/"
# Wikimedia asks every client to name itself and give a way to get in touch.
USER_AGENT = "VisionCraft/0.2 (https://github.com/divensiyal/visioncraft)"
MIN_SIDE = 320  # smaller pictures are mostly icons and logos
MIN_BYTES = 8_000  # anything smaller is an error page or a tiny graphic
WIKIMEDIA_PAGE = 25  # = photos added per call, so no search result is thrown away
WIKIMEDIA_MAX = 1000  # deep search results stop being about the search term
OPENVERSE_PAGE = 20  # the most an anonymous caller may ask for
OPENVERSE_PAGES = 12  # 12 x 20 = the 240 results anonymous callers can see
DOWNLOAD_WORKERS = 8
SOURCE_NAMES = {"wikimedia": "Wikimedia Commons", "openverse": "Openverse"}


@dataclass
class WebPhoto:
    url: str
    source: str
    title: str = ""
    creator: str = ""
    license: str = ""
    page: str = ""
    fallback_url: str = ""  # tried when ``url`` fails (e.g. the full-size original)

    def credit(self) -> dict:
        return {"title": self.title, "creator": self.creator, "license": self.license, "page": self.page}


def _get(url: str, max_bytes: int | None = None, timeout: int = 20) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        if max_bytes is not None and int(r.headers.get("Content-Length") or 0) > max_bytes:
            raise ValueError("file too large")
        # read() with no size, never read(-1): older Pythons keep chunk markers with read(-1)
        data = r.read(max_bytes + 1) if max_bytes is not None else r.read()
    if max_bytes is not None and len(data) > max_bytes:
        raise ValueError("file too large")
    return data


def _json(url: str) -> dict:
    return json.loads(_get(url).decode("utf-8"))


def _text(s: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()


def _wikimedia(query: str, offset: int) -> tuple[list[WebPhoto], bool]:
    params = {
        "action": "query",
        "format": "json",
        "formatversion": 2,
        "generator": "search",
        "gsrsearch": f"filetype:bitmap {query}",
        "gsrnamespace": 6,  # files
        "gsrlimit": WIKIMEDIA_PAGE,
        "gsroffset": offset,
        "prop": "imageinfo",
        "iiprop": "url|mime|size|extmetadata",
        "iiurlwidth": 1280,  # one of Wikimedia's standard thumbnail sizes
        "iiextmetadatafilter": "LicenseShortName|Artist",
    }
    data: dict = {}
    for attempt in range(3):
        data = _json(f"{WIKIMEDIA_API}?{urllib.parse.urlencode(params)}")
        if data.get("error", {}).get("code") != "cirrussearch-too-busy-error":
            break
        time.sleep(2 * (attempt + 1))  # search is briefly overloaded now and then
    if "error" in data:
        raise RuntimeError(data["error"].get("info") or "Wikimedia search failed")
    # Pages come back in no particular order; "index" is the search rank.
    pages = sorted(data.get("query", {}).get("pages", []), key=lambda p: p.get("index", 0))
    out = []
    for p in pages:
        info = (p.get("imageinfo") or [{}])[0]
        if info.get("mime") not in ("image/jpeg", "image/png", "image/webp"):
            continue
        if min(info.get("width", 0), info.get("height", 0)) < MIN_SIDE:
            continue
        meta = info.get("extmetadata", {})
        out.append(
            WebPhoto(
                url=info.get("thumburl") or info.get("url", ""),
                fallback_url=info.get("url", ""),
                source="wikimedia",
                title=p.get("title", "").removeprefix("File:"),
                creator=_text(meta.get("Artist", {}).get("value", "")),
                license=_text(meta.get("LicenseShortName", {}).get("value", "")),
                page=info.get("descriptionurl", ""),
            )
        )
    more = "continue" in data and offset + WIKIMEDIA_PAGE < WIKIMEDIA_MAX
    return out, more


def _openverse(query: str, page: int) -> tuple[list[WebPhoto], bool]:
    params = {"q": query, "page": page, "page_size": OPENVERSE_PAGE}
    try:
        data = _json(f"{OPENVERSE_API}?{urllib.parse.urlencode(params)}")
    except urllib.error.HTTPError as e:
        if e.code in (400, 401):  # past the pages anonymous callers may see
            return [], False
        raise
    out = []
    for r in data.get("results", []):
        if (r.get("width") or MIN_SIDE) < MIN_SIDE or (r.get("height") or MIN_SIDE) < MIN_SIDE:
            continue
        lic = r.get("license", "")
        out.append(
            WebPhoto(
                url=r.get("url", ""),
                fallback_url=r.get("thumbnail") or "",
                source="openverse",
                title=r.get("title") or "",
                creator=r.get("creator") or "",
                license=lic.upper()
                if lic in ("cc0", "pdm")
                else f"CC {lic.upper()} {r.get('license_version', '')}".strip(),
                page=r.get("foreign_landing_url") or "",
            )
        )
    more = page < min(OPENVERSE_PAGES, data.get("page_count") or 0)
    return out, more


def parse_cursor(cursor: str | None) -> tuple[str, int]:
    source, _, pos = (cursor or "wikimedia:0").partition(":")
    if source not in SOURCE_NAMES or not pos.isdigit():
        raise ValueError(f"bad cursor {cursor!r}")
    return source, int(pos)


def next_source(source: str) -> str | None:
    """Where to carry on when ``source`` has nothing more (or isn't answering)."""
    return "openverse:1" if source == "wikimedia" else None


def search(query: str, cursor: str | None) -> tuple[list[WebPhoto], str | None]:
    """One page of results, and the cursor for the next page (None when nothing is left)."""
    source, pos = parse_cursor(cursor)
    if source == "wikimedia":
        photos, more = _wikimedia(query, pos)
        return photos, (f"wikimedia:{pos + WIKIMEDIA_PAGE}" if more else next_source(source))
    photos, more = _openverse(query, max(pos, 1))
    return photos, (f"openverse:{max(pos, 1) + 1}" if more else None)


def _looks_like_photo(data: bytes) -> bool:
    is_jpeg = data[:3] == b"\xff\xd8\xff"
    is_png = data[:8] == b"\x89PNG\r\n\x1a\n"
    is_webp = data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return len(data) >= MIN_BYTES and (is_jpeg or is_png or is_webp)


def download(photo: WebPhoto, max_bytes: int) -> bytes | None:
    for url in (photo.url, photo.fallback_url):
        if not url:
            continue
        try:
            data = _get(url, max_bytes=max_bytes)
        except Exception:  # noqa: BLE001 - any failure just means "try the next copy"
            continue
        if _looks_like_photo(data):
            return data
    return None


def download_all(photos: list[WebPhoto], max_bytes: int) -> list[tuple[WebPhoto, bytes]]:
    """Download in parallel and keep the search order. Failed photos are left out."""
    with ThreadPoolExecutor(DOWNLOAD_WORKERS) as pool:
        datas = list(pool.map(lambda p: download(p, max_bytes), photos))
    return [(p, d) for p, d in zip(photos, datas, strict=True) if d is not None]

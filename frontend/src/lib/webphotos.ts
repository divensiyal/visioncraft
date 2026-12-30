// Free photos from Wikimedia Commons, then Openverse, found and downloaded by the browser.
//
// This runs on the visitor's own connection on purpose. Both sites limit how much one
// address may ask for, and a server on shared hosting is refused outright.

const WIKIMEDIA = "https://commons.wikimedia.org/w/api.php";
const OPENVERSE = "https://api.openverse.org/v1/images/";
const MIN_SIDE = 320; // smaller pictures are mostly icons and logos
const MIN_BYTES = 8_000; // anything smaller is an error page or a tiny graphic
const WIKIMEDIA_PAGE = 50;
const WIKIMEDIA_MAX = 1000; // deep search results stop being about the search term
const OPENVERSE_PAGE = 20; // the most an anonymous visitor may ask for
const OPENVERSE_PAGES = 12;
const DOWNLOADS = 4; // at once; more gets refused

export interface WebPhoto {
  url: string;
  fallback: string; // tried when url fails
  title: string;
}

export interface PhotoPage {
  source: string;
  photos: WebPhoto[];
  /** set when the site refused or failed; the search carries on with the next site */
  problem?: string;
}

async function getJson(url: string, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { signal });
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && attempt < 2) {
      await new Promise((done) => setTimeout(done, 1500 * (attempt + 1)));
      continue;
    }
    throw new Error(r.status === 429 ? "is busy" : `answered with an error (${r.status})`);
  }
}

interface WikimediaPage {
  title?: string;
  index?: number;
  imageinfo?: { mime?: string; width?: number; height?: number; url?: string; thumburl?: string }[];
}

async function* wikimedia(query: string, signal: AbortSignal): AsyncGenerator<WebPhoto[]> {
  for (let offset = 0; offset < WIKIMEDIA_MAX; offset += WIKIMEDIA_PAGE) {
    const params = new URLSearchParams({
      origin: "*", // lets a web page read the answer
      action: "query",
      format: "json",
      formatversion: "2",
      generator: "search",
      gsrsearch: `filetype:bitmap ${query}`,
      gsrnamespace: "6",
      gsrlimit: String(WIKIMEDIA_PAGE),
      gsroffset: String(offset),
      prop: "imageinfo",
      iiprop: "url|mime|size",
      iiurlwidth: "1280", // one of Wikimedia's standard sizes
    });
    const data = await getJson(`${WIKIMEDIA}?${params}`, signal);
    if (data.error) throw new Error("couldn’t search right now");
    const pages: WikimediaPage[] = data.query?.pages ?? [];
    pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)); // "index" is the search rank
    yield pages.flatMap((p) => {
      const i = p.imageinfo?.[0];
      if (!i?.url || !["image/jpeg", "image/png", "image/webp"].includes(i.mime ?? "")) return [];
      if (Math.min(i.width ?? 0, i.height ?? 0) < MIN_SIDE) return [];
      return [{ url: i.thumburl ?? i.url, fallback: i.url, title: (p.title ?? "photo").replace(/^File:/, "") }];
    });
    if (!data.continue) return;
  }
}

async function* openverse(query: string, signal: AbortSignal): AsyncGenerator<WebPhoto[]> {
  for (let page = 1; page <= OPENVERSE_PAGES; page++) {
    const params = new URLSearchParams({ q: query, page: String(page), page_size: String(OPENVERSE_PAGE) });
    const data = await getJson(`${OPENVERSE}?${params}`, signal);
    const results: { url: string; thumbnail?: string; title?: string; width?: number; height?: number }[] = data.results ?? [];
    yield results
      .filter((r) => (r.width ?? MIN_SIDE) >= MIN_SIDE && (r.height ?? MIN_SIDE) >= MIN_SIDE)
      .map((r) => ({ url: r.url, fallback: r.thumbnail ?? "", title: r.title || "photo" }));
    if (page >= (data.page_count ?? 0)) return;
  }
}

/** Search results page by page, moving on to the next site when one runs out or fails. */
export async function* searchPhotos(query: string, signal: AbortSignal): AsyncGenerator<PhotoPage> {
  for (const [source, search] of [
    ["Wikimedia Commons", wikimedia],
    ["Openverse", openverse],
  ] as const) {
    try {
      for await (const photos of search(query, signal)) yield { source, photos };
    } catch (e) {
      if (signal.aborted) return;
      const why = e instanceof TypeError ? "couldn’t be reached" : (e as Error).message;
      yield { source, photos: [], problem: `${source} ${why}, so it was skipped.` };
    }
  }
}

async function download(p: WebPhoto, signal: AbortSignal): Promise<File | null> {
  for (const url of [p.url, p.fallback]) {
    if (!url) continue;
    try {
      const r = await fetch(url, { signal });
      if (!r.ok) continue;
      const blob = await r.blob();
      if (blob.size < MIN_BYTES || !blob.type.startsWith("image/")) continue;
      return new File([blob], p.title.slice(0, 200), { type: blob.type });
    } catch {
      if (signal.aborted) return null; // otherwise: try the other address
    }
  }
  return null;
}

/** Download a few at a time, keeping the search order and leaving out the ones that fail. */
export async function downloadPhotos(photos: WebPhoto[], signal: AbortSignal): Promise<File[]> {
  const out: (File | null)[] = new Array(photos.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < photos.length && !signal.aborted) {
      const i = next++;
      out[i] = await download(photos[i], signal);
    }
  };
  await Promise.all(Array.from({ length: DOWNLOADS }, worker));
  return out.filter((f) => f !== null);
}

// Web pictures (migration 133, ): the pictures of a WEB source are chosen by the Creator (attach_web_img_reference) and checked BEFORE they are accepted:
//   1. the source is a registered qr source of kind web; its address is the page;
//   2. the page is fetched NOW (allowlisted https, public addresses at every hop): a page that cannot be reached refuses the attach (connectivity at the time of attaching);
//   3. the address given must name a picture the page itself holds, in any of the places pages put pictures (img src, srcset, lazy data-src / data-srcset, picture
//      source srcset, noscript img, og:image, link rel=image_src), resolved against the page address (and its <base href>);
//   4. the picture is fetched and checked (fetchWebPicture: bytes match the type, size and pixel caps);
//   5. duplicate content is refused: the same bytes (sha256) already attached to this source, or twice in one call (srcset variants and repeated URLs of one picture).
// A page puts 13 <img> on the median mobile page and 56 at the 90th percentile (Web Almanac 2024, Media): at most 20 per call and 60 per source.
import fs from "node:fs";
import path from "node:path";
import { UserError } from "../util/errors.js";
import { fetchAllowed, fetchWebPicture, MEDIA_EXT, realFetcher, WEB_LIMITS, type Fetcher, type Media } from "./human-images.js";
import type { Store } from "./store.js";

export const WEB_PICTURE_LIMITS = { perCall: 20, perSource: 60, pageBytes: 5 * 1024 * 1024 };
export type FoundAs = "img-src" | "img-srcset" | "img-data-src" | "img-data-srcset" | "picture-source" | "noscript-img" | "og-image" | "link-image-src";
export interface PageImage { url: string; found_as: FoundAs; alt: string }
export interface WebPictureRow { id: number; source_doc: string; page_url: string; img_address: string; found_as: string; fetched_url: string; alt: string; snapshot: string; media_type: string; sha256: string; bytes: number; width: number; height: number; added_by: string; fetched_at: string }

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string): string => s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {}, body = tag.replace(/^<\s*[a-z0-9-]+/i, "").replace(/\/?>$/, "");
  for (const m of body.matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g)) { const k = m[1]!.toLowerCase(); if (!(k in out)) out[k] = decode(m[2] ?? m[3] ?? m[4] ?? ""); }
  return out;
}
/** The URLs of a srcset (each candidate is a URL, then an optional width or density descriptor). */
export function srcsetUrls(v: string): string[] {
  const out: string[] = []; let rest = v.trim();
  while (rest) {
    const m = /^(\S+?)(,?)(\s|$)/.exec(rest); if (!m) break;
    let url = m[1]!; rest = rest.slice(m[0].length).trimStart();
    if (!m[2]) { const d = /^[^,]*,?/.exec(rest)!; rest = rest.slice(d[0].length).trimStart(); }   // skip the descriptor up to the next comma
    url = url.replace(/,+$/, ""); if (url) out.push(url);
  }
  return out;
}

/** Every picture a page's HTML names, resolved to absolute https addresses (data: and non-https addresses are left out), in page order, without repeats. */
/** The address relative URLs of a page resolve against: its <base href>, else the page itself. */
export function pageBase(html: string, pageUrl: string): string {
  const b = /<base\b[^>]*>/i.exec(html); const h = b ? attrs(b[0]).href : "";
  try { return h ? new URL(h, pageUrl).toString() : pageUrl; } catch { return pageUrl; }
}
export function pageImages(html: string, pageUrl: string): PageImage[] {
  const base = pageBase(html, pageUrl);
  const out: PageImage[] = [], seen = new Set<string>();
  const add = (raw: string | undefined, found_as: FoundAs, alt = "") => {
    if (!raw || /^\s*data:/i.test(raw)) return;
    let u: URL; try { u = new URL(raw.trim(), base); } catch { return; }
    if (u.protocol !== "https:") return; u.hash = "";
    const key = u.toString(); if (seen.has(key)) return; seen.add(key); out.push({ url: key, found_as, alt: alt.trim().slice(0, 1000) });
  };
  const scan = (h: string, inNoscript: boolean) => {
    for (const m of h.matchAll(/<(img|source|meta|link)\b[^>]*>/gi)) {
      const t = m[1]!.toLowerCase(), a = attrs(m[0]);
      if (t === "img") {
        add(a.src, inNoscript ? "noscript-img" : "img-src", a.alt); for (const u of srcsetUrls(a.srcset ?? "")) add(u, "img-srcset", a.alt);
        add(a["data-src"] ?? a["data-lazy-src"] ?? a["data-original"], "img-data-src", a.alt); for (const u of srcsetUrls(a["data-srcset"] ?? "")) add(u, "img-data-srcset", a.alt);
      } else if (t === "source") { for (const u of srcsetUrls(a.srcset ?? a["data-srcset"] ?? "")) add(u, "picture-source"); }
      else if (t === "meta" && /^(og:image|og:image:url|og:image:secure_url)$/i.test(a.property ?? a.name ?? "")) add(a.content, "og-image");
      else if (t === "link" && /(^|\s)image_src(\s|$)/i.test(a.rel ?? "")) add(a.href, "link-image-src");
    }
  };
  const noscripts = [...html.matchAll(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)];
  scan(html.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " "), false);
  for (const n of noscripts) scan(decode(n[1]!), true);   // some pages escape the noscript markup
  return out;
}

export class WebPictureStore {
  constructor(private readonly s: Store) {}
  private get db() { return this.s.db; }
  private get pid() { return this.s.projectId; }

  forSource(doc: string): WebPictureRow[] {
    return this.db.prepare("SELECT * FROM web_picture WHERE project_id = ? AND source_doc = ? ORDER BY id").all(this.pid, doc) as WebPictureRow[];
  }
  get(id: number): WebPictureRow | undefined { return this.db.prepare("SELECT * FROM web_picture WHERE project_id = ? AND id = ?").get(this.pid, id) as WebPictureRow | undefined; }

  /** Attach pictures of a web page to its source: all checked first, then all written, or nothing (one refusal names every address that failed and why). */
  async attach(source: { doc: string; kind: string; address: string }, addresses: string[], who: string, f: Fetcher = realFetcher, now = () => new Date().toISOString()): Promise<WebPictureRow[]> {
    if (source.kind !== "web") throw new UserError(`${source.doc} is a ${source.kind} source: only a web source takes chosen pictures (prompt and interview pictures are derived from the transcript, nobody picks them)`);
    const list = addresses.map((x) => String(x ?? "").trim()).filter(Boolean);
    if (!list.length) throw new UserError("img_addresses is empty: name at least one picture of the page");
    if (list.length > WEB_PICTURE_LIMITS.perCall) throw new UserError(`at most ${WEB_PICTURE_LIMITS.perCall} pictures per call`);
    const have = this.forSource(source.doc);
    if (have.length + list.length > WEB_PICTURE_LIMITS.perSource) throw new UserError(`a web source holds at most ${WEB_PICTURE_LIMITS.perSource} pictures; ${source.doc} has ${have.length}`);
    // 2. the page, now
    const page = await fetchAllowed(source.address, f, { maxBytes: WEB_PICTURE_LIMITS.pageBytes, timeoutMs: WEB_LIMITS.timeoutMs, maxRedirects: WEB_LIMITS.maxRedirects }, "text/html,application/xhtml+xml");
    if (!/^(text\/html|application\/xhtml\+xml)$/.test(page.ct)) throw new UserError(`the page ${source.address} answered ${page.ct || "no Content-Type"}, not HTML, so its pictures cannot be listed`);
    const html = page.bytes.toString("utf8"), base = pageBase(html, page.url), inventory = pageImages(html, page.url), byUrl = new Map(inventory.map((i) => [i.url, i]));
    // 3 to 5, every address; nothing is written unless all pass
    const shas = new Map(have.map((h) => [h.sha256, `already attached as ${h.img_address}`])), errors: string[] = [], ok: { address: string; img: PageImage; pic: Awaited<ReturnType<typeof fetchWebPicture>>; at: string }[] = [];
    for (const address of list) {
      // written as on the page, so resolved the way the page resolves it (against its <base href>)
      let resolved: string; try { const u = new URL(address, base); u.hash = ""; resolved = u.toString(); } catch { errors.push(`${address}: not an address`); continue; }
      const img = byUrl.get(resolved);
      if (!img) { errors.push(`${address}: the page (fetched now from ${page.url}) names no such picture; it names ${inventory.length} (first: ${inventory.slice(0, 5).map((i) => i.url).join(", ") || "none"})`); continue; }
      try {
        const pic = await fetchWebPicture(img.url, f);
        const dup = shas.get(pic.sha256); if (dup) { errors.push(`${address}: the same picture (sha256 ${pic.sha256.slice(0, 12)}) is ${dup}`); continue; }
        shas.set(pic.sha256, `given twice in this call (${address})`); ok.push({ address, img, pic, at: now() });
      } catch (e) { errors.push(`${address}: ${(e as Error).message}`); }
    }
    if (errors.length) throw new UserError(`nothing was attached; ${errors.length} of ${list.length} refused:\n${errors.map((e) => `  ${e}`).join("\n")}`);
    const dir = path.join(this.s.dir, "web-pictures"); fs.mkdirSync(dir, { recursive: true });
    const ins = this.db.prepare("INSERT INTO web_picture (project_id, source_doc, page_url, img_address, found_as, fetched_url, alt, snapshot, media_type, sha256, bytes, width, height, added_by, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const ids: number[] = [];
    for (const o of ok) { const file = path.join(dir, `${o.pic.sha256}.${MEDIA_EXT[o.pic.media_type as Media]}`); if (!fs.existsSync(file)) fs.writeFileSync(file, o.pic.bytes, { mode: 0o444 }); }
    this.db.transaction(() => { for (const o of ok) ids.push(Number(ins.run(this.pid, source.doc, page.url, o.address, o.img.found_as, o.pic.url, o.img.alt, path.join(dir, `${o.pic.sha256}.${MEDIA_EXT[o.pic.media_type as Media]}`), o.pic.media_type, o.pic.sha256, o.pic.bytes.length, o.pic.width, o.pic.height, who, o.at).lastInsertRowid)); })();
    return ids.map((id) => this.get(id)!);
  }
}

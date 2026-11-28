// Web pictures (migration 133, ): every place a page puts a picture is found and resolved; an attach is checked before anything is accepted (the page now,
// the address on the page, the picture's bytes, duplicate content), all or nothing; only a web source takes chosen pictures.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";
import type { Fetcher } from "./human-images.js";
import { pageImages, srcsetUrls, WebPictureStore } from "./web-pictures.js";

const PNG = (w: number, h: number, tag = 0) => { const b = Buffer.alloc(34); Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); b[33] = tag; return b; };
const PAGE = "https://img.example.org/article";
const HTML = `<html><head><base href="https://img.example.org/media/"><meta property="og:image" content="https://cdn.example.org/og.png"><link rel="image_src" href="/l.png"></head><body>
<img src="a.png" alt="the &amp; chart" srcset="a-1x.png 1x, a-2x.png 2x"><img data-src="lazy.png" src="data:image/gif;base64,R0lGOD" data-srcset="lazy-1.png 300w,lazy-2.png 600w">
<picture><source srcset="pic.webp 1x" type="image/webp"><img src="pic.png" alt='pic'></picture><img src="http://img.example.org/insecure.png">
<noscript><img src="nos.png"></noscript><img src="a.png#frag"></body></html>`;

describe("the pictures a page names", () => {
  it("srcset candidates, with and without descriptors", () => {
    expect(srcsetUrls("a.png 1x, b.png 2x")).toEqual(["a.png", "b.png"]); expect(srcsetUrls("a.png,b.png"), "HTML: a URL runs to the next whitespace, so no space means one URL").toEqual(["a.png,b.png"]); expect(srcsetUrls("a.png 1x,b.png 2x")).toEqual(["a.png", "b.png"]);
    expect(srcsetUrls("img.php?a=1,2 300w, c.png 600w")).toEqual(["img.php?a=1,2", "c.png"]); expect(srcsetUrls("")).toEqual([]);
  });
  it("img src, srcset, lazy data-src and data-srcset, picture source, noscript, og:image, link image_src; resolved against <base>; no data:, no http, no repeats", () => {
    const got = pageImages(HTML, PAGE).map((i) => [i.url, i.found_as]);
    expect(got).toEqual([
      ["https://cdn.example.org/og.png", "og-image"], ["https://img.example.org/l.png", "link-image-src"],
      ["https://img.example.org/media/a.png", "img-src"], ["https://img.example.org/media/a-1x.png", "img-srcset"], ["https://img.example.org/media/a-2x.png", "img-srcset"],
      ["https://img.example.org/media/lazy.png", "img-data-src"], ["https://img.example.org/media/lazy-1.png", "img-data-srcset"], ["https://img.example.org/media/lazy-2.png", "img-data-srcset"],
      ["https://img.example.org/media/pic.webp", "picture-source"], ["https://img.example.org/media/pic.png", "img-src"],
      ["https://img.example.org/media/nos.png", "noscript-img"],
    ]);
    expect(pageImages(HTML, PAGE).find((i) => i.url.endsWith("/a.png"))!.alt).toBe("the & chart");
  });
});

describe("attach: checked before anything is accepted", () => {
  const allow = process.env.ALLOWED_HOSTS_FILE, home = process.env.QR_MCP_HOME; let fx: Fixture, dir = "";
  beforeEach(() => { fx = freshProject("web-pictures"); dir = tempDir("allow"); process.env.QR_MCP_HOME = dir; process.env.ALLOWED_HOSTS_FILE = path.join(dir, "a.json"); fs.writeFileSync(process.env.ALLOWED_HOSTS_FILE, JSON.stringify(["img.example.org", "cdn.example.org"])); });
  afterEach(() => { if (allow === undefined) delete process.env.ALLOWED_HOSTS_FILE; else process.env.ALLOWED_HOSTS_FILE = allow; if (home === undefined) delete process.env.QR_MCP_HOME; else process.env.QR_MCP_HOME = home; fx.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); });
  const res = (body: Buffer | string, ct: string, status = 200) => new Response(status === 200 ? (typeof body === "string" ? body : new Uint8Array(body)) : null, { status, headers: { "content-type": ct } });
  const files: Record<string, () => Response> = {
    [PAGE]: () => res(HTML, "text/html; charset=utf-8"),
    "https://img.example.org/media/a.png": () => res(PNG(10, 10, 1), "image/png"), "https://img.example.org/media/a-1x.png": () => res(PNG(10, 10, 1), "image/png"),
    "https://img.example.org/media/a-2x.png": () => res(PNG(20, 20, 2), "image/png"), "https://img.example.org/media/pic.png": () => res(PNG(5, 5, 3), "image/png"),
    "https://img.example.org/media/lazy.png": () => res(Buffer.from("<svg/>"), "image/png"),
  };
  const fake = (pages = files, down = false): Fetcher => ({ resolve: async () => ["93.184.216.34"], get: async (u) => { if (down) throw new Error("connect ECONNREFUSED"); const p = pages[u]; if (!p) return res("", "text/plain", 404); return p(); } });
  const src = { doc: "web-art", kind: "web", address: PAGE };

  it("attaches pictures the page names (relative as written, or absolute), with how each was found, and keeps a snapshot", async () => {
    const rows = await new WebPictureStore(fx.store).attach(src, ["a.png", "https://img.example.org/media/a-2x.png"], "creator", fake());
    expect(rows.map((r) => [r.img_address, r.found_as, r.width])).toEqual([["a.png", "img-src", 10], ["https://img.example.org/media/a-2x.png", "img-srcset", 20]]);
    expect(fs.readFileSync(rows[0]!.snapshot).equals(PNG(10, 10, 1))).toBe(true); expect(rows[0]!.alt).toBe("the & chart");
  });
  it("refuses, all or nothing: an address the page does not name, a picture whose bytes lie, and the same content twice (srcset 1x is the same file as src)", async () => {
    const S = new WebPictureStore(fx.store);
    await expect(S.attach(src, ["pic.png", "nope.png"], "c", fake())).rejects.toThrow(/nothing was attached; 1 of 2 refused:[\s\S]*nope\.png: the page .* names no such picture/);
    expect(S.forSource("web-art")).toEqual([]);
    await expect(S.attach(src, ["lazy.png"], "c", fake())).rejects.toThrow(/bytes are not a served image/);
    await expect(S.attach(src, ["a.png", "a-1x.png"], "c", fake())).rejects.toThrow(/a-1x\.png: the same picture .* is given twice in this call/);
    await S.attach(src, ["a.png"], "c", fake());
    await expect(S.attach(src, ["a-1x.png"], "c", fake())).rejects.toThrow(/is already attached as a\.png/);
  });
  it("refuses when the page cannot be reached now, when it is not HTML, and for a source that is not a web page", async () => {
    const S = new WebPictureStore(fx.store);
    await expect(S.attach(src, ["a.png"], "c", fake(files, true))).rejects.toThrow(/could not be fetched now \(connect ECONNREFUSED\)/);
    await expect(S.attach(src, ["a.png"], "c", fake({ ...files, [PAGE]: () => res(PNG(1, 1), "image/png") }))).rejects.toThrow(/not HTML/);
    await expect(S.attach({ doc: "hp", kind: "human-prompt", address: "s/r" }, ["a.png"], "c", fake())).rejects.toThrow(/derived from the transcript/);
    await expect(S.attach({ ...src, address: "https://evil.example.com/p" }, ["a.png"], "c", fake())).rejects.toThrow(/allowlist/);
  });
  it("caps: 20 per call, 60 per source", async () => {
    await expect(new WebPictureStore(fx.store).attach(src, Array.from({ length: 21 }, (_, i) => `x${i}.png`), "c", fake())).rejects.toThrow(/at most 20/);
  });
});

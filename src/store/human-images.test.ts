// Pictures with a human context (migration 131, ): records found by uuid across read chunks, markers mapped to pictures inside one record, and web pictures
// fetched only from public allowlisted https addresses whose bytes confirm the type, within size and pixel caps.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "../test-helpers.js";
import { blockOfMarker, dimensions, fetchWebPicture, findRecord, findRecordFromEnd, humanPromptBlocks, markersOf, privateAddress, sniffImage, type Fetcher } from "./human-images.js";

const PNG = (w: number, h: number) => { const b = Buffer.alloc(33); Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const JPEG = (w: number, h: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08]), Buffer.from([h >> 8, h & 255, w >> 8, w & 255]), Buffer.alloc(12)]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([10, 0, 20, 0]), Buffer.alloc(8)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8X"), Buffer.alloc(8), Buffer.from([99, 0, 0, 49, 0, 0])]);

describe("sniffing and sizes (WHATWG image patterns; the header must give the size)", () => {
  it("each served type by its leading bytes; anything else is null", () => {
    expect(sniffImage(PNG(1, 1))).toBe("image/png"); expect(sniffImage(JPEG(1, 1))).toBe("image/jpeg"); expect(sniffImage(GIF)).toBe("image/gif"); expect(sniffImage(WEBP)).toBe("image/webp");
    for (const b of [Buffer.from("<svg xmlns=...>"), Buffer.from("RIFF0000WAVEfmt "), Buffer.from("GIF90a"), Buffer.alloc(0)]) expect(sniffImage(b)).toBeNull();
  });
  it("width and height from each header", () => {
    expect(dimensions(PNG(640, 480), "image/png")).toEqual({ w: 640, h: 480 }); expect(dimensions(JPEG(300, 200), "image/jpeg")).toEqual({ w: 300, h: 200 });
    expect(dimensions(GIF, "image/gif")).toEqual({ w: 10, h: 20 }); expect(dimensions(WEBP, "image/webp")).toEqual({ w: 100, h: 50 });
    expect(dimensions(Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg")).toBeNull();
  });
  it("private, loopback, link-local, CGNAT and multicast addresses are refused; public ones are not", () => {
    for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1"]) expect(privateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) expect(privateAddress(ip), ip).toBe(false);
  });
});

describe("markers inside one record", () => {
  const blocks = (text: string, n: number) => [{ type: "text", text }, ...Array.from({ length: n }, () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }))];
  it("the k-th distinct marker is the k-th picture; a repeated marker counts once", () => {
    expect(markersOf("a [Image #9] b [Image #2] c [Image #9]")).toEqual([9, 2]);
    expect(blockOfMarker(blocks("[Image #9] then [Image #2] and again [Image #9]", 2), 2)).toBe(1);
  });
  it("refuses a marker the prompt does not name, a mismatch of markers and pictures, and a tool result inside the prompt", () => {
    expect(() => blockOfMarker(blocks("[Image #1]", 1), 4)).toThrow(/no \[Image #4\]/);
    expect(() => blockOfMarker(blocks("[Image #1]", 2), 1)).toThrow(/cannot be told apart/);
    expect(() => blockOfMarker([{ type: "tool_result", content: "x" }, ...blocks("[Image #1]", 1)], 1)).toThrow(/tool result/);
  });
  it("human prompt blocks: a typed prompt and a queued side note pass; meta, sidechain, agent and tool records do not", () => {
    const o = { origin: { kind: "human" }, userType: "external" };
    expect(humanPromptBlocks({ type: "user", ...o, message: { content: "hi" } })).toEqual([{ type: "text", text: "hi" }]);
    expect(humanPromptBlocks({ type: "attachment", attachment: { type: "queued_command", origin: { kind: "human" }, commandMode: "prompt", prompt: [{ type: "text", text: "x" }] } })).toHaveLength(1);
    for (const d of [{ type: "user", ...o, isMeta: true, message: { content: "x" } }, { type: "user", ...o, isSidechain: true, message: { content: "x" } }, { type: "user", message: { content: "x" } },
      { type: "user", ...o, turnOrigin: "agent", message: { content: "x" } }, { type: "assistant", ...o, message: { content: "x" } }]) expect(humanPromptBlocks(d as never)).toBeNull();
  });
});

describe("findRecord: by uuid, with the right line, even across the 8 MB read boundary", () => {
  let dir = "", file = "";
  beforeEach(() => { dir = tempDir("find-record"); file = path.join(dir, "t.jsonl"); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  it("finds the record, its offset and 1-based line; refuses an unknown uuid and bytes inside another record", () => {
    const U = "aaaaaaaa-1111-4222-8333-444444444444", pad = "x".repeat((1 << 23) - 40);
    const lines = [JSON.stringify({ a: 1 }), JSON.stringify({ pad }), JSON.stringify({ type: "user", uuid: U, n: 3 }), "{}"];
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const r = findRecord(file, U); expect(r.line).toBe(3); expect(r.doc.n).toBe(3); expect(r.offset).toBe(lines[0]!.length + 1 + lines[1]!.length + 1);
    const back = findRecordFromEnd(file, "aaaaaaaa-1111-4222-8333-444444444445".replace(/5$/, "4")); expect(back.offset).toBe(r.offset); expect(back.doc.n).toBe(3);
    expect(() => findRecordFromEnd(file, "bbbbbbbb-1111-4222-8333-444444444444")).toThrow(/no record/);
    expect(() => findRecord(file, "bbbbbbbb-1111-4222-8333-444444444444")).toThrow(/no record/);
    fs.writeFileSync(file, JSON.stringify({ uuid: "other-uuid-0000000000000000000000000", note: `{"uuid":"${U}"}` }).replace(/\\"/g, '"') + "\n");
    expect(() => findRecord(file, U)).toThrow(/not valid JSON|inside another record/);
    expect(() => findRecord(file, "../etc")).toThrow(/record uuid/);
  });
});

describe("fetchWebPicture (OWASP: never trust Content-Type alone; SSRF: re-check every hop; Pillow: cap pixels)", () => {
  const allow = process.env.ALLOWED_HOSTS_FILE, home = process.env.QR_MCP_HOME; let dir = "";
  beforeEach(() => { dir = tempDir("allow"); process.env.QR_MCP_HOME = dir; process.env.ALLOWED_HOSTS_FILE = path.join(dir, "a.json"); fs.writeFileSync(process.env.ALLOWED_HOSTS_FILE, JSON.stringify(["img.example.org", "cdn.example.org"])); });
  afterEach(() => { if (allow === undefined) delete process.env.ALLOWED_HOSTS_FILE; else process.env.ALLOWED_HOSTS_FILE = allow; if (home === undefined) delete process.env.QR_MCP_HOME; else process.env.QR_MCP_HOME = home; fs.rmSync(dir, { recursive: true, force: true }); });
  const res = (status: number, body: Buffer, headers: Record<string, string> = {}) => new Response(status === 200 ? new Uint8Array(body) : null, { status, headers });
  const fake = (pages: Record<string, Response | (() => Response)>, ips: Record<string, string[]> = {}): Fetcher => ({
    resolve: async (h) => ips[h] ?? ["93.184.216.34"],
    get: async (u) => { const p = pages[u]; if (!p) throw new Error("no page " + u); return typeof p === "function" ? p() : p; },
  });
  it("accepts an allowlisted https image whose bytes match its type and returns its hash", async () => {
    const p = await fetchWebPicture("https://img.example.org/a.png", fake({ "https://img.example.org/a.png": res(200, PNG(10, 10), { "content-type": "image/png" }) }));
    expect(p).toMatchObject({ media_type: "image/png", url: "https://img.example.org/a.png" }); expect(p.sha256).toHaveLength(64);
  });
  it("refuses http, a host not on the allowlist, a private address, a lying Content-Type, SVG, no size, too many pixels, too many bytes and a non-200", async () => {
    const one = (ct: string, body: Buffer) => fake({ "https://img.example.org/x": res(200, body, { "content-type": ct }) });
    await expect(fetchWebPicture("http://img.example.org/x", one("image/png", PNG(1, 1)))).rejects.toThrow(/allowlist/);
    await expect(fetchWebPicture("https://evil.example.com/x", one("image/png", PNG(1, 1)))).rejects.toThrow(/allowlist/);
    await expect(fetchWebPicture("https://img.example.org/x", fake({}, { "img.example.org": ["10.0.0.5"] }))).rejects.toThrow(/private/);
    await expect(fetchWebPicture("https://img.example.org/x", one("image/png", GIF))).rejects.toThrow(/bytes are image\/gif/);
    await expect(fetchWebPicture("https://img.example.org/x", one("image/svg+xml", Buffer.from("<svg/>")))).rejects.toThrow(/not a served image/);
    await expect(fetchWebPicture("https://img.example.org/x", one("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xd9])))).rejects.toThrow(/gives no size/);
    await expect(fetchWebPicture("https://img.example.org/x", one("image/png", PNG(20000, 20000)))).rejects.toThrow(/decompression bomb/);
    await expect(fetchWebPicture("https://img.example.org/x", one("image/png", PNG(1, 1)), undefined)).resolves.toBeTruthy();
    await expect(fetchWebPicture("https://img.example.org/x", one("image/png", Buffer.concat([PNG(1, 1), Buffer.alloc(64)])), { maxBytes: 50, maxPixels: 10, timeoutMs: 1000, maxRedirects: 3 })).rejects.toThrow(/larger than 50 bytes/);
    await expect(fetchWebPicture("https://img.example.org/x", fake({ "https://img.example.org/x": res(404, Buffer.alloc(0)) }))).rejects.toThrow(/HTTP 404/);
  });
  it("follows a redirect only to another allowlisted public address, re-checked at every hop, at most 3", async () => {
    const r302 = (to: string) => () => res(302, Buffer.alloc(0), { location: to });
    const ok = await fetchWebPicture("https://img.example.org/r", fake({ "https://img.example.org/r": r302("https://cdn.example.org/p.png"), "https://cdn.example.org/p.png": res(200, PNG(2, 2), { "content-type": "image/png" }) }));
    expect(ok.url).toBe("https://cdn.example.org/p.png");
    await expect(fetchWebPicture("https://img.example.org/r", fake({ "https://img.example.org/r": r302("https://evil.example.com/p.png") }))).rejects.toThrow(/allowlist/);
    await expect(fetchWebPicture("https://img.example.org/r", fake({ "https://img.example.org/r": r302("https://cdn.example.org/p") }, { "cdn.example.org": ["127.0.0.1"] }))).rejects.toThrow(/private/);
    await expect(fetchWebPicture("https://img.example.org/r", fake({ "https://img.example.org/r": r302("https://img.example.org/r") }))).rejects.toThrow(/more than 3 redirects/);
  });
});

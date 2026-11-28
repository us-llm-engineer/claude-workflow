// Pictures with a human context (migration 131, ). A picture is accepted only from a human source:
//   * a typed prompt of the human (or a side note queued while the agent worked): its transcript RECORD, found by its uuid, carries the origin markers;
//   * a web address: fetched and checked by the server itself.
// The paste number [Image #N] is never an address: it restarts with the CLI (one session reused 23 numbers for different pictures). Inside ONE record the k-th distinct
// marker of the typed text is the k-th image block (true for all 100 marked records checked); a record whose marker count and block count differ is refused, never guessed.
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import { UserError } from "../util/errors.js";
import { urlAllowed } from "./url-allowlist.js";

export const MEDIA_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" } as const;
export type Media = keyof typeof MEDIA_EXT;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface RecordAt { offset: number; line: number; text: string; doc: Record<string, unknown> }
const FOUND = new Map<string, { offset: number; line: number }>();   // where a record was found, per transcript file and uuid (checked again on every use)

/** The transcript record with this uuid: its byte offset, 1-based line and parsed JSON. A scan for the exact `"uuid":"<id>"` bytes, then a parse that must confirm the uuid. */
/** The record with this uuid when its LINE NUMBER is not needed (a picture a read named): searched backwards from the end, where the human's recent prompts are, so a
 *  950 MB transcript is not read from its start (found 2026-11-24: 29 s forward, the MCP gave up at 30 s). `line` is 0 here. */
export function findRecordFromEnd(file: string, uuid: string): RecordAt {
  if (!UUID.test(uuid)) throw new UserError("record must be a transcript record uuid");
  const known = FOUND.get(`${file}\n${uuid}`);
  if (known) { try { return findRecord(file, uuid); } catch { /* scan below */ } }
  const r = findFromEnd(file, `"uuid":"${uuid}"`, (doc) => doc.uuid === uuid);
  if (!r) throw new UserError(`no record ${uuid} in this transcript`);
  return r;
}

/** The LAST record (searched backwards from the end) whose line holds `needle` and that `accept` confirms; null when none does. A line that holds the bytes but is not
 *  accepted is skipped (the bytes can occur inside another record, for example a quoted tool input). line is 0 (not counted). */
export function findFromEnd(file: string, needleText: string, accept: (doc: Record<string, unknown>) => boolean): RecordAt | null {
  const needle = Buffer.from(needleText), fd = fs.openSync(file, "r"), CH = 1 << 23;
  try {
    let end = fs.fstatSync(fd).size;
    while (end > 0) {
      const start = Math.max(0, end - CH), len = Math.min(end + needle.length - 1, fs.fstatSync(fd).size) - start, buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, start), view = buf.subarray(0, n);
      for (let pos = n - needle.length; pos >= 0;) {
        const hit = view.lastIndexOf(needle, pos); if (hit < 0) break;
        let lineStart = start + hit;   // back to the newline before the hit
        for (let p = start + hit; p > 0;) {
          const f0 = Math.max(0, p - (1 << 16)), b = Buffer.allocUnsafe(p - f0); fs.readSync(fd, b, 0, p - f0, f0);
          const nl = b.lastIndexOf(10); if (nl >= 0) { lineStart = f0 + nl + 1; break; }
          p = f0; lineStart = 0;
        }
        const text = lineFrom(fd, lineStart);
        let doc: Record<string, unknown> | null = null; try { doc = JSON.parse(text) as Record<string, unknown>; } catch { doc = null; }
        if (doc && accept(doc)) return { offset: lineStart, line: 0, text, doc };
        pos = hit - 1;   // the bytes sat inside another record: keep looking further back
      }
      end = start;
    }
  } finally { fs.closeSync(fd); }
  return null;
}

/** The pictures of a human-interview answer: the image blocks inside the tool result of that AskUserQuestion call (the record of the answer). */
export function interviewPictures(doc: Record<string, unknown>, toolUseId: string): { media_type: string; data: string }[] | null {
  const o = (x: unknown): Record<string, unknown> => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});
  if (doc.type !== "user" || doc.isSidechain) return null;
  const c = o(doc.message).content; if (!Array.isArray(c)) return null;
  const res = c.find((b) => o(b).type === "tool_result" && o(b).tool_use_id === toolUseId); if (!res) return null;
  const out: { media_type: string; data: string }[] = [], inner = o(res).content;
  for (const b of Array.isArray(inner) ? inner : []) { const x = o(b), src = o(x.source); if (x.type === "image" && src.type === "base64" && typeof src.data === "string" && typeof src.media_type === "string") out.push({ media_type: src.media_type, data: src.data }); }
  return out;
}

export function findRecord(file: string, uuid: string): RecordAt {
  if (!UUID.test(uuid)) throw new UserError("record must be a transcript record uuid");
  // A transcript only grows, so a record stays where it was found; the place is reused only after the record there is read again and still carries this uuid.
  const known = FOUND.get(`${file}\n${uuid}`);
  if (known) {
    try {
      const fd0 = fs.openSync(file, "r"); let text = "";
      try { text = lineFrom(fd0, known.offset); } finally { fs.closeSync(fd0); }
      const doc = JSON.parse(text) as Record<string, unknown>;
      if (doc.uuid === uuid) return { offset: known.offset, line: known.line, text, doc };
    } catch { /* moved or rewritten: scan again */ }
    FOUND.delete(`${file}\n${uuid}`);
  }
  const needle = Buffer.from(`"uuid":"${uuid}"`), fd = fs.openSync(file, "r"), chunk = Buffer.allocUnsafe(1 << 23);
  try {
    // Invariant: every byte before `base` was counted for newlines exactly once; `tail` (uncounted) is kept so a needle split across two reads is still found.
    let filePos = 0, tail = Buffer.alloc(0), lines = 1, lastNl = -1;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, filePos); if (n === 0) break;
      const data = Buffer.concat([tail, chunk.subarray(0, n)]), base = filePos - tail.length, hit = data.indexOf(needle);
      const countEnd = hit >= 0 ? hit : Math.max(0, data.length - (needle.length - 1));
      // newlines counted with the native search, one jump per line (a byte-by-byte loop took over 30 s on a 950 MB transcript, found 2026-11-24)
      for (let i = data.indexOf(10); i >= 0 && i < countEnd; i = data.indexOf(10, i + 1)) { lines++; lastNl = base + i; }
      if (hit >= 0) {
        const lineStart = lastNl + 1, text = lineFrom(fd, lineStart);
        let doc: Record<string, unknown>; try { doc = JSON.parse(text) as Record<string, unknown>; } catch { throw new UserError(`the record ${uuid} is not valid JSON`); }
        if (doc.uuid !== uuid) throw new UserError(`the bytes "uuid":"${uuid}" occur inside another record; the transcript was edited`);
        FOUND.set(`${file}\n${uuid}`, { offset: lineStart, line: lines });
        return { offset: lineStart, line: lines, text, doc };
      }
      tail = Buffer.from(data.subarray(countEnd)); filePos += n;
    }
  } finally { fs.closeSync(fd); }
  throw new UserError(`no record ${uuid} in this transcript`);
}
function lineFrom(fd: number, offset: number): string {
  const buf = Buffer.allocUnsafe(1 << 22), parts: Buffer[] = []; let pos = offset;
  for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, pos); if (n === 0) break; const nl = buf.subarray(0, n).indexOf(10); if (nl >= 0) { parts.push(Buffer.from(buf.subarray(0, nl))); break; } parts.push(Buffer.from(buf.subarray(0, n))); pos += n; }
  return Buffer.concat(parts).toString("utf8");
}

/** The typed blocks of a record the human sent: a main-line prompt or a queued side note, each with the human origin markers; else null (tool results, meta, sidechains, agents). */
export function humanPromptBlocks(doc: Record<string, unknown>): unknown[] | null {
  const o = (x: unknown): Record<string, unknown> => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});
  if (doc.type === "user" && !doc.isMeta && !doc.isSidechain && o(doc.origin).kind === "human" && doc.userType === "external" && (doc.turnOrigin ?? "human") === "human") {
    const c = o(doc.message).content; return Array.isArray(c) ? c : typeof c === "string" ? [{ type: "text", text: c }] : null;
  }
  const at = o(doc.attachment);
  if (doc.type === "attachment" && at.type === "queued_command" && o(at.origin).kind === "human" && at.commandMode === "prompt") {
    return Array.isArray(at.prompt) ? at.prompt : typeof at.prompt === "string" ? [{ type: "text", text: at.prompt }] : null;
  }
  return null;
}

/** The top-level image blocks of a human prompt, in order (a tool result inside a prompt is never a typed picture: such a prompt is refused). */
export function promptPictures(blocks: unknown[]): { media_type: string; data: string }[] {
  const out: { media_type: string; data: string }[] = [];
  for (const b of blocks) {
    const x = b as Record<string, unknown>, src = (x?.source ?? {}) as Record<string, unknown>;
    if (x?.type === "tool_result" || x?.type === "tool_use") throw new UserError("this record holds a tool result, not a typed prompt");
    if (x?.type === "image" && src.type === "base64" && typeof src.data === "string" && typeof src.media_type === "string") out.push({ media_type: src.media_type, data: src.data });
  }
  return out;
}
export const promptText = (blocks: unknown[]): string => blocks.map((b) => { const x = b as Record<string, unknown>; return x?.type === "text" && typeof x.text === "string" ? x.text : ""; }).join("\n");
/** The distinct [Image #N] markers of a text, in order of first appearance. */
export const markersOf = (text: string): number[] => [...new Set([...text.matchAll(/\[Image #(\d{1,4})\]/g)].map((m) => Number(m[1])))];

/** The block index of a marker inside ONE record: the k-th distinct marker is the k-th image block. Refused when the record's markers and blocks do not line up. */
export function blockOfMarker(blocks: unknown[], marker: number): number {
  const order = markersOf(promptText(blocks)), pics = promptPictures(blocks);
  if (order.length !== pics.length) throw new UserError(`this prompt names ${order.length} picture marker(s) but holds ${pics.length} picture(s); its pictures cannot be told apart, so none is taken`);
  const k = order.indexOf(marker); if (k < 0) throw new UserError(`this prompt has no [Image #${marker}]; it names ${order.map((n) => `#${n}`).join(", ") || "no picture"}`);
  return k;
}

export interface Picture { media_type: Media; bytes: Buffer; sha256: string }
export function pictureOf(b: { media_type: string; data: string }): Picture {
  if (!(b.media_type in MEDIA_EXT)) throw new UserError(`media type ${b.media_type} is not served; one of: ${Object.keys(MEDIA_EXT).join(", ")}`);
  const bytes = Buffer.from(b.data, "base64"); if (!bytes.length) throw new UserError("the picture is empty");
  const sniffed = sniffImage(bytes); if (sniffed !== b.media_type) throw new UserError(`the picture's bytes are ${sniffed ?? "not a served image"}, but it says ${b.media_type}`);
  return { media_type: b.media_type as Media, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}

// ---- image checks (WHATWG MIME sniffing order for images; OWASP: never trust Content-Type alone; Pillow: cap pixels against decompression bombs) ----
/** The served image type the leading bytes match, else null. */
export function sniffImage(b: Buffer): Media | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a")) return "image/gif";
  if (b.length >= 14 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 14).toString("latin1") === "WEBPVP") return "image/webp";
  return null;
}
/** Width and height from the header (no decoder in this process), or null when the header does not give them. */
export function dimensions(b: Buffer, type: Media): { w: number; h: number } | null {
  try {
    if (type === "image/png") return b.length >= 24 && b.subarray(12, 16).toString("latin1") === "IHDR" ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : null;
    if (type === "image/gif") return b.length >= 10 ? { w: b.readUInt16LE(6), h: b.readUInt16LE(8) } : null;
    if (type === "image/webp") {
      const kind = b.subarray(12, 16).toString("latin1");
      if (kind === "VP8X" && b.length >= 30) return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
      if (kind === "VP8 " && b.length >= 30) return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
      if (kind === "VP8L" && b.length >= 25) { const v = b.readUInt32LE(21); return { w: 1 + (v & 0x3fff), h: 1 + ((v >> 14) & 0x3fff) }; }
      return null;
    }
    for (let i = 2; i + 9 < b.length;) {   // JPEG: walk the markers to a start-of-frame
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!, len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  } catch { /* a truncated header */ }
  return null;
}
export const WEB_LIMITS = { maxBytes: 10 * 1024 * 1024, maxPixels: 50_000_000, timeoutMs: 10_000, maxRedirects: 3 };

/** True for an address no server-side fetch may reach: loopback, private, link-local, unique-local, CGNAT, unspecified, multicast. */
export function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateAddress(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("ff");
}

export interface Fetcher { resolve(host: string): Promise<string[]>; get(url: string, signal: AbortSignal, accept?: string): Promise<Response> }
const IMAGE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp";
export const realFetcher: Fetcher = {
  resolve: async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address),
  get: (url, signal, accept = IMAGE_ACCEPT) => fetch(url, { redirect: "manual", signal, headers: { accept } }),
};

/** One https resource on the human's allowlist: every hop (redirects too, at most lim.maxRedirects) re-checked and resolved to public addresses only, HTTP 200, at most
 *  lim.maxBytes read. Returns the final address, the Content-Type (lower case, no parameters) and the bytes. */
export async function fetchAllowed(address: string, f: Fetcher, lim: { maxBytes: number; timeoutMs: number; maxRedirects: number }, accept = IMAGE_ACCEPT): Promise<{ url: string; ct: string; bytes: Buffer }> {
  let url = address;
  for (let hop = 0; ; hop++) {
    if (!urlAllowed(url)) throw new UserError(`${url} is not an https address on the human's allowlist`);
    const host = new URL(url).hostname;
    const ips = net.isIP(host) ? [host] : await f.resolve(host).catch(() => [] as string[]);
    if (!ips.length) throw new UserError(`${host} does not resolve (no connection to it now)`);
    if (ips.some(privateAddress)) throw new UserError(`${host} resolves to a private or local address; refused`);
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), lim.timeoutMs);
    try {
      const r = await f.get(url, ctl.signal, accept).catch((e: Error) => { throw new UserError(`${url} could not be fetched now (${e.name === "AbortError" ? `no answer in ${lim.timeoutMs} ms` : e.message})`); });
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get("location"); if (!loc) throw new UserError(`${url} redirects without a location`);
        if (hop + 1 > lim.maxRedirects) throw new UserError(`more than ${lim.maxRedirects} redirects`);
        url = new URL(loc, url).toString(); continue;
      }
      if (r.status !== 200) throw new UserError(`${url} answered HTTP ${r.status}`);
      const ct = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const declared = Number(r.headers.get("content-length") ?? 0); if (declared > lim.maxBytes) throw new UserError(`${url} is larger than ${lim.maxBytes} bytes`);
      const chunks: Buffer[] = []; let total = 0;
      for await (const c of (r.body ?? []) as AsyncIterable<Uint8Array>) { total += c.length; if (total > lim.maxBytes) { ctl.abort(); throw new UserError(`${url} is larger than ${lim.maxBytes} bytes`); } chunks.push(Buffer.from(c)); }
      return { url, ct, bytes: Buffer.concat(chunks) };
    } finally { clearTimeout(timer); }
  }
}

/** A web picture, fetched by the server (fetchAllowed): an image Content-Type that the magic bytes confirm, a header that gives the size, and at most lim.maxPixels pixels.
 *  SVG is never served. */
export async function fetchWebPicture(address: string, f: Fetcher = realFetcher, lim = WEB_LIMITS): Promise<Picture & { url: string; width: number; height: number }> {
  const { url, ct, bytes } = await fetchAllowed(address, f, lim);
  if (!(ct in MEDIA_EXT)) throw new UserError(`${url} is not a served image (Content-Type ${ct || "none"}); one of: ${Object.keys(MEDIA_EXT).join(", ")}`);
  const sniffed = sniffImage(bytes);
  if (sniffed !== ct) throw new UserError(`${url} says ${ct} but its bytes are ${sniffed ?? "not a served image"}`);
  const d = dimensions(bytes, ct as Media); if (!d || d.w < 1 || d.h < 1) throw new UserError(`${url}: the image header gives no size; refused`);
  if (d.w * d.h > lim.maxPixels) throw new UserError(`${url}: ${d.w}x${d.h} is more than ${lim.maxPixels} pixels (a decompression bomb guard)`);
  return { url, media_type: ct as Media, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), width: d.w, height: d.h };
}

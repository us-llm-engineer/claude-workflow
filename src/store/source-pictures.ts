// The pictures of a SOURCE. A picture is a sub-reading of a source, never a reference on its own:
//   human-prompt     derived: the image blocks of the typed prompt the source names (<session>/<record uuid>), or of every typed prompt in its line range
//   human-interview  derived: the image blocks inside the tool result of the AskUserQuestion call it names (<session>/<tool_use id>#<question>)
//   web              chosen: the pictures the Creator attached to the source (web_picture, checked when attached), from every project
// Each picture carries its ORIGIN (where its bytes are read again) and the sha256 of its bytes; a copy re-reads the origin and compares the hash.
import crypto from "node:crypto";
import fs from "node:fs";
import { UserError } from "../util/errors.js";
import { findFromEnd, findRecordFromEnd, humanPromptBlocks, interviewPictures, markersOf, pictureOf, promptPictures, promptText, type Media } from "./human-images.js";
import { defaultProjectsDir, offsetOfLine, transcriptOf } from "./image-refs.js";

export interface SourceRef { doc: string; kind: string; address: string }
export interface SourcePicture { label: string; origin: string; media_type: Media; sha256: string; bytes: number }
export interface WebPictureLike { id: number; img_address: string; alt: string; snapshot: string; media_type: string; sha256: string; bytes: number }
type Origin = { t: "prompt"; file: string; offset: number; block: number } | { t: "interview"; file: string; offset: number; tool: string; block: number } | { t: "web"; file: string };

const SESSION = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PROMPT_TURN = new RegExp(`^(${SESSION})/(${SESSION})$`), PROMPT_RANGE = new RegExp(`^(${SESSION})/([1-9][0-9]{0,6})-([1-9][0-9]{0,6})$`);
const INTERVIEW_TURN = new RegExp(`^(${SESSION})/(toolu_[A-Za-z0-9]{8,64})#([0-9]{1,2})$`);
export const PICTURE_KINDS = ["human-prompt", "human-interview", "web"] as const;

function readLineAt(file: string, offset: number): string {
  const fd = fs.openSync(file, "r"), buf = Buffer.allocUnsafe(1 << 22), parts: Buffer[] = [];
  try { for (let pos = offset; ;) { const n = fs.readSync(fd, buf, 0, buf.length, pos); if (n === 0) break; const nl = buf.subarray(0, n).indexOf(10); if (nl >= 0) { parts.push(Buffer.from(buf.subarray(0, nl))); break; } parts.push(Buffer.from(buf.subarray(0, n))); pos += n; } }
  finally { fs.closeSync(fd); }
  return Buffer.concat(parts).toString("utf8");
}
function parse(text: string): Record<string, unknown> { try { return JSON.parse(text) as Record<string, unknown>; } catch { throw new UserError("a record of the source is no longer valid JSON at its place"); } }

/** The labels of a prompt's pictures: its [Image #N] markers when they line up with its picture blocks, else their order. */
function promptLabels(blocks: unknown[], n: number, rec: string): string[] {
  const m = markersOf(promptText(blocks));
  return Array.from({ length: n }, (_, k) => (m.length === n ? `[Image #${m[k]}] of the prompt ${rec.slice(0, 8)}` : `picture ${k + 1} of the prompt ${rec.slice(0, 8)}`));
}

/** Every picture of a source, in order, without repeats (the same bytes twice count once). Web pictures come from `web` (every project's rows for the source). */
export function picturesOf(src: SourceRef, web: (doc: string) => WebPictureLike[], projectsDir = defaultProjectsDir()): SourcePicture[] {
  const out: SourcePicture[] = [], seen = new Set<string>();
  const push = (label: string, origin: Origin, b: { media_type: string; data: string }) => {
    const p = pictureOf(b); if (seen.has(p.sha256)) return; seen.add(p.sha256);
    out.push({ label, origin: JSON.stringify(origin), media_type: p.media_type, sha256: p.sha256, bytes: p.bytes.length });
  };
  if (src.kind === "human-prompt") {
    const turn = PROMPT_TURN.exec(src.address), range = PROMPT_RANGE.exec(src.address);
    if (turn) {
      const file = transcriptOf(turn[1]!, projectsDir), rec = findRecordFromEnd(file, turn[2]!), blocks = humanPromptBlocks(rec.doc);
      if (!blocks) throw new UserError(`the source ${src.doc} names a record that is not a prompt the human typed`);
      const pics = promptPictures(blocks), labels = promptLabels(blocks, pics.length, turn[2]!);
      pics.forEach((b, k) => push(labels[k]!, { t: "prompt", file, offset: rec.offset, block: k }, b));
    } else if (range) {
      const file = transcriptOf(range[1]!, projectsDir), a = Number(range[2]), z = Number(range[3]);
      if (z < a) throw new UserError("the line range of the source is reversed");
      let offset = offsetOfLine(file, a);
      for (let line = a; line <= z; line++) {
        const text = readLineAt(file, offset), next = offset + Buffer.byteLength(text) + 1;
        if (text.trim()) {
          const doc = parse(text), blocks = humanPromptBlocks(doc);
          if (blocks) { const pics = promptPictures(blocks), labels = promptLabels(blocks, pics.length, String(doc.uuid ?? `line ${line}`)); pics.forEach((b, k) => push(labels[k]!, { t: "prompt", file, offset, block: k }, b)); }
        }
        offset = next; if (offset >= fs.statSync(file).size) break;
      }
    } else throw new UserError(`the address of the human-prompt source ${src.doc} is neither <session>/<record uuid> nor <session>/<first line>-<last line>`);
  } else if (src.kind === "human-interview" && PROMPT_RANGE.test(src.address)) {
    // An interview registered by its line range (<session>/<first line>-<last line>, the older form): the pictures inside the answers of every AskUserQuestion call
    // asked in those lines (found 2026-11-24: sb-interview-chunking was refused on every read).
    const r = PROMPT_RANGE.exec(src.address)!, file = transcriptOf(r[1]!, projectsDir), a = Number(r[2]), z = Number(r[3]);
    if (z < a) throw new UserError("the line range of the source is reversed");
    const asked = new Set<string>(), answers: { offset: number; doc: Record<string, unknown> }[] = [];
    let offset = offsetOfLine(file, a);
    for (let line = a; line <= z; line++) {
      const text = readLineAt(file, offset), next = offset + Buffer.byteLength(text) + 1;
      if (text.trim()) {
        const doc = parse(text), c = (doc.message as { content?: unknown } | undefined)?.content;
        for (const b of Array.isArray(c) ? c : []) { const x = b as Record<string, unknown>; if (x?.type === "tool_use" && x.name === "AskUserQuestion" && typeof x.id === "string") asked.add(x.id); }
        if (doc.type === "user") answers.push({ offset, doc });
      }
      offset = next; if (offset >= fs.statSync(file).size) break;
    }
    for (const ans of answers) for (const tool of asked) (interviewPictures(ans.doc, tool) ?? []).forEach((b, k) => push(`picture ${k + 1} of the interview answer ${tool.slice(0, 14)}`, { t: "interview", file, offset: ans.offset, tool, block: k }, b));
  } else if (src.kind === "human-interview") {
    const m = INTERVIEW_TURN.exec(src.address); if (!m) throw new UserError(`the address of the human-interview source ${src.doc} is neither <session>/<tool_use id>#<question> nor <session>/<first line>-<last line>`);
    const file = transcriptOf(m[1]!, projectsDir), tool = m[2]!;
    const rec = findFromEnd(file, `"tool_use_id":"${tool}"`, (doc) => interviewPictures(doc, tool) !== null);
    if (!rec) throw new UserError(`no answer to the interview call ${tool} in the transcript of ${m[1]}`);
    interviewPictures(rec.doc, tool)!.forEach((b, k) => push(`picture ${k + 1} of the interview answer ${tool.slice(0, 14)}`, { t: "interview", file, offset: rec.offset, tool, block: k }, b));
  } else if (src.kind === "web") {
    for (const w of web(src.doc)) {
      if (seen.has(w.sha256)) continue; seen.add(w.sha256);
      out.push({ label: w.alt ? `${w.alt} (${w.img_address})` : w.img_address, origin: JSON.stringify({ t: "web", file: w.snapshot } satisfies Origin), media_type: w.media_type as Media, sha256: w.sha256, bytes: w.bytes });
    }
  }
  return out;
}

/** The bytes at a picture's origin, read again now and checked against the stored hash (a changed or vanished original fails loudly). */
export function bytesAt(origin: string, sha256: string): Buffer {
  let o: Origin; try { o = JSON.parse(origin) as Origin; } catch { throw new UserError("the picture's origin is unreadable"); }
  let bytes: Buffer;
  try {
    if (o.t === "web") bytes = fs.readFileSync(o.file);
    else {
      const doc = parse(readLineAt(o.file, o.offset));
      const pics = o.t === "prompt" ? (() => { const b = humanPromptBlocks(doc); if (!b) throw new UserError("the record no longer carries the human origin markers"); return promptPictures(b); })() : interviewPictures(doc, o.tool) ?? [];
      const b = pics[o.block]; bytes = b ? Buffer.from(b.data, "base64") : Buffer.alloc(0);
    }
  } catch (e) { throw new UserError(`the original of the picture cannot be read (${(e as Error).message})`); }
  if (!bytes.length || crypto.createHash("sha256").update(bytes).digest("hex") !== sha256) throw new UserError("the original of the picture has changed (the hash no longer matches): report it to the Creator");
  return bytes;
}

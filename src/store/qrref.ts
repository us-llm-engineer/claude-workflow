// A code section is a document trace (quick-read): the reference "DOC~UUID" is the whole description. The passage, its source file and its
// line numbers all come from `qr`; nothing is read from git and nothing is copied into the database. This module only ever runs qr's
// read commands (`doc list`, `read`, `traces`); it never opens refs.sqlite.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { UserError } from "../util/errors.js";
import { oneQr, qrEnv } from "./one-qr.js";
import { qrSystems, systemOfRef } from "./qr-systems.js";

/** The system folders to ask: every subscribed system of refs (add_system_of_refs), or the one CW_QR names. Each is read by the one qr (one-qr.ts). */
export const qrSystem = (): string => {
  const dirs = qrSystems();
  if (!dirs.length) throw new UserError("no system of refs is registered: call add_system_of_refs(project, file_path_to_qr_refs) with the folder of your system first");
  return dirs[0]!;
};

const CODE_EXT = new Set(["py", "pyi", "ts", "tsx", "js", "jsx", "mjs", "cjs", "sql", "sh", "bash", "zsh", "go", "rs", "java", "kt", "scala", "c", "h", "cc", "cpp", "hpp", "cs", "rb", "php", "swift", "lua", "r", "pl", "hs", "tf", "ex", "exs", "sol"]);
const CODE_NAMES = new Set(["dockerfile", "makefile"]);
/** True for a source-code file by its name; data, logs, prose and configuration are not code. */
export const isCodePath = (file: string): boolean => {
  const base = path.basename(file).toLowerCase();
  return CODE_NAMES.has(base) || CODE_EXT.has(base.split(".").pop() ?? "");
};

export interface Block { start: number; lines: string[]; comment: string }
export interface Resolved { doc: string; uuid: string; path: string; blocks: Block[] }

function qr(args: string[], dir: string = qrSystem()): string {
  try {
    return execFileSync(oneQr(), args, { encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: qrEnv(dir, { QR_SOURCE: "system" }) });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new UserError(`qr ${args[0]} failed: ${(err.stderr || err.message || "").toString().trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
  }
}

/** The same call without blocking the server's one thread (live run 2, finding F13: the start-up warm-up ran `qr` synchronously for every registered passage, about 37 s of blocked event loop after each restart, so every request took seconds). */
function qrAsync(args: string[], dir: string = qrSystem()): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(oneQr(), args, { encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: qrEnv(dir, { QR_SOURCE: "system" }) }, (e, out, errText) => {
      if (!e) return resolve(out);
      reject(new UserError(`qr ${args[0]} failed: ${String(errText || e.message || "").trim().split("\n").slice(-2).join(" ").slice(0, 300)}`));
    });
  });
}

export function parseRef(ref: string): { doc: string; uuid: string } {
  const r = ref.trim().replace(/^`|`$/g, "");
  const i = r.lastIndexOf("~");
  if (i < 1 || i === r.length - 1) throw new UserError(`"${ref}" is not DOC~UUID (the reference qr prints)`);
  const doc = r.slice(0, i), uuid = r.slice(i + 1).toLowerCase();
  if (doc.length > 300) throw new UserError("the document name is longer than 300 characters");
  if (uuid.length < 8 || uuid.length > 64) throw new UserError("the UUID part of the reference must be 8 to 64 characters (qr prints it in full)");
  return { doc, uuid };
}

interface Located { dir: string; path: string }
/** The system of refs that holds a document, and the document's file. Every subscribed system is asked; a document that is `ok` in exactly one of them is that one.
 *  A name registered in two systems is refused (a silent first match could read the wrong passage). */
function locate(doc: string, uuid?: string): Located {
  // The global index first: a DOC~UUID names ONE system, wherever it lives. Only when the index knows nothing of the reference (an unindexed system, no index) are the subscribed systems asked in turn.
  if (uuid) {
    const hit = systemOfRef(doc, uuid);
    if (hit && "error" in hit) throw new UserError(hit.error);
    if (hit) {
      const row = qr(["doc", "list"], hit.qr_dir).split("\n").map((l) => l.split("\t")).find((c) => c[0] === doc);
      if (!row) throw new UserError(`no document "${doc}" in the system of references ${hit.qr_dir}`);
      if (row[1] !== "ok") throw new UserError(`document "${doc}" is ${row[1]}: it has moved or changed, so no trace of it can be trusted`);
      return { dir: hit.qr_dir, path: row[4]! };
    }
  }
  const dirs = qrSystems();
  if (!dirs.length) throw new UserError("no system of refs is registered: call add_system_of_refs(project, file_path_to_qr_refs) with the folder of your system first");
  const found: { dir: string; status: string; file: string }[] = [];
  for (const dir of dirs) {
    const row = qr(["doc", "list"], dir).split("\n").map((l) => l.split("\t")).find((c) => c[0] === doc);
    if (row) found.push({ dir, status: row[1]!, file: row[4]! });
  }
  const ok = found.filter((f) => f.status === "ok");
  if (ok.length > 1) throw new UserError(`document "${doc}" is registered in ${ok.length} systems of refs (${ok.map((f) => f.dir).join(", ")}): a reference must name one document`);
  if (ok.length === 1) return { dir: ok[0]!.dir, path: ok[0]!.file };
  if (found.length) throw new UserError(`document "${doc}" is ${found[0]!.status}: it has moved or changed, so no trace of it can be trusted`);
  throw new UserError(`no document "${doc}" in the reference system (qr doc list)`);
}

/** The registered document: its file path, or why it cannot be used. */
export function documentPath(doc: string): string { return locate(doc).path; }

/** Splits `qr read` output into blocks. A line-trace extraction marks every range "@@ lines S-E @@"; any other extraction is one block that is
 *  located in the source file by its own text (numbering starts at 1 when it cannot be found). */
export function parseBlocks(text: string, comments: { start: number; end: number; comment: string }[], sourceFile: string | null): Block[] {
  const body = text.replace(/^# [^\n]*\n/, "").replace(/\n$/, "");
  const parts = body.split(/^@@ lines (\d+)-(\d+) @@\n?/m);   // [pre, s1, e1, text1, s2, e2, text2, ...]
  if (parts.length > 1) {
    const blocks: Block[] = [];
    for (let i = 1; i + 2 < parts.length + 0; i += 3) {
      const start = Number(parts[i]), end = Number(parts[i + 1]);
      blocks.push({ start, lines: (parts[i + 2] ?? "").replace(/\n$/, "").split("\n"), comment: comments.find((n) => n.start === start && n.end === end)?.comment ?? "" });
    }
    return blocks;
  }
  const lines = body.split("\n");
  let start = 1;
  if (sourceFile) {
    try {
      const src = fs.readFileSync(sourceFile, "utf8"), at = src.indexOf(body);
      if (at >= 0 && src.indexOf(body, at + 1) < 0) start = src.slice(0, at).split("\n").length;
    } catch { /* numbering stays relative */ }
  }
  return [{ start, lines, comment: "" }];
}

function traces(ref: string, dir: string): { start: number; end: number; comment: string }[] {
  try { return JSON.parse(qr(["traces", ref], dir)) as { start: number; end: number; comment: string }[]; } catch { return []; }   // a copy of qr older than line traces has no such command
}

/** What add_code_section checks about one reference. Throws a UserError that says why when the reference cannot be a code section. */
export function resolveRef(refText: string): Resolved {
  const { doc, uuid } = parseRef(refText);
  const at = locate(doc, uuid), file = at.path;
  if (!isCodePath(file)) throw new UserError(`${doc} is ${path.basename(file)}, which is not a code file: a code section must trace a source file (.py .ts .sql .sh ...)`);
  const ref = `${doc}~${uuid}`;
  const blocks = parseBlocks(qr(["read", ref], at.dir), traces(ref, at.dir), file);
  if (blocks.length > 8) throw new UserError(`${ref} holds ${blocks.length} line ranges; a code section shows at most 8`);
  return { doc, uuid, path: file, blocks };
}

/** What add_reference checks about one quote trace: the document is registered and `qr read` re-runs the extraction (it fails loudly when the document moved or the passage changed).
 *  Any registered document may be quoted (papers, web pages, notes), not only code. Returns the passage text, cut to 4000 characters. */
export function resolveQuote(refText: string): { doc: string; uuid: string; path: string; text: string } {
  const { doc, uuid } = parseRef(refText);
  const at = locate(doc, uuid), file = at.path;
  const text = qr(["read", `${doc}~${uuid}`], at.dir);
  return { doc, uuid, path: file, text: text.slice(0, 4000) };
}

/** The extraction's own description: the note qr prints on the header line of `qr read` ("# DOC~UUID (N chars)  note"). */
export function headerNote(text: string): string {
  const m = /^# \S+ \(\d+ chars\)(?: {2}(.*))?$/m.exec(text.split("\n", 1)[0] ?? "");
  return (m?.[1] ?? "").trim();
}

export interface Section { path: string; note: string; blocks: Block[] }
const cache = new Map<string, { at: number; value: Section | null }>();
let docs: { at: number; map: Map<string, Located | null> } | null = null;   // null: the name is registered in two systems, so it is read from neither
/** Everything the page shows about a section, read from qr (nothing is stored here): the source file, the extraction's note, and the ranges with
 *  their comments. Kept for a minute in memory only. Null when qr cannot be reached or the source changed; the page then says how to read it. */
export function readSection(doc: string, uuid: string): Section | null {
  const key = `${doc}~${uuid}`, hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.value ? 600_000 : 60_000)) return hit.value;   // a section is read once per ten minutes (its document is hash-checked by qr); a failure is retried after a minute
  let value: Section | null = null;
  try {
    if (!docs || Date.now() - docs.at > 60_000) {
      const map = new Map<string, Located | null>();
      for (const dir of qrSystems()) for (const c of qr(["doc", "list"], dir).split("\n").map((l) => l.split("\t")).filter((c) => c[1] === "ok")) map.set(c[0]!, map.has(c[0]!) ? null : { dir, path: c[4]! });
      docs = { at: Date.now(), map };
    }
    let at: Located | null | undefined = docs.map.get(doc);
    const hit = systemOfRef(doc, uuid);   // the index names the system outright, even when two systems hold a document of this name
    if (hit && !("error" in hit)) { const f = qr(["doc", "list"], hit.qr_dir).split("\n").map((l) => l.split("\t")).find((c) => c[0] === doc && c[1] === "ok"); at = f ? { dir: hit.qr_dir, path: f[4]! } : null; }
    if (at) { const text = qr(["read", key], at.dir); value = { path: at.path, note: headerNote(text), blocks: parseBlocks(text, traces(key, at.dir), at.path) }; }
  } catch { value = null; }
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** readSection without blocking: the same reads through qrAsync, filling the same cache. Used by the start-up warm-up only. */
export async function readSectionAsync(doc: string, uuid: string): Promise<Section | null> {
  const key = `${doc}~${uuid}`, hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.value ? 600_000 : 60_000)) return hit.value;
  let value: Section | null = null;
  try {
    if (!docs || Date.now() - docs.at > 60_000) {
      const map = new Map<string, Located | null>();
      for (const dir of qrSystems()) for (const c of (await qrAsync(["doc", "list"], dir)).split("\n").map((l) => l.split("\t")).filter((c) => c[1] === "ok")) map.set(c[0]!, map.has(c[0]!) ? null : { dir, path: c[4]! });
      docs = { at: Date.now(), map };
    }
    let at: Located | null | undefined = docs.map.get(doc);
    const found = systemOfRef(doc, uuid);
    if (found && !("error" in found)) { const f = (await qrAsync(["doc", "list"], found.qr_dir)).split("\n").map((l) => l.split("\t")).find((c) => c[0] === doc && c[1] === "ok"); at = f ? { dir: found.qr_dir, path: f[4]! } : null; }
    if (at) {
      const text = await qrAsync(["read", key], at.dir);
      let tr: { start: number; end: number; comment: string }[] = [];
      try { tr = JSON.parse(await qrAsync(["traces", key], at.dir)) as typeof tr; } catch { tr = []; }
      value = { path: at.path, note: headerNote(text), blocks: parseBlocks(text, tr, at.path) };
    }
  } catch { value = null; }
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Reads sections one per event-loop turn, so a cold cache fills while the server keeps answering. */
export async function warmSections(pairs: { doc: string; uuid: string }[]): Promise<void> {
  for (const p of pairs) await readSectionAsync(p.doc, p.uuid);   // each qr call runs in a child process and the event loop stays free between them
}

// Code attempts: what a Receiver touched between a delegation and its reply, compared with the lines the delegation assigned.
// A = assigned lines, T = lines READ (edits are tracked separately and never colour a line), M = A and T (green up-triangle), X = mismatch (red down-triangle): read lines outside A. U = assigned lines not read, also the rest of a partly read block (yellow square).
// An empty reference list is an empty A, so everything touched is red. Sets are kept per file as line ranges; nothing here reads a document itself.
import { GIT_TIMEOUT_MS } from "../util/git-timeout.js";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import type { Db } from "../db/database.js";
import { UserError } from "../util/errors.js";
import { isCodePath, readSection } from "./qrref.js";
import { pathTail, sanitize } from "./alerts.js";

export type Range = [number, number];
export interface FileSets { a: Range[]; read: Range[]; edit: Range[] }
export type Sets = Record<string, FileSets>;
export interface Touch { file: string; ranges?: Range[]; snippets?: string[]; created?: boolean; bash?: boolean }
export interface Touches { reads: Touch[]; edits: Touch[]; unseen?: number }
export interface Unlocated { file: string; lines: number; reason: "snippet_not_found" | "file_missing" | "bash_edit" }

// ---- range algebra (inclusive, 1-based) ----
export function norm(rs: Range[]): Range[] {
  const s = rs.filter((r) => r[1] >= r[0] && r[0] >= 1).map((r) => [r[0], r[1]] as Range).sort((x, y) => x[0] - y[0]);
  const out: Range[] = [];
  for (const r of s) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]); else out.push(r);
  }
  return out;
}
export const count = (rs: Range[]): number => norm(rs).reduce((n, r) => n + r[1] - r[0] + 1, 0);
export function intersect(a: Range[], b: Range[]): Range[] {
  const x = norm(a), y = norm(b), out: Range[] = [];
  let i = 0, j = 0;
  while (i < x.length && j < y.length) {
    const lo = Math.max(x[i]![0], y[j]![0]), hi = Math.min(x[i]![1], y[j]![1]);
    if (lo <= hi) out.push([lo, hi]);
    if (x[i]![1] < y[j]![1]) i++; else j++;
  }
  return out;
}
export function subtract(a: Range[], b: Range[]): Range[] {
  const y = norm(b), out: Range[] = [];
  for (const r of norm(a)) {
    let lo = r[0];
    for (const c of y) {
      if (c[1] < lo || c[0] > r[1]) continue;
      if (c[0] > lo) out.push([lo, c[0] - 1]);
      lo = Math.max(lo, c[1] + 1);
    }
    if (lo <= r[1]) out.push([lo, r[1]]);
  }
  return out;
}
export const union = (a: Range[], b: Range[]): Range[] => norm([...a, ...b]);

export interface FileResult { file: string; a: Range[]; touched: Range[]; m: Range[]; x: Range[]; u: Range[]; read: Range[]; edit: Range[]; xEdit: Range[]; created?: Range[] }
export interface Totals {
  a_lines: number; m_lines: number; x_lines: number; u_lines: number; edit_lines: number; x_edit_lines: number;
  files_a: number; files_m: number; files_x: number; files_u: number;
}

/** The diff of what was read against the assigned reading. Green m: assigned and read. Red x (mismatched): read and not assigned.
 *  Yellow u (unread): assigned and not read, any assigned line, also the rest of a partly read section. */
export function classify(a: Range[], t: Range[]): { m: Range[]; x: Range[]; u: Range[] } {
  // Matched = assigned and read. Unread = assigned and NOT read (any assigned line, also the rest of a partly read section). Mismatched = read and NOT assigned.
  const A = norm(a), T = norm(t);
  return { m: intersect(T, A), x: subtract(T, A), u: subtract(A, T) };
}

export function compute(sets: Sets): { files: FileResult[]; totals: Totals } {
  const files: FileResult[] = [];
  for (const [file, s] of Object.entries(sets)) {
    const touched = norm(s.read);
    const c = classify(s.a, touched);
    files.push({ file, a: norm(s.a), touched: union(s.read, s.edit), ...c, read: norm(s.read), edit: norm(s.edit), xEdit: subtract(s.edit, s.a) });
  }
  const t: Totals = { a_lines: 0, m_lines: 0, x_lines: 0, u_lines: 0, edit_lines: 0, x_edit_lines: 0, files_a: 0, files_m: 0, files_x: 0, files_u: 0 };
  for (const f of files) {
    t.a_lines += count(f.a); t.m_lines += count(f.m); t.x_lines += count(f.x); t.u_lines += count(f.u); t.edit_lines += count(f.edit); t.x_edit_lines += count(f.xEdit);
    if (f.a.length) t.files_a++;
    if (f.m.length) t.files_m++;
    if (f.x.length) t.files_x++;
    if (f.u.length) t.files_u++;
  }
  return { files, totals: t };
}

const isTest = (file: string): boolean => /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]*$/i.test(file);

/** Assigned lines per file from DOC~UUID references: the file and its line blocks come from qr. A reference qr cannot read assigns nothing (and is reported). */
export function assignedFromRefs(refs: { doc: string; uuid: string }[]): { sets: Sets; unreadable: string[] } {
  const sets: Sets = {}, unreadable: string[] = [];
  for (const r of refs) {
    const sec = readSection(r.doc, r.uuid);
    if (!sec) { unreadable.push(`${r.doc}~${r.uuid.slice(0, 8)}`); continue; }
    const s = (sets[sec.path] ??= { a: [], read: [], edit: [] });
    for (const b of sec.blocks) s.a.push([b.start, b.start + b.lines.length - 1]);
    s.a = norm(s.a);
  }
  return { sets, unreadable };
}

/** The repository a path belongs to, from the registered roots: the first folder name (walking up from the file) that is a root's folder name or a worktree of it (the root name plus "-..."). Several roots can match (a registered worktree of another root): the shortest name is the repository. null when no folder names one (a relative path). */
export function repoOf(file: string, roots: string[]): string | null {
  const bases = roots.map((r) => path.basename(r).toLowerCase()).filter(Boolean);
  const segs = file.split("/").filter(Boolean).slice(0, -1).reverse().map((x) => x.toLowerCase());
  for (const g of segs) {
    const hit = bases.filter((b) => g === b || g.startsWith(`${b}-`)).sort((a, b) => a.length - b.length)[0];
    if (hit) return hit;
  }
  return null;
}

/** Matches a touched path (any machine's path) to an assigned file by a common path suffix of at least three components (or a relative path that is wholly a suffix of the other), or the exact path.
 *  With the registered roots (bug order B5, 2026-11-13, corrected by late-code-review): two paths of DIFFERENT repositories are different files (acme against finance-app), the roots and worktrees of ONE repository are the same logical file (a coder reads its own worktree, the assignment is pinned elsewhere), and a short relative path (under three components) no longer matches an assigned file of some repository. */
export function sameFile(a: string, b: string, roots: string[] = []): boolean {
  if (a === b) return true;
  const x = a.split("/").filter(Boolean).reverse(), y = b.split("/").filter(Boolean).reverse();
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  const whole = n === Math.min(x.length, y.length);
  if (!(n >= 3 || (n > 1 && whole))) return false;
  if (!roots.length) return true;
  if (whole && n < 3) return false;
  const ra = repoOf(a, roots), rb = repoOf(b, roots);
  return !(ra && rb && ra !== rb);
}

/** Every file here a touched path could mean (best match first): the path itself, a known path with a common suffix, then each repository root plus the longest tail that exists. Several repositories can hold a file of the same name, so callers that can tell them apart (an edit's snippet) try them all. */
export function localCandidates(file: string, roots: string[], known: string[]): string[] {
  const out: string[] = [];
  const add = (p: string) => { if (!out.includes(p) && fs.existsSync(p)) out.push(p); };
  add(file);
  const parts = file.split("/").filter(Boolean);
  // The coder's own worktree sits next to the registered roots (a cloud path names it): its copy is looked up first, so an edit is located in the coder's revision and not in the pinned one.
  const parents = [...new Set(roots.map((r) => path.dirname(r)))];
  const rootBases = roots.map((r) => path.basename(r).toLowerCase());
  parts.slice(0, -1).forEach((seg, i) => { const g = seg.toLowerCase(); if (rootBases.some((b) => g === b || g.startsWith(`${b}-`))) for (const par of parents) add(path.join(par, ...parts.slice(i))); });
  const hit = known.find((k) => sameFile(k, file, roots));
  if (hit) add(hit);
  for (let k = Math.min(parts.length, 8); k >= 1; k--) for (const r of repoOrder(file, roots)) add(path.join(r, ...parts.slice(parts.length - k)));
  return out;
}

/** The repositories a path can mean, best first (the rest follow, so nothing is lost). A segment of the path names a repository only when it IS the root's folder name, or is a worktree of it: it starts with the full root name plus "-" (finance-app-ac4-wt-min names finance-app). A short word that merely starts a root name (payments, in tests/payments/, against payments-app) names nothing. Ties go to the longer, more specific root name. Bug order 2026-11-13: the bare tail "ci/mutants.py" used to match the first root, the wrong repository. */
export function repoOrder<T extends string | { path: string }>(file: string, roots: T[]): T[] {
  const segs = file.split("/").filter(Boolean).slice(0, -1).map((x) => x.toLowerCase());
  const score = (r: T): number => {
    const base = path.basename(typeof r === "string" ? r : r.path).toLowerCase();
    if (!base) return 0;
    if (segs.includes(base)) return 1000 + base.length;
    return segs.some((g) => g.startsWith(`${base}-`)) ? 500 + base.length : 0;
  };
  const scored = roots.map((r, i) => ({ r, n: score(r), i }));
  return [...scored.filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.i - b.i), ...scored.filter((x) => x.n === 0)].map((x) => x.r);
}

/** A touched path on another machine to a file here: the first candidate. */
/** The only working-tree files an edit that names no text may be placed in: the file as named, or the coder's own worktree named in its path. Never a suffix match in another repository. */
export function strictCandidates(file: string, roots: string[]): string[] {
  const out: string[] = [];
  const add = (p: string) => { if (!out.includes(p) && fs.existsSync(p)) out.push(p); };
  add(file);
  const parts = file.split("/").filter(Boolean);
  const parents = [...new Set(roots.map((r) => path.dirname(r)))];
  const rootBases = roots.map((r) => path.basename(r).toLowerCase());
  parts.slice(0, -1).forEach((seg, i) => { const g = seg.toLowerCase(); if (rootBases.some((b) => g === b || g.startsWith(`${b}-`))) for (const par of parents) add(path.join(par, ...parts.slice(i))); });
  return out;
}

export function localPath(file: string, roots: string[], known: string[]): string | null {
  return localCandidates(file, roots, known)[0] ?? null;
}

/** The text of a file that is in no working tree here: the registered repositories' head refs hold it. The longest tail of the path that `git show <ref>:<tail>` finds wins. */
export function textFromGit(file: string, repos: { path: string; ref: string | null }[]): string | null {
  // The longest tail first, across ALL repositories: a short shared tail (terraform/main.tf) in the first repository must not beat the full path in another.
  // Two repositories holding the same tail, shorter than the full path, is a tie: refused (null), never a guess.
  const parts = file.split("/").filter(Boolean);
  const order = repoOrder(file, repos).filter((r) => r.ref);
  const show = (r: { path: string; ref: string | null }, tail: string): string | null => { try { return execFileSync("git", ["-C", r.path, "show", `${r.ref}:${tail}`], { timeout: GIT_TIMEOUT_MS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 << 20 }); } catch { return null; } };
  for (let k = Math.min(parts.length, 8); k >= 1; k--) {
    const tail = parts.slice(parts.length - k).join("/");
    const hits = order.map((r) => show(r, tail)).filter((t): t is string => t !== null);
    if (hits.length === 0) continue;
    if (hits.length === 1 || k === parts.length) return hits[0]!;
    return null;   // the same shorter tail in several repositories: which one the edit was in is unknown
  }
  return null;
}

const readOrNull = (p: string | null): string | null => { if (!p) return null; try { return fs.readFileSync(p, "utf8"); } catch { return null; } };
/** The text an edit's code is shown from. A path that is not absolute was located through git: its text is the registered repository's head that holds it, tried before any
 * suffix match in a working tree (a suffix such as terraform/main.tf exists in other repositories). An absolute path is the file it was found in. Null when no source has it. */
export function sourceText(file: string, roots: string[], repos: { path: string; ref: string | null }[]): string | null {
  if (!path.isAbsolute(file)) {
    // Git decides (or refuses a tie); a working-tree suffix match is never used for a relative path: only the file as named.
    return textFromGit(file, repos) ?? readOrNull(strictCandidates(file, roots)[0] ?? null);
  }
  const local = localPath(file, roots, [file]);
  let t: string | null = null;
  try { if (local) t = fs.readFileSync(local, "utf8"); } catch { t = null; }
  if (t === null) t = textFromGit(file, repos);
  return t;
}

/** The lines of an edit: where its new text sits in the file as it is now. Every candidate file is tried (the same file name can exist in two repositories). Not found anywhere: the edit's own size (its snippet lines) is kept and `unlocated` is set, so a 18-line edit is never reported as a whole-file rewrite. */
function editRanges(candidates: string[], snippets: string[], file: string, repos: { path: string; ref: string | null }[] = []): { ranges: Range[]; local: string | null; lines: number } | null {
  const find = (text: string): Range[] | null => {
    const out: Range[] = [];
    for (const sn of snippets) {
      const i = text.indexOf(sn);
      if (i < 0) return null;
      const start = text.slice(0, i).split("\n").length;
      out.push([start, start + sn.replace(/\n$/, "").split("\n").length - 1]);
    }
    return out;
  };
  for (const local of candidates) {
    let text: string;
    try { text = fs.readFileSync(local, "utf8"); } catch { continue; }
    const r = find(text);
    if (r) return { ranges: r, local, lines: 0 };
  }
  // Not in any working tree here: the registered repositories' head refs may hold the new text (a removed worktree's commit).
  for (const repo of repoOrder(file, repos)) { const t = textFromGit(file, [repo]); const r = t === null ? null : find(t); if (r) return { ranges: r, local: null, lines: 0 }; }
  return null;   // unlocated: never placed at line 1
}

export function mergeTouches(sets: Sets, t: Touches, repoRoots: string[], notes?: string[], extra?: { unlocated?: Unlocated[]; repos?: { path: string; ref: string | null }[] }): Sets {
  const known = Object.keys(sets);
  const note = (n: string) => { if (notes && !notes.includes(n)) notes.push(n); };
  const add = (kind: "read" | "edit", touch: Touch) => {
    // A file the delegation assigned counts whatever its extension (yml, md, log...); anything else must be source code, or reads of logs and prose would flood the page.
    if (!known.some((k) => sameFile(k, touch.file, repoRoots)) && !isCodePath(touch.file)) return;
    const candidates = localCandidates(touch.file, repoRoots, known);
    let local: string | null = candidates[0] ?? null;
    let ranges = touch.ranges?.length ? touch.ranges : undefined;
    const keyOf = () => known.find((k) => sameFile(k, touch.file, repoRoots)) ?? local ?? touch.file;
    // An edit whose lines are not known is listed as unlocated (never counted, never placed at line 1). The file still gets its entry, so a created file is recognised.
    const unlocated = (lines: number, reason: Unlocated["reason"]) => { (sets[keyOf()] ??= { a: [], read: [], edit: [] }); extra?.unlocated?.push({ file: touch.file, lines, reason }); note("edit_unlocated"); };
    if (kind === "edit" && !ranges) {
      if (touch.snippets?.length) {
        const e = editRanges(candidates, touch.snippets, touch.file, extra?.repos);
        if (!e) { unlocated(touch.snippets.reduce((n, sn) => n + sn.replace(/\n$/, "").split("\n").length, 0), "snippet_not_found"); return; }
        // The edit is placed in the file it was found in: a git-located edit has no local file, and must not inherit the first candidate of another repository: ED-56-1 / ED-57-1).
        ranges = e.ranges; local = e.local;
      } else if (touch.bash) { unlocated(0, "bash_edit"); return; }
      else { local = strictCandidates(touch.file, repoRoots)[0] ?? null; if (!local) { unlocated(0, "file_missing"); return; } }   // no text, no range: only the named file or its own worktree
    }
    const key = keyOf();
    const s = (sets[key] ??= { a: [], read: [], edit: [] });
    if (!ranges?.length) {
      let n = 0;
      try { if (local) n = fs.readFileSync(local, "utf8").split("\n").length; } catch { /* unreadable */ }
      if (n > 0) ranges = [[1, n]];
      else if (kind === "read" && s.a.length) ranges = s.a;   // a whole-file read of a file no longer here covers what was assigned of it
      else { note("read_unlocated"); return; }               // never a fake line 1
    }
    s[kind] = norm([...s[kind], ...ranges]);
  };
  for (const r of t.reads) add("read", r);
  for (const e of t.edits) add("edit", e);
  return sets;
}

export class Attempts {
  constructor(private readonly db: Db, private readonly projectId: number) {}

  /** A delegation opens an attempt (one per send). */
  open(sendId: number, delegator: string, peer: string, at: string, siblings: { send_ids: number[]; code_send_ids: number[] } | undefined = undefined): void {
    // One attempt = the manager's messages, then the coder's report. A message sent while the coder still owes a report (also a re-opened, replayed attempt) belongs to that attempt.
    const all = siblings?.send_ids.length ? siblings.send_ids : [sendId];
    const cur = this.openOf(peer);
    if (cur) { for (const id of all) this.db.prepare("INSERT OR IGNORE INTO code_attempt_send (read_attempt_id, send_id) VALUES (?, ?)").run(cur.id, id); return; }
    // A message of sets opens one Code attempt per set of code sections (at most three); a message with no code set (or no sets) opens one attempt, as before.
    const make = siblings?.code_send_ids.length ? siblings.code_send_ids : [all[0]!];
    for (const id of make) {
      const no = (this.db.prepare("SELECT COUNT(*) AS n FROM code_attempt WHERE project_id = ? AND peer = ?").get(this.projectId, peer) as { n: number }).n + 1;
      this.db.prepare("INSERT OR IGNORE INTO code_attempt (project_id, send_id, peer, delegator, started_at, attempt_no) VALUES (?, ?, ?, ?, ?, ?)").run(this.projectId, id, peer, delegator, at, no);
    }
  }

  /** Every delegation of an attempt: the first send and the ones attached while it was open. */
  private sendIds(id: number, first: number): number[] {
    return [first, ...(this.db.prepare("SELECT send_id FROM code_attempt_send WHERE read_attempt_id = ? ORDER BY send_id").all(id) as { send_id: number }[]).map((r) => r.send_id)];
  }

  /** The references of all delegations of an attempt (a passage listed twice counts once). */
  refsOfAttempt(id: number, first: number): { doc: string; uuid: string }[] {
    const seen = new Set<string>(), out: { doc: string; uuid: string }[] = [];
    for (const sid of this.sendIds(id, first)) for (const r of this.refsOf(sid)) { const k = `${r.doc}\0${r.uuid}`; if (!seen.has(k)) { seen.add(k); out.push(r); } }
    return out;
  }

  /** The newest open attempt of a peer (its reply closes it). */
  /** The newest open attempt of the coder; with `notAfter` only an attempt that had begun by then (a reply cannot close a delegation that started after it was sent). */
  openOf(peer: string, notAfter?: string): { id: number; send_id: number; started_at: string; delegator: string } | undefined {
    const rows = this.db.prepare("SELECT read_attempt_id AS id, send_id, started_at, delegator FROM code_attempt WHERE project_id = ? AND peer = ? AND ended_at IS NULL ORDER BY read_attempt_id DESC").all(this.projectId, peer) as { id: number; send_id: number; started_at: string; delegator: string }[];
    return rows.find((r) => notAfter === undefined || Date.parse(r.started_at) <= Date.parse(notAfter));
  }

  /** qr reads of the peer inside the interval, as touched lines (the passage's own line blocks). */
  qrReads(peer: string, from: string, to: string): Touches["reads"] {
    const rows = this.db.prepare("SELECT DISTINCT doc, uuid FROM obs_read WHERE project_id = ? AND peer = ? AND ok = 1 AND verb IN ('read', 'verify') AND doc IS NOT NULL AND uuid IS NOT NULL AND at > ? AND at <= ?").all(this.projectId, peer, from, to) as { doc: string; uuid: string }[];
    const out: Touches["reads"] = [];
    for (const r of rows) {
      const sec = readSection(r.doc, r.uuid);
      if (sec) out.push({ file: sec.path, ranges: sec.blocks.map((b) => [b.start, b.start + b.lines.length - 1] as Range) });
    }
    return out;
  }

  refsOf(sendId: number): { doc: string; uuid: string }[] {
    return this.db.prepare("SELECT doc, uuid FROM obs_assignment WHERE project_id = ? AND send_id = ? ORDER BY id").all(this.projectId, sendId) as never;
  }

  private previousEdits(peer: string, beforeId: number): { edit: Sets; read: Sets } {
    const ids = this.db.prepare("SELECT read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND peer = ? AND read_attempt_id < ? AND ended_at IS NOT NULL ORDER BY read_attempt_id").all(this.projectId, peer, beforeId) as { id: number }[];
    const edit: Sets = {}, read: Sets = {};
    ids.forEach((r, i) => {
      for (const f of this.kinds(r.id)) {
        (read[f.file] ??= { a: [], read: [], edit: [] }).read = union(read[f.file]!.read, union(f.read, f.edit));
        if (i === ids.length - 1) (edit[f.file] ??= { a: [], read: [], edit: [] }).edit = f.edit;
      }
    });
    return { edit, read };
  }

  /** The stored line ranges of an attempt per file. Rows from before the range table are converted here, once. */
  kinds(id: number): FileResult[] {
    const legacy = this.db.prepare("SELECT sets_json FROM code_attempt WHERE read_attempt_id = ?").get(id) as { sets_json: string } | undefined;
    const has = this.db.prepare("SELECT 1 FROM code_attempt_range WHERE read_attempt_id = ? LIMIT 1").get(id);
    if (!has && legacy && legacy.sets_json !== "{}") {
      const { files, totals } = compute(JSON.parse(legacy.sets_json) as Sets);
      this.saveKinds(id, files);
      this.db.prepare("UPDATE code_attempt SET a_lines = ?, m_lines = ?, x_lines = ?, u_lines = ?, x_edit_lines = ?, edit_lines = ? WHERE read_attempt_id = ?").run(totals.a_lines, totals.m_lines, totals.x_lines, totals.u_lines, totals.x_edit_lines, totals.edit_lines, id);
      this.db.prepare("UPDATE code_attempt SET sets_json = '{}' WHERE read_attempt_id = ?").run(id);
    }
    const rows = this.db.prepare("SELECT file, kind, start_line, end_line FROM code_attempt_range WHERE read_attempt_id = ? ORDER BY file, start_line").all(id) as { file: string; kind: string; start_line: number; end_line: number }[];
    const by = new Map<string, FileResult>();
    for (const r of rows) {
      const f = by.get(r.file) ?? { file: r.file, a: [], touched: [], m: [], x: [], u: [], read: [], edit: [], xEdit: [], created: [] };
      const list = r.kind === "created" ? f.created! : r.kind === "matched" ? f.m : r.kind === "mismatched" ? f.x : r.kind === "unread" ? f.u : r.kind === "read" ? f.read : f.edit;
      list.push([r.start_line, r.end_line]); by.set(r.file, f);
    }
    let healed = false;
    for (const f of by.values()) {
      f.touched = union(f.read, f.edit); f.a = union(f.m, union(f.x.filter((r) => !intersect([r], f.read).length), f.u));
      // Rows stored by an older build can call a line unread although the same attempt read it, or call the unread rest of a partly read section mismatched. Reclassify from the stored assigned and read lines, so no stale colour or verdict survives.
      if (intersect(f.u, f.read).length || f.x.some((r) => !intersect([r], f.read).length)) { const c = classify(f.a, f.read); f.m = c.m; f.x = c.x; f.u = c.u; healed = true; }
      f.xEdit = subtract(f.edit, f.a);
    }
    const files = [...by.values()];
    if (healed) this.healCounts(id, files);
    return files;
  }

  /** A reject of an attempt with Unread lines (critical) must name them and why they do not matter. Applied at the tool; the human in the Web UI is exempt. */
  unreadGuard(id: number, reason: string): void {
    const r = this.db.prepare("SELECT u_lines FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { u_lines: number } | undefined;
    if (r && r.u_lines > 0 && !/\b\d+(-\d+)?\b|[\w./-]+\.[a-z]{1,5}\b|\b[0-9a-f]{7,40}\b/i.test(reason)) throw new UserError(`read attempt ${id} has ${r.u_lines} Unread line(s), which are critical: a reject must name the unread lines (for example 12-40 or the file) and why they do not matter. Otherwise replay.`);
  }

  /** What a decision rests on: the counts of the attempt at decision time. A later heal that changes them flags the decision. */
  private snapshot(id: number): Record<string, number> {
    const r = this.db.prepare("SELECT a_lines, m_lines, x_lines, u_lines, edit_lines, x_edit_lines, blind_edit_lines FROM code_attempt WHERE read_attempt_id = ?").get(id) as Record<string, number> | undefined;
    return r ?? {};
  }

  /** One row of the append-only decision log. */
  /** One announcement for the page: what landed or what was decided, in words (the pop-up behind it shows the rest). */
  private event(id: number, kind: "landed" | "verified" | "replayed" | "requeued", actor: "system" | "delegator" | "human"): void {
    const r = this.db.prepare("SELECT peer, attempt_no, send_id, replays, a_lines, m_lines, x_lines, u_lines, edit_lines, verdict FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { peer: string; attempt_no: number; send_id: number; replays: number; a_lines: number; m_lines: number; x_lines: number; u_lines: number; edit_lines: number; verdict: string } | undefined;
    if (!r) return;
    const box = this.boxOf(r.send_id), name = `${r.peer} attempt ${r.attempt_no}${box.box_no !== null ? ` (set ${box.box_no})` : ""}`;
    const who = actor === "human" ? "you" : actor === "system" ? "the system" : "the Code Manager";
    const msg = kind === "landed" ? `New Code attempt ${name} landed after ${r.peer}'s reply${r.replays ? ` (report after replay ${r.replays})` : ""}: ${r.m_lines} matched, ${r.x_lines} mismatched, ${r.u_lines} unread${r.edit_lines ? `, ${r.edit_lines} edited lines` : ""}${r.verdict === "verified" ? ", verified by the system" : ", waiting for review"}`
      : kind === "verified" ? `${name} verified by ${who}` : kind === "replayed" ? `${name} replayed by ${who}` : `${name} put back in the queue by ${who}`;
    this.db.prepare("INSERT INTO code_event (project_id, read_attempt_id, peer, kind, actor, message) VALUES (?, ?, ?, ?, ?, ?)").run(this.projectId, id, r.peer, kind, actor, msg);
  }

  /** The newest announcements first. */
  events(limit = 40): { id: number; read_attempt_id: number; peer: string; kind: string; actor: string; message: string; at: string }[] {
    return this.db.prepare("SELECT id, read_attempt_id, peer, kind, actor, message, at FROM code_event WHERE project_id = ? ORDER BY id DESC LIMIT ?").all(this.projectId, limit) as never;
  }

  private logDecision(id: number, actor: "delegator" | "human" | "system", action: string, reason: string | null, brief: string | null, checked: { ref: string; exists: boolean }[]): void {
    this.db.prepare("INSERT INTO attempt_decision (project_id, read_attempt_id, at, actor, action, reason, brief_change, evidence_json, checked_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(this.projectId, id, new Date().toISOString(), actor, action, reason, brief, JSON.stringify(this.snapshot(id)), JSON.stringify(checked));
    const kind = action === "reject" ? "verified" : action === "replay" ? "replayed" : action === "requeue" ? "requeued" : null;
    if (kind) this.event(id, kind, actor);
  }

  /** The decisions taken about an attempt, oldest first; `evidence_changed` marks one whose counts have since changed. */
  decisionLog(id: number): { at: string; actor: string; action: string; reason: string | null; brief_change: string | null; evidence: unknown; checked: unknown; evidence_changed: boolean }[] {
    return (this.db.prepare("SELECT at, actor, action, reason, brief_change, evidence_json, checked_json, evidence_stale FROM attempt_decision WHERE project_id = ? AND read_attempt_id = ? ORDER BY id").all(this.projectId, id) as { at: string; actor: string; action: string; reason: string | null; brief_change: string | null; evidence_json: string; checked_json: string; evidence_stale: number }[])
      .map((d) => ({ at: d.at, actor: d.actor, action: d.action, reason: d.reason, brief_change: d.brief_change, evidence: JSON.parse(d.evidence_json), checked: JSON.parse(d.checked_json), evidence_changed: d.evidence_stale === 1 }));
  }

  /** Bulk approvals without proof: of the actor's last 5 rejects, 3 or more name no artefact (sha, file, line range), or 3 or more were taken within 45 s of the one before. Null when the pattern is absent. */
  rubberStamp(actor: string): { count: number; text: string } | null {
    const rows = this.db.prepare("SELECT at, reason FROM attempt_decision WHERE project_id = ? AND actor = ? AND action = 'reject' ORDER BY id DESC LIMIT 5").all(this.projectId, actor) as { at: string; reason: string | null }[];
    if (rows.length < 3) return null;
    const artefact = /\b[0-9a-f]{7,40}\b|[\w./-]+\.[a-z]{1,5}(:\d+)?\b|\blines? ?\d+|\b\d+-\d+\b/i;
    const bare = rows.filter((r) => !artefact.test(r.reason ?? "")).length;
    const fast = rows.slice(0, -1).filter((r, i) => Date.parse(r.at) - Date.parse(rows[i + 1]!.at) < 45_000).length;
    const parts = [bare >= 3 ? `${bare} of the last ${rows.length} reasons name no artefact (a sha, file or line range)` : "", fast >= 3 ? `${fast} of the last ${rows.length} decisions came within 45 s of the one before` : ""].filter(Boolean);
    return parts.length ? { count: rows.length, text: `Possible bulk approval: ${parts.join("; ")}. Re-check the diffs, then amend the decisions with the proof you used (deal_with_mismatch action=amend).` } : null;
  }

  /** A reviewer's correction of tracked ranges, recorded beside the original (nothing is replaced). */
  correctRanges(id: number, file: string, kind: "read" | "edit", ranges: Range[], reason: string, actor: string): { corrections: number } {
    const r = this.db.prepare("SELECT 1 FROM code_attempt WHERE project_id = ? AND read_attempt_id = ? AND ended_at IS NOT NULL").get(this.projectId, id);
    if (!r) throw new UserError(`no closed read attempt ${id} in this project`);
    const clean = norm(ranges);
    if (!clean.length) throw new UserError("give at least one valid line range [start, end] with start <= end");
    if (reason.trim().length < 15) throw new UserError("the reason needs at least 15 characters: what the tracked ranges got wrong");
    this.db.prepare("INSERT INTO attempt_correction (project_id, read_attempt_id, at, actor, file, kind, ranges_json, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(this.projectId, id, new Date().toISOString(), actor, file, kind, JSON.stringify(clean), reason.trim().slice(0, 1000));
    return { corrections: (this.db.prepare("SELECT COUNT(*) AS n FROM attempt_correction WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { n: number }).n };
  }

  corrections(id: number): { at: string; actor: string; file: string; kind: string; ranges: Range[]; reason: string }[] {
    return (this.db.prepare("SELECT at, actor, file, kind, ranges_json, reason FROM attempt_correction WHERE project_id = ? AND read_attempt_id = ? ORDER BY id").all(this.projectId, id) as { at: string; actor: string; file: string; kind: string; ranges_json: string; reason: string }[]).map((c) => ({ at: c.at, actor: c.actor, file: pathTail(c.file), kind: c.kind, ranges: JSON.parse(c.ranges_json) as Range[], reason: c.reason }));
  }

  /** Heals one closed attempt now (kinds() reclassifies a stale file and rewrites the counts). */
  healOne(id: number): void { if (this.db.prepare("SELECT 1 FROM code_attempt WHERE project_id = ? AND read_attempt_id = ? AND ended_at IS NOT NULL").get(this.projectId, id)) this.kinds(id); }

  /** Heals every closed attempt whose stored ranges call a line unread although the same file's read ranges cover it. Cheap when nothing is stale; runs once per process. */
  private healed = false;
  healStale(): number {
    if (this.healed) return 0;
    this.healed = true;
    const ids = this.db.prepare(`SELECT DISTINCT u.read_attempt_id AS id FROM code_attempt_range u JOIN code_attempt_range r ON r.read_attempt_id = u.read_attempt_id AND r.file = u.file AND r.kind = 'read' AND u.kind = 'unread' AND r.start_line <= u.end_line AND r.end_line >= u.start_line JOIN code_attempt a ON a.read_attempt_id = u.read_attempt_id WHERE a.project_id = ?`).all(this.projectId) as { id: number }[];
    for (const i of ids) this.kinds(i.id);
    // Attempts reclassified by an older build stay in the queue although they are perfect: verify them once.
    for (const q of this.db.prepare("SELECT read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND ended_at IS NOT NULL AND verdict = 'in_queue' AND superseded_by IS NULL").all(this.projectId) as { id: number }[]) this.autoVerify(q.id);
    return ids.length;
  }

  /** A perfectly matched attempt that is still in the queue (it was closed with other counts and reclassified later) becomes verified, by the system, with a log row. Returns whether it changed. */
  autoVerify(id: number): boolean {
    const r = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as Row | undefined;
    if (!r || r.verdict !== "in_queue" || !Attempts.perfect(r)) return false;
    this.db.prepare("UPDATE code_attempt SET verdict = 'verified' WHERE project_id = ? AND read_attempt_id = ?").run(this.projectId, id);
    this.logDecision(id, "system", "reject", "Auto-verified: no Unread line, under 10 Mismatched lines and no edit problem after the attempt was reclassified.", null, []);
    return true;
  }

  /** The stored counts of an attempt, recomputed from its (reclassified) ranges; the ranges are rewritten. */
  private healCounts(id: number, files: FileResult[]): void {
    const t = { a: 0, m: 0, x: 0, u: 0, xe: 0, e: 0 };
    for (const f of files) { t.a += count(f.a); t.m += count(f.m); t.x += count(f.x); t.u += count(f.u); t.xe += count(f.xEdit); t.e += count(f.edit); }
    this.saveKinds(id, files);
    this.db.prepare("UPDATE code_attempt SET a_lines = ?, m_lines = ?, x_lines = ?, u_lines = ?, x_edit_lines = ?, edit_lines = ? WHERE read_attempt_id = ?").run(t.a, t.m, t.x, t.u, t.xe, t.e, id);
    this.autoVerify(id);
    // A decision made on the old counts is marked, so the decider is told to amend it.
    for (const d of this.db.prepare("SELECT id, evidence_json FROM attempt_decision WHERE project_id = ? AND read_attempt_id = ?").all(this.projectId, id) as { id: number; evidence_json: string }[]) {
      const e = JSON.parse(d.evidence_json) as Record<string, number>;
      if (e.m_lines !== t.m || e.u_lines !== t.u || e.x_lines !== t.x) this.db.prepare("UPDATE attempt_decision SET evidence_stale = 1 WHERE id = ?").run(d.id);
    }
  }

  private saveKinds(id: number, files: FileResult[]): void {
    this.db.prepare("DELETE FROM code_attempt_range WHERE read_attempt_id = ?").run(id);
    const ins = this.db.prepare("INSERT INTO code_attempt_range (read_attempt_id, file, kind, start_line, end_line, edit_no) VALUES (?, ?, ?, ?, ?, ?)");
    for (const f of files) for (const [kind, rs] of [["matched", f.m], ["mismatched", f.x], ["unread", f.u], ["read", f.read], ["created", f.created ?? []]] as [string, Range[]][]) for (const [a, b] of norm(rs)) ins.run(id, f.file, kind, a, b, null);
    let no = 0;   // edit ids: numbered in the order (file, start line) among the attempt's edited ranges
    for (const f of [...files].sort((p, q) => (p.file < q.file ? -1 : p.file > q.file ? 1 : 0))) for (const [a, b] of norm(f.edit)) ins.run(id, f.file, "edit", a, b, ++no);
  }

  /** The coder's report closes the attempt (or the replay of it): sets are built from the delegations' references and every touch signal, then stored with their counts. A re-opened (replayed) attempt keeps its Matched and recomputes Mismatched and Unread from the reads after the replay. */
  close(peer: string, at: string, extra: Touches | undefined, roots: string[] = [], repos: { path: string; ref: string | null }[] = []): { id: number; summary: Summary } | null {
    return this.closeAll(peer, at, extra, roots, repos).at(-1) ?? null;
  }

  /** One report closes every attempt of the newest message (a message of sets opens one attempt per set of code sections), oldest first. Each attempt is judged against its own set: lines the coder touched inside a SIBLING set's assignment are left out of it, so reading set 2 is not a mismatch of set 1. */
  closeAll(peer: string, at: string, extra: Touches | undefined, roots: string[] = [], repos: { path: string; ref: string | null }[] = []): { id: number; summary: Summary }[] {
    const newest = this.openOf(peer, at);
    if (!newest) return [];
    const batch = this.db.prepare("SELECT read_attempt_id AS id, send_id, started_at, delegator FROM code_attempt WHERE project_id = ? AND peer = ? AND ended_at IS NULL AND started_at = ? ORDER BY read_attempt_id").all(this.projectId, peer, newest.started_at) as { id: number; send_id: number; started_at: string; delegator: string }[];
    const out: { id: number; summary: Summary }[] = [];
    for (const open of batch) {
      const sib: Sets[] = batch.filter((o) => o.id !== open.id).map((o) => assignedFromRefs(this.refsOfAttempt(o.id, o.send_id)).sets);
      const r = this.closeOne(open, peer, at, extra, roots, repos, sib);
      if (r) out.push(r);
    }
    return out;
  }

  private closeOne(open: { id: number; send_id: number; started_at: string; delegator: string }, peer: string, at: string, extra: Touches | undefined, roots: string[], repos: { path: string; ref: string | null }[], siblings: Sets[]): { id: number; summary: Summary } | null {
    const head = this.db.prepare("SELECT replay_started_at, replays, replay_message, replay_reason, replay_brief, replay_actor FROM code_attempt WHERE read_attempt_id = ?").get(open.id) as { replay_started_at: string | null; replays: number; replay_message: string | null; replay_reason: string | null; replay_brief: string | null; replay_actor: string | null };
    const reopened = head.replay_started_at !== null;
    const { sets, unreadable } = assignedFromRefs(this.refsOfAttempt(open.id, open.send_id));
    const signals: string[] = [];
    const qr = this.qrReads(peer, reopened ? head.replay_started_at! : open.started_at, at);
    if (qr.length) signals.push("qr");
    if (extra && (extra.reads.length || extra.edits.length)) signals.push("transcript");
    const notes: string[] = [];
    const unlocated: Unlocated[] = [];
    mergeTouches(sets, { reads: [...qr, ...(extra?.reads ?? [])], edits: extra?.edits ?? [] }, roots, notes, { unlocated, repos });
    signals.push(...notes);
    if ((extra?.unseen ?? 0) > 0) signals.push("bash_edit_unseen");
    for (const sib of siblings) for (const [sk, sv] of Object.entries(sib)) {
      const key = Object.keys(sets).find((k) => sameFile(k, sk, roots));
      if (!key) continue;
      const only = subtract(sv.a, sets[key]!.a);   // sibling lines that this set did not assign itself
      sets[key]!.read = subtract(sets[key]!.read, only); sets[key]!.edit = subtract(sets[key]!.edit, only);
    }
    const newRead: Record<string, Range[]> = {}, newEdit: Record<string, Range[]> = {};
    for (const [k, v] of Object.entries(sets)) { newRead[k] = v.read; newEdit[k] = v.edit; }
    // A re-opened attempt adds the reads, edits and created files of its earlier part.
    const created: Record<string, Range[]> = {};
    if (reopened) {
      for (const f of this.kinds(open.id)) {
        const key = Object.keys(sets).find((k) => sameFile(k, f.file, roots)) ?? f.file;
        const t = (sets[key] ??= { a: [], read: [], edit: [] });
        t.read = union(t.read, f.read); t.edit = union(t.edit, f.edit);
        if (f.created?.length) created[key] = norm([...(created[key] ?? []), ...f.created]);
      }
    }
    // A file the Receiver CREATED in this interval cannot have been read first, so its lines are neither blind edits nor edits outside the assignment. A touch says so (`created`), or it is a whole-file write (no ranges, no snippets) of a file nobody read, assigned or touched before and that is not here to be found.
    const prev = this.previousEdits(peer, open.id);
    for (const e of extra?.edits ?? []) {
      const key = Object.keys(sets).find((k) => sameFile(k, e.file, roots));
      if (!key) continue;
      const wholeWrite = !e.ranges?.length && !e.snippets?.length && !localPath(e.file, roots, [key]);
      const fs_ = sets[key]!;
      if (e.created === true || (wholeWrite && !fs_.a.length && !fs_.read.length && !prev.read[key] && !prev.edit[key])) { created[key] = norm([...(created[key] ?? []), ...(newEdit[key] ?? [])]); }
    }
    for (const [k, rs] of Object.entries(created)) { sets[k]!.edit = subtract(sets[k]!.edit, rs); newEdit[k] = subtract(newEdit[k] ?? [], rs); }
    // A whole-file write of a file that is not here and that nobody read is a created file, not an unlocated edit.
    const lost = unlocated.filter((u) => !Object.keys(created).some((k) => sameFile(k, u.file, roots)));
    if (lost.length) {
      const ins = this.db.prepare("INSERT INTO code_attempt_unlocated (read_attempt_id, file, lines, reason) VALUES (?, ?, ?, ?)");
      for (const u of lost) ins.run(open.id, u.file, u.lines, u.reason);
    }
    if (Object.keys(created).length) signals.push("created_files");
    const { files, totals } = compute(sets);
    if (reopened) {   // Mismatched is rebuilt from scratch: only the lines read after the replay and outside the assignment
      totals.x_lines = 0; totals.files_x = 0;
      for (const f of files) { f.x = subtract(newRead[f.file] ?? [], f.a); totals.x_lines += count(f.x); if (f.x.length) totals.files_x++; }
    }
    const score = (edits: (f: FileResult) => Range[]) => {
      let blind = 0, rework = 0, critical = 0, prodEdit = 0, outside = 0, edit = 0, testTouched = 0;
      for (const f of files) {
        const e = edits(f);
        if (!e.length) continue;
        const seen = union(prev.read[f.file]?.read ?? [], sets[f.file]!.read);
        blind += count(subtract(e, seen)); rework += count(intersect(e, prev.edit[f.file]?.edit ?? [])); outside += count(subtract(e, f.a)); edit += count(e);
        if (isTest(f.file)) testTouched = 1; else { critical += count(subtract(e, f.a)); prodEdit += count(e); }
      }
      return { blind, rework, critical, prodEdit, outside, edit, testTouched };
    };
    const whole = score((f) => f.edit), interval = score((f) => newEdit[f.file] ?? []);
    const testFiles = (Object.keys(created).some((k) => isTest(k)) ? 1 : 0) || (files.some((f) => isTest(f.file) && f.touched.length) ? 1 : 0);
    const touchedTest = whole.testTouched || testFiles;
    this.db.prepare(`UPDATE code_attempt SET ended_at = ?, sets_json = '{}', a_lines = ?, m_lines = ?, x_lines = ?, u_lines = ?, x_edit_lines = ?, edit_lines = ?, blind_edit_lines = ?, rework_lines = ?, critical_x_edit_lines = ?, test_touched = ?, signals = ?, replay_started_at = NULL, replay_message = NULL, replay_reason = NULL, replay_brief = NULL, replay_actor = NULL WHERE read_attempt_id = ?`)
      .run(at, totals.a_lines, totals.m_lines, totals.x_lines, totals.u_lines, whole.outside, totals.edit_lines, whole.blind, whole.rework, whole.critical, touchedTest, signals.join(","), open.id);
    for (const [k, rs] of Object.entries(created)) { const f = files.find((x) => x.file === k); if (f) f.created = rs; else files.push({ file: k, a: [], touched: rs, m: [], x: [], u: [], read: [], edit: [], xEdit: [], created: rs }); }
    this.saveKinds(open.id, files);
    this.db.prepare("UPDATE code_attempt SET ended_at = ?, superseded_by = ? WHERE project_id = ? AND peer = ? AND ended_at IS NULL AND read_attempt_id < ?").run(at, open.id, this.projectId, peer, open.id);
    // Replay history: entry 0 is the first report; entry n is the report after replay n, with that interval's edit checks.
    const checks = { edit_lines: interval.edit, outside: interval.outside, blind: interval.blind, rework: interval.rework, no_test: interval.edit > 0 && !interval.testTouched && !testFiles, created_files: Object.keys(created).length };
    this.db.prepare("INSERT INTO attempt_replay (project_id, read_attempt_id, no, started_at, ended_at, message, reason, brief_change, actor, a_lines, m_lines, x_lines, u_lines, edit_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(this.projectId, open.id, head.replays, reopened ? head.replay_started_at : open.started_at, at, head.replay_message, head.replay_reason, head.replay_brief, head.replay_actor, totals.a_lines, totals.m_lines, totals.x_lines, totals.u_lines, JSON.stringify(checks));
    const row = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE read_attempt_id = ?").get(open.id) as Row;
    this.db.prepare("UPDATE code_attempt SET verdict = ? WHERE read_attempt_id = ?").run(Attempts.perfect(row) ? "verified" : "in_queue", open.id);
    this.event(open.id, "landed", "system");
    if (Attempts.perfect(row)) this.event(open.id, "verified", "system");   // nothing needed a decision
    const a = this.get(open.id)!;
    return { id: open.id, summary: { ...a.summary, unreadable, prod_edit_lines: whole.prodEdit } };
  }

  /** The replay history of an attempt, oldest first. Entry 0 is the first report. */
  replayHistory(id: number): { no: number; started_at: string; ended_at: string; message: string | null; reason: string | null; brief_change: string | null; actor: string | null; lines: { assigned: number; matched: number; mismatched: number; unread: number }; edits: Record<string, number | boolean> }[] {
    return (this.db.prepare("SELECT no, started_at, ended_at, message, reason, brief_change, actor, a_lines, m_lines, x_lines, u_lines, edit_json FROM attempt_replay WHERE project_id = ? AND read_attempt_id = ? ORDER BY no, id").all(this.projectId, id) as { no: number; started_at: string; ended_at: string; message: string | null; reason: string | null; brief_change: string | null; actor: string | null; a_lines: number; m_lines: number; x_lines: number; u_lines: number; edit_json: string }[])
      .map((h) => ({ no: h.no, started_at: h.started_at, ended_at: h.ended_at, message: h.message, reason: h.reason, brief_change: h.brief_change, actor: h.actor, lines: { assigned: h.a_lines, matched: h.m_lines, mismatched: h.x_lines, unread: h.u_lines }, edits: JSON.parse(h.edit_json) as Record<string, number | boolean> }));
  }

  get(id: number): { summary: Summary } | undefined {
    const r = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as Row | undefined;
    return r ? { summary: summarize(r) } : undefined;
  }

  /** What the Web UI lists: every attempt of a Receiver (newest last), or the Receivers when none is named. */
  list(peer?: string): unknown {
    this.healStale();
    if (!peer) return { receivers: this.db.prepare("SELECT peer, COUNT(*) AS attempts, SUM(ended_at IS NULL) AS open FROM code_attempt WHERE project_id = ? GROUP BY peer ORDER BY MAX(read_attempt_id) DESC").all(this.projectId) };
    for (const o of this.db.prepare("SELECT read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND peer = ? AND sets_json != '{}'").all(this.projectId, peer) as { id: number }[]) this.kinds(o.id);   // rows from before the range table are converted first
    const rows = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND peer = ? ORDER BY read_attempt_id").all(this.projectId, peer) as Row[];
    return { peer, attempts: rows.map((r) => ({ ...summarize(r), ...this.boxOf(r.send_id), requires_no_commits: this.commitFlag(r.id, r.send_id), idle: this.idleOf(peer, r.id, r.send_id), decisions: this.decisionLog(r.id).slice(-6), history: this.replayHistory(r.id).slice(-20), edits: { edit_lines: r.edit_lines, outside: r.x_edit_lines, blind: r.blind_edit_lines, rework: r.rework_lines, rework_share: r.edit_lines > 0 ? Math.round((100 * r.rework_lines) / r.edit_lines) : 0, no_test: r.edit_lines > 0 && !r.test_touched, created_files: (r.signals ?? "").includes("created_files") }, severity: r.ended_at && !r.superseded_by && r.verdict === "in_queue" && !Attempts.perfect(r) && (r.a_lines > 0 || r.x_lines > 0) ? this.alertSeverity(r.id) : null, files: this.kinds(r.id).map((f) => ({ file: f.file, name: path.basename(f.file), m: count(f.m), x: count(f.x), u: count(f.u) })) })) };
  }

  /** The set (outer box) an attempt was made for: its number and description, and the message it belongs to. Nulls for an attempt of a flat send. */
  /** 1 when the attempt's delegation needs no commit (the default), 0 when it requires one; the latest message of the attempt decides, like the final-report check. */
  commitFlag(id: number, first: number): number {
    const ids = this.sendIds(id, first);
    return (this.db.prepare(`SELECT requires_no_commits AS f FROM obs_send WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 1`).get(...ids) as { f: number } | undefined)?.f ?? 1;
  }

  /** The idle-fault state of the delegation an attempt belongs to, shown on its card only for the latest attempt of that Authority and coder: the tracker's alerts out of two, and whether the system closed the channel after the second alert failed. */
  idleOf(peer: string, id: number, first: number): { alerts: number; max: number; closed_by_system: boolean } | null {
    const ids = this.sendIds(id, first);
    const d = this.db.prepare("SELECT delegator FROM obs_send WHERE id = ?").get(first) as { delegator: string } | undefined;
    if (!d) return null;
    const latest = (this.db.prepare("SELECT MAX(id) AS m FROM obs_send WHERE project_id = ? AND peer = ? AND delegator = ?").get(this.projectId, peer, d.delegator) as { m: number }).m;
    if (Math.max(...ids) !== latest) return null;
    const t = this.db.prepare("SELECT alerts FROM obs_idle_tracker WHERE project_id = ? AND peer = ? AND delegator = ? ORDER BY begun DESC LIMIT 1").get(this.projectId, peer, d.delegator) as { alerts: number } | undefined;
    const sentAt = (this.db.prepare("SELECT at FROM obs_send WHERE id = ?").get(first) as { at: string }).at;
    const forced = this.db.prepare("SELECT 1 AS x FROM obs_alert WHERE project_id = ? AND rule = 'delegation_force_closed' AND peer = ? AND delegator = ? AND at >= ? LIMIT 1").get(this.projectId, peer, d.delegator, sentAt);
    if (!t && !forced) return null;
    return { alerts: t?.alerts ?? 0, max: 2, closed_by_system: !!forced };
  }

  boxOf(sendId: number): { box_no: number | null; box_desc: string | null; group_id: number | null } {
    return (this.db.prepare("SELECT box_no, box_desc, group_id FROM obs_send WHERE id = ?").get(sendId) as { box_no: number | null; box_desc: string | null; group_id: number | null } | undefined) ?? { box_no: null, box_desc: null, group_id: null };
  }

  /** The pop-up of one file: every matched (green), mismatched (red) and unread (yellow) line with its code, and the extraction's sub-sections (each its own part number) read from qr. */
  codeRows(id: number, file: string, roots: string[], repos: { path: string; ref: string | null }[] = []): { file: string; rows: { no: number; text: string; state: "m" | "x" | "u"; part: number }[]; parts: { start: number; end: number; comment: string }[]; missing: boolean } | null {
    const f = this.kinds(id).find((k) => k.file === file);
    if (!f) return null;
    const row = this.db.prepare("SELECT send_id FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { send_id: number } | undefined;
    const parts: { start: number; end: number; comment: string }[] = [];
    for (const r of row ? this.refsOfAttempt(id, row.send_id) : []) {
      const sec = readSection(r.doc, r.uuid);
      if (sec && sameFile(sec.path, file)) for (const b of sec.blocks) parts.push({ start: b.start, end: b.start + b.lines.length - 1, comment: b.comment });
    }
    const local = localPath(file, roots, [file]);
    let lines: string[] | null = null;
    try { if (local) lines = fs.readFileSync(local, "utf8").split("\n"); } catch { lines = null; }
    if (!lines) { const t = textFromGit(file, repos); if (t !== null) lines = t.split("\n"); }
    if (!lines) return { file, rows: [], parts, missing: true };
    const rows: { no: number; text: string; state: "m" | "x" | "u"; part: number }[] = [];
    for (const [state, rs] of [["m", f.m], ["x", f.x], ["u", f.u]] as ["m" | "x" | "u", Range[]][]) for (const [a, b] of rs) for (let n = a; n <= Math.min(b, lines.length) && rows.length < 3000; n++) rows.push({ no: n, text: lines[n - 1]!, state, part: parts.findIndex((p) => n >= p.start && n <= p.end) });
    rows.sort((p, q) => p.no - q.no);
    return { file, rows, parts, missing: false };
  }

  /** Every edited range of an attempt with its id (ED-<attempt>-<no>) and which edit checks it raises. Numbering matches saveKinds: files sorted, then start line. */
  editList(id: number): { edit_id: string; file: string; start: number; end: number; lines: number; outside: number; blind: number; rework: number }[] {
    const row = this.db.prepare("SELECT peer FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { peer: string } | undefined;
    if (!row) return [];
    const prev = this.previousEdits(row.peer, id);
    const out: ReturnType<Attempts["editList"]> = [];
    let no = 0;
    for (const f of [...this.kinds(id)].sort((p, q) => (p.file < q.file ? -1 : p.file > q.file ? 1 : 0))) {
      const blind = subtract(f.edit, union(prev.read[f.file]?.read ?? [], f.read)), rework = intersect(f.edit, prev.edit[f.file]?.edit ?? []);
      for (const r of norm(f.edit)) out.push({ edit_id: `ED-${id}-${++no}`, file: f.file, start: r[0], end: r[1], lines: r[1] - r[0] + 1, outside: count(intersect([r], f.xEdit)), blind: count(intersect([r], blind)), rework: count(intersect([r], rework)) });
    }
    return out;
  }

  /** fetch_edits_diagnosis: the edited ranges named by id (all of the attempt's when none are named): where, which checks they raise, and the code. */
  editsDiagnosis(id: number, ids: string[] | undefined, roots: string[], repos: { path: string; ref: string | null }[] = []): unknown {
    const r = this.db.prepare("SELECT peer, ended_at FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { peer: string; ended_at: string | null } | undefined;
    if (!r) throw new UserError(`no read attempt ${id} in this project`);
    if (!r.ended_at) throw new UserError(`read attempt ${id} is still open: ${r.peer} has not replied yet`);
    this.healOne(id);
    const all = this.editList(id);
    const want = ids?.length ? ids : all.map((e) => e.edit_id);
    const unknown = want.filter((w) => !all.some((e) => e.edit_id === w) && !/^ED-\d+-U\d+$/.test(w));
    if (unknown.length) throw new UserError(`unknown edit id(s) for read attempt ${id}: ${unknown.join(", ")}. This attempt has ${all.length} edit(s): ${all.map((e) => e.edit_id).slice(0, 30).join(", ")}`);
    let budget = 120;
    const cache = new Map<string, string[] | null>();
    const lines = (file: string): string[] | null => {
      if (cache.has(file)) return cache.get(file)!;
      const text = sourceText(file, roots, repos);
      const t = text === null ? null : text.split("\n");
      cache.set(file, t); return t;
    };
    const edits = all.filter((e) => want.includes(e.edit_id)).map((e) => {
      const flags = [e.outside ? `outside the assignment (${e.outside} lines)` : "", e.blind ? `blind: never read (${e.blind} lines)` : "", e.rework ? `rework: edited in the previous attempt too (${e.rework} lines)` : ""].filter(Boolean);
      const t = lines(e.file), take = Math.max(0, Math.min(e.lines, budget)); budget -= take;
      return { edit_id: e.edit_id, file: e.file, range: `${e.start}-${e.end}`, lines: e.lines, flags: flags.length ? flags : ["inside the assignment, read first, new lines"], code: t && take ? t.slice(e.start - 1, e.start - 1 + take).map((x, i) => `${e.start + i}: ${x}`).join("\n") : undefined, ...(take < e.lines ? { code_cut: true } : {}) };
    });
    const unlocated = (this.db.prepare("SELECT file, lines, reason FROM code_attempt_unlocated WHERE read_attempt_id = ? ORDER BY id").all(id) as { file: string; lines: number; reason: string }[]).map((u, i) => ({ edit_id: `ED-${id}-U${i + 1}`, file: u.file, lines: u.lines || undefined, reason: u.reason === "snippet_not_found" ? "the edited text was not found in any file here or in a repository head" : u.reason === "bash_edit" ? "changed by a Bash command; the lines are not known" : "a whole-file write of a file that is not here" }));
    return { read_attempt_id: id, receiver: r.peer, edits, ...(unlocated.length ? { unlocated } : {}), note: "outside = lines the brief did not assign; blind = lines edited without having been read in this or an earlier attempt; rework = lines the previous attempt edited too. Code shows at most 120 lines over the whole answer; name edit_ids to see the rest." };
  }

  /** The pop-up of an edit check: which lines the coder edited that raised "outside the assignment", "blind edit" or "rework", per file, with their code. Same rules as close(). */
  editRows(id: number, kind: "outside" | "blind" | "rework", roots: string[], repos: { path: string; ref: string | null }[] = []): { kind: string; why: string; total: number; files: { file: string; name: string; ranges: Range[]; count: number; rows: { no: number; text: string }[]; missing: boolean; cut: boolean }[] } | null {
    const row = this.db.prepare("SELECT peer FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as { peer: string } | undefined;
    if (!row) return null;
    const prev = this.previousEdits(row.peer, id);
    const why = { outside: "Lines the coder edited in code that the brief did not assign.", blind: "Lines the coder edited without ever reading them, in this or an earlier attempt.", rework: "Lines the coder edited that the previous attempt had edited too." }[kind];
    const files: { file: string; name: string; ranges: Range[]; count: number; rows: { no: number; text: string }[]; missing: boolean; cut: boolean }[] = [];
    for (const f of this.kinds(id)) {
      const rs = kind === "outside" ? f.xEdit : kind === "blind" ? subtract(f.edit, union(prev.read[f.file]?.read ?? [], f.read)) : intersect(f.edit, prev.edit[f.file]?.edit ?? []);
      if (!rs.length) continue;
      const local = localPath(f.file, roots, [f.file]);
      let lines: string[] | null = null;
      try { if (local) lines = fs.readFileSync(local, "utf8").split("\n"); } catch { lines = null; }
      if (!lines) { const t = textFromGit(f.file, repos); if (t !== null) lines = t.split("\n"); }
      const rows: { no: number; text: string }[] = [];
      let cut = false;
      if (lines) for (const [a, b] of rs) for (let n = a; n <= Math.min(b, lines.length); n++) { if (rows.length >= 400) { cut = true; break; } rows.push({ no: n, text: lines[n - 1]! }); }
      files.push({ file: f.file, name: path.basename(f.file), ranges: rs, count: count(rs), rows, missing: !lines, cut });
    }
    files.sort((x, y) => y.count - x.count);
    return { kind, why, total: files.reduce((n, f) => n + f.count, 0), files };
  }

  /** A perfectly matched attempt (assigned lines all read, nothing outside) needs no decision. */
  /** Under this many mismatched lines (over the whole attempt) a mismatch is little: not flagged, and it does not stop verification. */
  static readonly LITTLE = 10;
  /** An edit problem blocks automatic verification: edits outside the assignment, blind edits, or rework (most edited lines were edited in the previous attempt). A missing test is only a note. */
  static blocked(r: Row): boolean { return r.x_edit_lines > 0 || r.blind_edit_lines > 0 || (r.edit_lines > 0 && r.rework_lines / r.edit_lines > 0.5); }
  /** Verified without a decision: lines were assigned, none is Unread, fewer than 10 are Mismatched, and no edit problem. */
  static perfect(r: Row): boolean { return r.ended_at !== null && r.a_lines > 0 && r.u_lines === 0 && r.x_lines < Attempts.LITTLE && !Attempts.blocked(r); }

  /** The Creator's (or the human's) decision on a mismatched attempt. reject: examined and approved ("verified"). replay: queue a fork of the reading request to the same Receiver ("resent" once it is delivered). */
  dealWithMismatch(id: number, action: "reject" | "replay" | "amend" | "requeue", roots: string[] = [], note?: { reason: string; brief_change: "none" | "over_assigned" | "under_assigned" | "both" }, ctx: DecisionCtx = {}): unknown {
    this.healOne(id);
    const checked = ctx.evidence?.length ? checkEvidence(ctx.evidence, roots, ctx.repos ?? []) : [];
    const log = (act: "reject" | "replay" | "amend" | "requeue") => this.logDecision(id, ctx.actor ?? "delegator", act, note?.reason ?? null, note?.brief_change ?? null, checked);
    const missing = checked.filter((c) => !c.exists).map((c) => c.ref);
    const evidenceNote = checked.length ? { evidence_checked: checked, ...(missing.length ? { evidence_warning: `not found at decision time: ${missing.join(", ")}` } : {}) } : {};
    const r = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as Row | undefined;
    if (!r) throw new UserError(`no read attempt ${id} in this project`);
    if (!r.ended_at) throw new UserError(`read attempt ${id} is still open: ${r.peer} has not replied yet`);
    if (r.superseded_by) return { read_attempt_id: id, result: `superseded by read attempt ${r.superseded_by}: ${r.peer} replied later, so this one was closed without a reply of its own`, verdict: "superseded" };
    if (action === "requeue") {
      if (r.verdict !== "verified" && r.verdict !== "resent") throw new UserError(`re-queue is only for verified or resent attempts; read attempt ${id} is "${r.verdict}"`);
      if (!note?.reason) throw new UserError("requeue needs a reason of at least 15 characters: why the earlier decision should be taken again");
      // A clean slate: the manager's note, its brief_change, every decision-log row, the replay history and any waiting replay are deleted; the latest numbers become Replay 0. Range corrections describe the tracked data, not a decision, so they stay.
      const gone = this.db.prepare("DELETE FROM attempt_decision WHERE project_id = ? AND read_attempt_id = ?").run(this.projectId, id).changes;
      const hist = this.db.prepare("DELETE FROM attempt_replay WHERE project_id = ? AND read_attempt_id = ?").run(this.projectId, id).changes;
      this.db.prepare("UPDATE code_attempt SET verdict = 'in_queue', decision_reason = NULL, brief_change = NULL, replay_text = NULL, replay_requested_at = NULL, replays = 0, replay_started_at = NULL, last_alert_at = ? WHERE project_id = ? AND read_attempt_id = ?").run(new Date().toISOString(), this.projectId, id);
      const cur = this.db.prepare("SELECT * FROM code_attempt WHERE read_attempt_id = ?").get(id) as Row;
      this.db.prepare("INSERT INTO attempt_replay (project_id, read_attempt_id, no, started_at, ended_at, a_lines, m_lines, x_lines, u_lines, edit_json) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)").run(this.projectId, id, cur.started_at, cur.ended_at, cur.a_lines, cur.m_lines, cur.x_lines, cur.u_lines, JSON.stringify({ edit_lines: cur.edit_lines, outside: cur.x_edit_lines, blind: cur.blind_edit_lines, rework: cur.rework_lines, no_test: cur.edit_lines > 0 && !cur.test_touched, created_files: 0 }));
      this.event(id, "requeued", ctx.actor ?? "delegator");   // the requeue deletes its own log rows, so it is announced here
      return { read_attempt_id: id, result: `back in the queue with a clean slate: the manager's note, its brief_change, ${gone} decision-log entr${gone === 1 ? "y" : "ies"} and ${hist} replay-history entr${hist === 1 ? "y" : "ies"} were deleted; the latest numbers are now Replay 0; reminders restart`, verdict: "in_queue", deleted: { note: r.decision_reason ?? null, brief_change: r.brief_change ?? null, decisions: gone, replay_history: hist }, ...evidenceNote };
    }
    if (action === "amend") {
      if (r.verdict !== "verified" || (!r.decision_reason && !r.brief_change)) throw new UserError(`read attempt ${id} has no recorded decision to amend (amend corrects the note of a verified attempt)`);
      if (!note?.reason) throw new UserError("amend needs a reason of at least 15 characters: what was wrong in the earlier note");
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const reason = `${r.decision_reason ?? ""}\n[correction ${stamp}Z] ${note.reason}`.trim();
      const change = note.brief_change !== "none" ? note.brief_change : (r.brief_change ?? "none");
      this.db.prepare("UPDATE code_attempt SET decision_reason = ?, brief_change = ? WHERE project_id = ? AND read_attempt_id = ?").run(reason, change, this.projectId, id);
      log("amend");
      return { read_attempt_id: id, result: "correction appended; the earlier note is kept", verdict: "verified", recorded: { reason, brief_change: change }, ...evidenceNote };
    }
    if (Attempts.perfect(r)) { const v = this.autoVerify(id) ? "verified" : r.verdict; return { read_attempt_id: id, result: "nothing to do: no Unread line, under 10 Mismatched lines and no edit problem, so it is verified without a decision", verdict: v }; }
    if (r.verdict === "verified") return { read_attempt_id: id, result: "already verified (to correct its note, use action=amend)", verdict: "verified" };
    if (action === "reject") {
      this.db.prepare("UPDATE code_attempt SET verdict = 'verified', replay_text = NULL, replay_requested_at = NULL, decision_reason = ?, brief_change = ? WHERE project_id = ? AND read_attempt_id = ?").run(note?.reason ?? null, note?.brief_change ?? null, this.projectId, id);
      log("reject");
      const stamp = this.rubberStamp(ctx.actor ?? "delegator");
      return { read_attempt_id: id, result: "rejected the mismatch: examined and approved", verdict: "verified", recorded: note ?? null, ...evidenceNote, ...(stamp ? { warning: stamp.text } : {}), next: note && note.brief_change !== "none" ? `Apply brief_change=${note.brief_change} in your next brief to ${r.peer}: ${BRIEF_FIX[note.brief_change]}` : undefined };
    }
    const text = this.replayText(r, roots, note);
    this.db.prepare("UPDATE code_attempt SET replay_text = ?, replay_requested_at = ?, decision_reason = ?, brief_change = ? WHERE project_id = ? AND read_attempt_id = ?").run(text, new Date().toISOString(), note?.reason ?? null, note?.brief_change ?? null, this.projectId, id);
    log("replay");
    return { read_attempt_id: id, result: `replay queued for ${r.peer}; the verdict becomes "resent" when the message is delivered`, verdict: r.verdict, ...evidenceNote };
  }

  /** Each range paired with the assigned trace that covers it: `DOC~UUID (path): lines a-b`. A range no trace covers is not listed here. */
  private traceLines(refs: { doc: string; uuid: string }[], files: FileResult[], pick: (f: FileResult) => Range[]): string[] {
    const fmt = (rs: Range[]) => norm(rs).map((x) => (x[0] === x[1] ? `${x[0]}` : `${x[0]}-${x[1]}`)).join(",");
    const out: string[] = [];
    for (const ref of refs) {
      const sec = readSection(ref.doc, ref.uuid);
      if (!sec) continue;
      const blocks: Range[] = sec.blocks.map((b) => [b.start, b.start + b.lines.length - 1] as Range);
      for (const f of files) {
        if (!sameFile(sec.path, f.file)) continue;
        const hit = intersect(pick(f), blocks);
        if (hit.length) out.push(`${ref.doc}~${ref.uuid} (${pathTail(f.file)}): lines ${fmt(hit)}`);
      }
    }
    return out;
  }

  /** The fork: only the mismatched and unread line ranges (no code). Each unread range names the trace it belongs to, so the Receiver runs one `qr read`. The wording follows what was found: it asks only about what is there. */
  private replayText(r: Row, _roots: string[], note?: { reason: string; brief_change: string }): string {
    const files = this.kinds(r.id);
    const refs = this.refsOfAttempt(r.id, r.send_id);
    const fmt = (rs: Range[]) => norm(rs).map((x) => (x[0] === x[1] ? `${x[0]}` : `${x[0]}-${x[1]}`)).join(",");
    const stray = (f: FileResult): Range[] => f.x;                      // Mismatched: read outside every assignment
    const unread = this.traceLines(refs, files, (f) => f.u);
    const unlinked = files.filter((f) => f.u.length && !unread.some((l) => l.includes(`(${pathTail(f.file)})`))).map((f) => `  ${pathTail(f.file)}: lines ${fmt(f.u)} (no trace is attached for this range)`);
    const strayed = files.filter((f) => stray(f).length).map((f) => `  ${pathTail(f.file)}: lines ${fmt(stray(f))}`);
    const lines = [`Replay of read attempt ${r.id}: a request to check one reading, no new coding. Your previous reply stands; answer only what is below.`];
    if (unread.length) lines.push(`Unread: you did not read these assigned lines. Run qr read on the trace named in front of each range:\n${unread.map((l) => `  ${l}`).join("\n")}`);
    if (unlinked.length) lines.push(`Unread, with no trace attached:\n${unlinked.join("\n")}`);
    if (strayed.length) lines.push(`Outside the assignment: you read these lines, which no assigned trace covers:\n${strayed.join("\n")}`);
    if (!unread.length && !unlinked.length && !strayed.length) lines.push(refs.length ? `The reading could not be compared line by line. The assigned traces are: ${refs.map((x) => `${x.doc}~${x.uuid}`).join(", ")}. Run qr read on each and confirm you read it.` : "No reading traces were attached to the original request, so every line you read counts as outside the assignment. Reply with the files and lines you needed.");
    if (note?.reason) lines.push(`Why this is asked: ${sanitize(note.reason, 200)}`);
    const ask = [unread.length || unlinked.length ? "read the lines named above" : "", strayed.length ? "say for each outside range why you needed it" : ""].filter(Boolean).join(", then ");
    lines.push(ask ? `Reply with one line per range: ${ask}.` : "Reply with one line saying what you read.");
    return lines.join("\n");
  }

  /** Replays waiting to be sent to their Receivers. */
  pendingReplays(): { id: number; peer: string; text: string }[] {
    // A replay waits while its Receiver still owes a report (it would join that attempt): it goes out when the Receiver has no open attempt.
    return this.db.prepare("SELECT read_attempt_id AS id, peer, replay_text AS text FROM code_attempt a WHERE project_id = ? AND replay_text IS NOT NULL AND verdict != 'resent' AND NOT EXISTS (SELECT 1 FROM code_attempt o WHERE o.project_id = a.project_id AND o.peer = a.peer AND o.ended_at IS NULL) ORDER BY read_attempt_id").all(this.projectId) as never;
  }
  /** Called once the replay reached the Receiver: the attempt is open again ("resent") until the Receiver reports back; its duration keeps running. */
  replaySent(id: number): void {
    const actor = (this.db.prepare("SELECT actor FROM attempt_decision WHERE project_id = ? AND read_attempt_id = ? AND action = 'replay' ORDER BY id DESC LIMIT 1").get(this.projectId, id) as { actor: string } | undefined)?.actor ?? "delegator";
    this.db.prepare("UPDATE code_attempt SET verdict = 'resent', ended_at = NULL, replay_started_at = ?, replays = replays + 1, replay_message = replay_text, replay_reason = decision_reason, replay_brief = brief_change, replay_actor = ?, replay_text = NULL WHERE project_id = ? AND read_attempt_id = ? AND replay_text IS NOT NULL").run(new Date().toISOString(), actor, this.projectId, id);
  }

  /** Counts one alert about an attempt (the first alert at close, then each reminder). */
  countAlert(id: number, at: string): void {
    this.db.prepare("UPDATE code_attempt SET alert_count = alert_count + 1, last_alert_at = ? WHERE project_id = ? AND read_attempt_id = ?").run(at, this.projectId, id);
  }

  /** The decision queue: closed, not superseded, verdict still in_queue, and something to decide (not a perfect match). The one predicate behind both the reminders and the queue view. */
  private queueRows(peer?: string): Row[] {
    this.healStale();
    const rows = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND ended_at IS NOT NULL AND superseded_by IS NULL AND verdict = 'in_queue' ORDER BY read_attempt_id").all(this.projectId) as Row[];
    return rows.filter((r) => !Attempts.perfect(r) && (r.a_lines > 0 || r.x_lines > 0) && (peer === undefined || r.peer === peer));
  }

  /** Reminders for attempts nobody has decided on yet: mismatched, verdict still in_queue, last alert older than `everyMs`. The Creator is reminded of the read_attempt_ids. */
  due(everyMs: number, now = Date.now()): { id: number; peer: string; delegator: string; alerts: number }[] {
    return this.queueRows().filter((r) => r.last_alert_at !== null && now - Date.parse(r.last_alert_at) >= everyMs).map((r) => ({ id: r.id, peer: r.peer, delegator: r.delegator, alerts: r.alert_count }));
  }

  /** Every attempt waiting for the Creator's decision, most urgent first and then oldest, with its spans and verdict names; the manager's decision queue. */
  openDecisions(peer?: string): { severity: Severity; read_attempt_id: number; receiver: string; attempt_no: number; lines: { assigned: number; matched: number; mismatched: number; unread: number }; verdicts: string[]; spans: string; alerts: number; closed_at: string | null }[] {
    const out = this.queueRows(peer).map((r) => {
      const verdicts = ((this.diagnose(r.id) as { verdicts?: { verdict: string }[] }).verdicts ?? []).map((v) => v.verdict);
      return { severity: severityOf(verdicts), read_attempt_id: r.id, receiver: r.peer, attempt_no: r.attempt_no,
        lines: { assigned: r.a_lines, matched: r.m_lines, mismatched: r.x_lines, unread: r.u_lines },
        verdicts, spans: this.spanLines(r.id), alerts: r.alert_count, closed_at: r.ended_at };
    });
    return out.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.read_attempt_id - b.read_attempt_id);
  }

  /** ONE reminder for the whole queue (not one message per attempt): only attempts that are not merely a note, alerted at most MAX_REMINDERS times already, whose last alert is old enough. Null when nothing is due. */
  reminderDigest(everyMs: number, now = Date.now()): { ids: number[]; peer: string; text: string } | null {
    const dueIds = new Set(this.due(everyMs, now).filter((d) => d.alerts <= MAX_REMINDERS).map((d) => d.id));
    const items = this.openDecisions().filter((o) => dueIds.has(o.read_attempt_id) && o.severity !== "note");
    if (!items.length) return null;
    const rest = this.openDecisions().length - items.length;
    const lines = items.slice(0, 5).map((o) => `  [${o.severity}] ${o.read_attempt_id} (${o.receiver}, attempt ${o.attempt_no}): ${o.verdicts.join(", ")}`);
    return { ids: items.map((o) => o.read_attempt_id), peer: items[0]!.receiver, text: [`Reminder: ${items.length} attempt(s) still await deal_with_mismatch.`, ...lines, items.length > 5 ? `  …and ${items.length - 5} more` : "", rest > 0 ? `${rest} other undecided attempt(s) are listed only by list_open_alerts.` : "", "Call list_open_alerts for the spans."].filter(Boolean).join("\n") };
  }

  /** The Creator's last decisions about a Receiver (newest first): what it checked and what it changed in the brief. */
  recentDecisions(peer: string, limit = 5): { read_attempt_id: number; attempt_no: number; verdict: string; reason: string | null; brief_change: string | null }[] {
    return this.db.prepare("SELECT read_attempt_id, attempt_no, verdict, decision_reason AS reason, brief_change FROM code_attempt WHERE project_id = ? AND peer = ? AND ended_at IS NOT NULL AND superseded_by IS NULL AND (decision_reason IS NOT NULL OR brief_change IS NOT NULL) ORDER BY read_attempt_id DESC LIMIT ?").all(this.projectId, peer, limit) as never;
  }

  /** The Receiver's last `window` closed attempts: how many needed a decision, and how many of those were accepted with no brief change recorded. */
  streak(peer: string, window = 5): { window: number; mismatched: number; rejected_no_change: number } {
    const rows = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND peer = ? AND ended_at IS NOT NULL AND superseded_by IS NULL ORDER BY read_attempt_id DESC LIMIT ?").all(this.projectId, peer, window) as Row[];
    const mis = rows.filter((r) => !Attempts.perfect(r) && (r.a_lines > 0 || r.x_lines > 0));
    return { window: rows.length, mismatched: mis.length, rejected_no_change: mis.filter((r) => r.verdict === "verified" && (r.brief_change === null || r.brief_change === undefined || r.brief_change === "none")).length };
  }

  /** Verdicts and a diagnosis for the Creator's next prompt, or "good enough". */
  diagnose(id: number): unknown {
    this.healOne(id);   // reclassify stale rows first, so the verdicts below are built from the healed counts
    const r = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as Row | undefined;
    if (!r) throw new UserError(`no read attempt ${id} in this project`);
    if (!r.ended_at) throw new UserError(`read attempt ${id} is still open: ${r.peer} has not replied yet`);
    const files = this.kinds(id);
    const names = (pick: (f: FileResult) => Range[]) => files.filter((f) => pick(f).length).map((f) => `${pathTail(f.file)}:${norm(pick(f)).map((x) => x.join("-")).join(",")}`).slice(0, 8);
    const where = (pick: (f: FileResult) => Range[]) => { const n = names(pick); return n.length ? `: ${n.join("; ")}` : ""; };
    const editList = this.editList(id), idsOf = (pick: (e: (typeof editList)[number]) => number) => { const l = editList.filter((e) => pick(e) > 0).map((e) => e.edit_id); return l.length ? `: ${l.slice(0, 12).join(", ")}${l.length > 12 ? ` and ${l.length - 12} more` : ""}. Details: fetch_edits_diagnosis(read_attempt_id=${id}, edit_ids=[...])` : ""; };
    const unreadTraces = this.traceLines(this.refsOfAttempt(r.id, r.send_id), files, (f) => f.u);
    const verdicts: { verdict: string; diagnosis: string; for_next_prompt: string }[] = [];
    if (!r.signals) verdicts.push({ verdict: "NO_SIGNAL", diagnosis: "No transcript tool calls or qr reads were seen in this interval, so the numbers say nothing.", for_next_prompt: "Ask the Receiver to read the assigned passages with qr and to list the files it touched." });
    if (r.a_lines === 0 && (r.x_lines + r.u_lines > 0)) verdicts.push({ verdict: "NO_ASSIGNMENT", diagnosis: `The delegation carried no references, so all ${r.x_lines + r.u_lines} lines read count as outside the assignment (mismatched).`, for_next_prompt: "Send optional_references (DOC~UUID line traces) for what the Receiver must read next." });
    if (r.a_lines > 0 && r.m_lines / r.a_lines < 0.8) verdicts.push({ verdict: "ASSIGNMENT_NOT_READ", diagnosis: `Only ${r.m_lines} of ${r.a_lines} assigned lines were read. Unread${where((f) => f.u)}.`, for_next_prompt: `Name the unread passages again and ask for the answer only after reading them.${unreadTraces.length ? ` Unread, by trace: ${unreadTraces.join("; ")}.` : ""}` });
    if (r.x_lines >= Attempts.LITTLE && !verdicts.some((v) => v.verdict === "NO_ASSIGNMENT")) verdicts.push({ verdict: "READ_OUTSIDE_ASSIGNMENT", diagnosis: `${r.x_lines} lines were read outside the assignment${where((f) => f.x)}.`, for_next_prompt: "Ask what the out-of-assignment lines were needed for. If they were real dependencies, add them to the next brief as required reads; if not, tell the Receiver to stay inside the assignment." });
    if (r.a_lines > 0 && r.u_lines > 0 && r.m_lines / r.a_lines >= 0.8) verdicts.push({ verdict: "ASSIGNED_BLOCK_UNREAD", diagnosis: `${r.u_lines} assigned lines in whole blocks were never read although ${r.m_lines} of ${r.a_lines} assigned lines were. Not read${where((f) => f.u)}.`, for_next_prompt: `Ask the Receiver to read and quote the invariant of each unread block before editing, or drop the block from the brief if it is not needed.${unreadTraces.length ? ` Unread, by trace: ${unreadTraces.join("; ")}.` : ""}` });
    if (r.x_edit_lines > 0) verdicts.push({ verdict: "EDITED_OUTSIDE_ASSIGNMENT", diagnosis: `${r.x_edit_lines} edited lines lie outside the assignment. Edits${idsOf((e) => e.outside)}.`, for_next_prompt: "Either widen the assignment to cover these lines or tell the Receiver to revert them." });
    if (r.blind_edit_lines > 0) verdicts.push({ verdict: "BLIND_EDIT", diagnosis: `${r.blind_edit_lines} edited lines were never read in this or an earlier interval. Edits${idsOf((e) => e.blind)}.`, for_next_prompt: "Require the Receiver to read a passage before editing it." });
    if (r.edit_lines > 0 && r.rework_lines / r.edit_lines > 0.5) verdicts.push({ verdict: "REWORK", diagnosis: `${r.rework_lines} of ${r.edit_lines} edited lines were also edited in the previous attempt. Edits${idsOf((e) => e.rework)}.`, for_next_prompt: "State the failing check precisely; the Receiver is rewriting the same lines." });
    if (r.edit_lines > 0 && !r.test_touched) verdicts.push({ verdict: "NO_TEST_TOUCHED", diagnosis: "Code was edited and no test file was touched.", for_next_prompt: "Ask for the matching test change or the reason there is none." });
    const hint = { tool: "fetch_read_attempt_details", purpose: "shows the Matched, Mismatched and Unread sections of this attempt, with code, if you want to read them yourself", call: `fetch_read_attempt_details(read_attempt_id=${id})` };
    const stale = this.decisionLog(id).filter((d) => d.evidence_changed).length, fixes = this.corrections(id).length;
    const unloc = (this.db.prepare("SELECT COUNT(*) AS n FROM code_attempt_unlocated WHERE read_attempt_id = ?").get(id) as { n: number }).n;
    const notes = [unloc ? `${unloc} edit(s) could not be located in any file here (listed as ED-${id}-U<n> by fetch_edits_diagnosis); they are not counted as outside, blind or rework` : "", (r.signals ?? "").includes("bash_edit_unseen") ? "The coder changed files with Bash commands whose files could not be read from the transcript: those edits are not tracked." : "", stale ? `${stale} earlier decision(s) rest on counts that have since changed: re-check them and call deal_with_mismatch action=amend` : "", fixes ? `${fixes} reviewer correction(s) of the tracked ranges are recorded beside the original (fetch_read_attempt_details shows them)` : ""].filter(Boolean);
    const extra = notes.length ? { notes } : {};
    return verdicts.length ? { read_attempt_id: id, result: "needs_follow_up", verdicts, hint, ...extra } : { read_attempt_id: id, result: "good enough", hint, ...extra };
  }

  /** The matched, mismatched and unread sections of an attempt, with the code of the first lines of each. */
  details(id: number, roots: string[], repos: { path: string; ref: string | null }[] = []): unknown {
    const r = this.db.prepare("SELECT *, read_attempt_id AS id FROM code_attempt WHERE project_id = ? AND read_attempt_id = ?").get(this.projectId, id) as Row | undefined;
    if (!r) throw new UserError(`no read attempt ${id} in this project`);
    const files = this.kinds(id);
    const show = (file: string, rs: Range[]) => {
      const local = localPath(file, roots, [file]);
      let lines: string[] | null = null;
      try { if (local) lines = fs.readFileSync(local, "utf8").split("\n"); } catch { lines = null; }
      if (!lines) { const t = textFromGit(file, repos); if (t !== null) lines = t.split("\n"); }
      const out: { range: string; code?: string }[] = [];
      let budget = 60;
      for (const [a, b] of norm(rs)) {
        const take = Math.max(0, Math.min(b - a + 1, budget));
        budget -= take;
        out.push({ range: `${a}-${b}`, code: lines && take ? lines.slice(a - 1, a - 1 + take).map((t, i) => `${a + i}: ${t}`).join("\n") : undefined });
      }
      return out;
    };
    return {
      read_attempt_id: id, receiver: r.peer, attempt_no: r.attempt_no, closed: r.ended_at !== null,
      files: files.map((f) => ({ file: f.file, matched: show(f.file, f.m), mismatched: show(f.file, f.x), unread: show(f.file, f.u), ...(f.created?.length ? { created: norm(f.created).map((x) => `${x[0]}-${x[1]}`) } : {}), ...(f.edit.length ? { edit_ids: this.editList(id).filter((e) => e.file === f.file).map((e) => e.edit_id) } : {}) })),
      decisions: this.decisionLog(id), corrections: this.corrections(id),
      note: "matched = assigned and read; mismatched = read but not assigned; unread = assigned and not read (any assigned line, also the rest of a partly read section). Only reads count, never edits. Code shows at most 60 lines per file. Edits appear only as edit_ids: fetch_edits_diagnosis shows their details.",
    };
  }

  /** The alert after a reply: one short verdict (Matched, or Mismatch with the verdict names) and the read_attempt_id. The Creator explores the rest with the two fetch tools. */
  alertText(peer: string, s0: Summary, where?: { roots: string[]; repos: { path: string; ref: string | null }[] }): string {
    this.healOne(s0.id);
    const s = this.get(s0.id)?.summary ?? s0;
    const d = this.diagnose(s.id) as { result: string; verdicts?: { verdict: string }[] };
    const sev = severityOf((d.verdicts ?? []).map((v) => v.verdict));
    const label = `Code attempt ${s.attempt_no}${s.replays ? ` (replay ${s.replays})` : ""}`;
    const head = `${label} by ${sanitize(peer)}: ${d.result === "good enough" ? "Matched (good enough)" : `[${sev}] Mismatch (${(d.verdicts ?? []).map((v) => v.verdict).join(", ")})`}. read_attempt_id: ${s.id}.`;
    const nums = `Lines: assigned ${s.a_lines}, matched ${s.m_lines}, mismatched ${s.x_lines}, unread ${s.u_lines}.`;
    if (d.result === "good enough") {
      const little = s.x_lines > 0 && s.x_lines < Attempts.LITTLE ? this.littleMismatch(s.id, s.x_lines, where) : "";
      return [`${head} ${nums}${s.verdict === "verified" ? " Verified automatically." : ""}`, little].filter(Boolean).join("\n");
    }
    const spans = this.spanLines(s.id);
    return [
      `${head} ${nums}`,
      spans,
      this.patternLine(peer),
      this.queueLine(s.id),
      "Either can be true: the Receiver skipped or strayed from what was assigned, or the brief assigned lines it did not need or left out lines it needed. Check the diff, then call deal_with_mismatch(read_attempt_id, action, reason, brief_change). Rejecting accepts the Receiver's reading and needs a reason. Call fetch_diagnosis(read_attempt_id) for what to tell the Receiver next.",
    ].filter(Boolean).join("\n");
  }

  /** A little mismatch (under 10 lines) is not a flag, but the manager sees what was read: at most 4 lines of code. */
  private littleMismatch(id: number, n: number, where?: { roots: string[]; repos: { path: string; ref: string | null }[] }): string {
    const out: string[] = [];
    for (const f of this.kinds(id)) {
      if (!f.x.length || out.length >= 4) continue;
      const local = localPath(f.file, where?.roots ?? [], [f.file]);
      let lines: string[] | null = null;
      try { if (local) lines = fs.readFileSync(local, "utf8").split("\n"); } catch { lines = null; }
      if (!lines) { const t = textFromGit(f.file, where?.repos ?? []); if (t !== null) lines = t.split("\n"); }
      for (const [a, b] of norm(f.x)) for (let i = a; i <= b && out.length < 4; i++) out.push(lines ? `${tail(f.file)}:${i}: ${(lines[i - 1] ?? "").replace(/`+/g, "'").slice(0, 160)}` : `${tail(f.file)}:${i}: (code not available here)`);
    }
    return `${n} line${n === 1 ? "" : "s"} of code ${n === 1 ? "has" : "have"} been read but mismatched. Pre-view:\n\`\`\`code\n${out.join("\n")}\n\`\`\``;
  }

  /** The severity an attempt's alert carries (the same scale as the other alert families). */
  alertSeverity(id: number): Severity {
    return severityOf(((this.diagnose(id) as { verdicts?: { verdict: string }[] }).verdicts ?? []).map((v) => v.verdict));
  }

  /** One neutral line when a Receiver's recent attempts keep needing a decision. */
  private patternLine(peer: string): string {
    const k = this.streak(peer);
    return k.mismatched >= 3 ? `Pattern: ${k.mismatched} of the last ${k.window} attempts by ${peer} needed a decision; ${k.rejected_no_change} of them were accepted with no brief change. Re-read the brief for this directory before the next send.` : "";
  }

  /** The other undecided attempts, so one alert shows the whole queue (at most 5 ids). */
  queueLine(except?: number): string {
    const rest = this.openDecisions().filter((d) => d.read_attempt_id !== except);
    if (!rest.length) return "";
    const shown = rest.slice(0, 5).map((d) => `${d.read_attempt_id} (${d.receiver}, attempt ${d.attempt_no})`).join(", ");
    return `Also undecided: ${shown}${rest.length > 5 ? `, …and ${rest.length - 5} more; call list_open_alerts` : ""}.`;
  }

  /** The exact unread and mismatched line ranges, a few files, so the first look needs no extra tool call. */
  private spanLines(id: number): string {
    const fmt = (rs: Range[]) => norm(rs).slice(0, 6).map((x) => (x[0] === x[1] ? `${x[0]}` : `${x[0]}-${x[1]}`)).join(",") + (norm(rs).length > 6 ? ",…" : "");
    // Unread = assigned and not read (critical). Mismatched = read outside every assignment.
    const rows = this.kinds(id).filter((f) => f.u.length || f.x.length);
    const lines = rows.slice(0, 4).map((f) => `  ${tail(f.file)}${f.u.length ? ` | unread: ${fmt(f.u)}` : ""}${f.x.length ? ` | mismatched (read outside assignment): ${fmt(f.x)}` : ""}`);
    if (rows.length > 4) lines.push(`  …and ${rows.length - 4} more file(s)`);
    return lines.length ? `Spans:\n${lines.join("\n")}` : "";
  }
}

/** The last three path segments: enough to find the file, short enough to read in an alert. */
export const tail = (file: string): string => pathTail(file);

export type Severity = "act-now" | "decide" | "note";
const SEVERITY_RANK: Record<Severity, number> = { "act-now": 0, decide: 1, note: 2 };
/** Reminders per attempt after its first alert; beyond that the attempt is only listed by list_open_alerts. */
export const MAX_REMINDERS = 3;
/** act-now: edits outside or without reading (risk to the code already written); decide: reading gaps to rule on; note: no transcript signal (the numbers say nothing), only listed. */
export function severityOf(verdicts: string[]): Severity {
  if (verdicts.some((v) => v === "EDITED_OUTSIDE_ASSIGNMENT" || v === "BLIND_EDIT" || v === "REWORK")) return "act-now";
  if (verdicts.includes("NO_SIGNAL")) return "note";   // with no transcript signal the line counts say nothing
  // Any Unread line is critical: a section the coder never touched can change how it thinks.
  if (verdicts.some((v) => v === "ASSIGNMENT_NOT_READ" || v === "ASSIGNED_BLOCK_UNREAD")) return "act-now";
  return !verdicts.length || verdicts.every((v) => v === "NO_TEST_TOUCHED") ? "note" : "decide";   // a missing test is only a note
}

const BRIEF_FIX: Record<"over_assigned" | "under_assigned" | "both", string> = {
  over_assigned: "drop the assigned lines the Receiver did not need (name why they are not needed).",
  under_assigned: "add the lines the Receiver had to read outside the assignment, as required reads.",
  both: "drop the unneeded assigned lines and add the needed missing ones.",
};

interface Row { id: number; send_id: number; peer: string; delegator: string; started_at: string; ended_at: string | null; attempt_no: number; sets_json: string; a_lines: number; m_lines: number; x_lines: number; u_lines: number; x_edit_lines: number; edit_lines: number; blind_edit_lines: number; rework_lines: number; critical_x_edit_lines: number; test_touched: number; signals: string; verdict: string; superseded_by: number | null; alert_count: number; last_alert_at: string | null; replay_text: string | null; decision_reason?: string | null; brief_change?: string | null; replay_started_at?: string | null; replays?: number; replay_message?: string | null; replay_reason?: string | null; replay_brief?: string | null; replay_actor?: string | null }
export interface Summary { replays?: number; replay_started_at?: string | null; decision_reason?: string | null; brief_change?: string | null; superseded_by?: number | null; verdict?: string; alert_count?: number; id: number; send_id: number; peer: string; attempt_no: number; started_at: string; ended_at: string | null; a_lines: number; m_lines: number; x_lines: number; u_lines: number; x_edit_lines: number; edit_lines: number; blind_edit_lines: number; rework_lines: number; critical_x_edit_lines: number; test_touched: number; signals: string; unreadable?: string[]; prod_edit_lines?: number }
const summarize = (r: Row): Summary => ({ replays: r.replays ?? 0, replay_started_at: r.replay_started_at ?? null, decision_reason: r.decision_reason ?? null, brief_change: r.brief_change ?? null, superseded_by: r.superseded_by, verdict: r.superseded_by ? "superseded" : r.verdict, alert_count: r.alert_count, id: r.id, send_id: r.send_id, peer: r.peer, attempt_no: r.attempt_no, started_at: r.started_at, ended_at: r.ended_at, a_lines: r.a_lines, m_lines: r.m_lines, x_lines: r.x_lines, u_lines: r.u_lines, x_edit_lines: r.x_edit_lines, edit_lines: r.edit_lines, blind_edit_lines: r.blind_edit_lines, rework_lines: r.rework_lines, critical_x_edit_lines: r.critical_x_edit_lines, test_touched: r.test_touched, signals: r.signals });

/** Per-file numbers for the reduced row view (green / red / yellow counts and the assigned ranges for the pop-up). */

export interface DecisionCtx { actor?: "delegator" | "human" | "system"; evidence?: string[]; repos?: { path: string; ref: string | null }[] }

/** Each piece of evidence a decision cites must exist when the decision is made: a file (absolute, or under a repository root) or a commit in a registered repository. */
export function checkEvidence(refs: string[], roots: string[], repos: { path: string }[]): { ref: string; exists: boolean }[] {
  return refs.slice(0, 10).map((raw) => {
    const ref = raw.trim().slice(0, 300);
    if (/^[0-9a-f]{7,40}$/i.test(ref)) {
      for (const r of repos) { try { execFileSync("git", ["-C", r.path, "cat-file", "-e", `${ref}^{commit}`], { timeout: GIT_TIMEOUT_MS, stdio: "ignore" }); return { ref, exists: true }; } catch { /* not in this repository */ } }
      return { ref, exists: false };
    }
    const base = ref.replace(/:\d+(-\d+)?$/, "");
    return { ref, exists: [base, ...roots.map((r) => path.join(r, base))].some((p) => { try { return fs.existsSync(p); } catch { return false; } }) };
  });
}

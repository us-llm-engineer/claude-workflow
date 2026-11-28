// Pictures due per SOURCE (migration 133, docs/design-pictures-per-source.md). The FIRST read of a source by a reader (per session; a compaction makes
// it obsolete, so the next read is a first read again) makes EVERY picture of that source due: the derived pictures of a prompt or interview, the chosen pictures of a
// web page. Later reads of the same source require nothing. A picture this reader already copied or read in this session (the same bytes, from any source) is not due again.
// The read gate then allows only ONE qr_media_source_copy that names every due picture (a subset is refused here), and after it only a Read of each copied file.
import { UserError } from "../util/errors.js";
import { MEDIA_EXT, type Media } from "./human-images.js";
import { defaultProjectsDir } from "./image-refs.js";
import { bytesAt, picturesOf, PICTURE_KINDS, type SourceRef, type WebPictureLike } from "./source-pictures.js";
import type { Store } from "./store.js";

export interface DutyRow { id: number; source_doc: string; ref: string; label: string; media_type: string; sha256: string; bytes: number; state: string; path: string | null }
export interface PictureCopyItem { kind: "picture"; id: number; title: string; node: string; media_type: string; ext: string; sha256: string; bytes: number; data_base64: string }
const COLS = "id, source_doc, ref, label, media_type, sha256, bytes, state, path";

export class PictureDue {
  constructor(private readonly s: Store, private readonly web: (doc: string) => WebPictureLike[] = () => [], private readonly projectsDir: string = defaultProjectsDir()) {}
  private get db() { return this.s.db; }
  private get pid() { return this.s.projectId; }

  /** Has this reader read the source once in this session? */
  sourceRead(reader: string, doc: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM source_read WHERE project_id = ? AND reader = ? AND source_doc = ? AND state = 'read'").get(this.pid, reader, doc);
  }

  /** A read of `ref` (an extraction of `src`). On the first read of the source in this session every picture of it is due; afterwards nothing. A source whose pictures cannot
   *  be derived now (its transcript is gone, a record changed) is refused and NOT recorded, so the next read tries again. */
  noteSourceRead(reader: string, ref: string, src: SourceRef, now = new Date().toISOString()): { first: boolean; pictures: DutyRow[] } {
    if (!(PICTURE_KINDS as readonly string[]).includes(src.kind)) return { first: false, pictures: [] };   // a a research notebook answer has no pictures
    if (this.sourceRead(reader, src.doc)) return { first: false, pictures: [] };
    const pics = picturesOf(src, this.web, this.projectsDir);
    const find = this.db.prepare("SELECT id, state FROM picture_duty WHERE project_id = ? AND reader = ? AND sha256 = ?");
    const ins = this.db.prepare("INSERT INTO picture_duty (project_id, reader, source_doc, ref, context_kind, context_address, label, origin, media_type, sha256, bytes, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'due', ?)");
    const redue = this.db.prepare("UPDATE picture_duty SET source_doc = ?, ref = ?, context_kind = ?, context_address = ?, label = ?, origin = ?, state = 'due', path = NULL, at = ? WHERE id = ?");
    const ids: number[] = [];
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO source_read (project_id, reader, source_doc, context_kind, context_address, first_ref, pictures, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, 'read', ?) ON CONFLICT (project_id, reader, source_doc) DO UPDATE SET context_kind = excluded.context_kind, context_address = excluded.context_address, first_ref = excluded.first_ref, pictures = excluded.pictures, state = 'read', at = excluded.at")
        .run(this.pid, reader, src.doc, src.kind, src.address, ref, pics.length, now);
      for (const p of pics) {
        const old = find.get(this.pid, reader, p.sha256) as { id: number; state: string } | undefined;
        if (!old) ids.push(Number(ins.run(this.pid, reader, src.doc, ref, src.kind, src.address, p.label.slice(0, 300), p.origin, p.media_type, p.sha256, p.bytes, now).lastInsertRowid));
        else { if (old.state === "obsolete") redue.run(src.doc, ref, src.kind, src.address, p.label.slice(0, 300), p.origin, now, old.id); ids.push(old.id); }
      }
    })();
    return { first: true, pictures: ids.map((id) => this.db.prepare(`SELECT ${COLS} FROM picture_duty WHERE id = ?`).get(id) as DutyRow) };
  }

  /** Due and not copied: while this is not empty the read gate allows only qr_media_source_copy. */
  due(reader: string): DutyRow[] {
    return this.db.prepare(`SELECT ${COLS} FROM picture_duty WHERE project_id = ? AND reader = ? AND state = 'due' ORDER BY id`).all(this.pid, reader) as DutyRow[];
  }
  /** The bytes of EVERY due picture, re-read from its origin and checked against the stored hash. `ids`, when given, must be exactly the due set: all pictures in one go. */
  copyPlan(reader: string, ids?: number[]): PictureCopyItem[] {
    const due = this.due(reader);
    if (!due.length) throw new UserError("nothing is due for you to copy");
    if (ids && ids.length) {
      const want = new Set(ids), have = new Set(due.map((d) => d.id));
      if (want.size !== ids.length) throw new UserError("picture_ids names a picture twice");
      const extra = ids.filter((i) => !have.has(i)), missing = due.filter((d) => !want.has(d.id)).map((d) => d.id);
      if (extra.length) throw new UserError(`picture ${extra.join(", ")} ${extra.length === 1 ? "is" : "are"} not due for you`);
      if (missing.length) throw new UserError(`all due pictures are copied in ONE call; picture_ids leaves out ${missing.join(", ")}. Give picture_ids=[${due.map((d) => d.id).join(", ")}] (or leave it out) with one new path each`);
    }
    return due.map((d) => {
      const origin = (this.db.prepare("SELECT origin FROM picture_duty WHERE id = ?").get(d.id) as { origin: string }).origin;
      const bytes = bytesAt(origin, d.sha256);
      return { kind: "picture", id: d.id, title: `${d.label} (source ${d.source_doc})`, node: d.ref, media_type: d.media_type, ext: MEDIA_EXT[d.media_type as Media], sha256: d.sha256, bytes: bytes.length, data_base64: bytes.toString("base64") };
    });
  }
  /** The copies of ONE call: every due picture must be in it (all or nothing). */
  markCopied(reader: string, copies: { id: number; path: string }[], now = new Date().toISOString()): void {
    if (!copies.length) return;
    const due = this.due(reader), given = new Set(copies.map((c) => c.id));
    const missing = due.filter((d) => !given.has(d.id)).map((d) => d.id);
    if (missing.length) throw new UserError(`all due pictures are copied in one call; ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing`);
    if (new Set(copies.map((c) => c.path)).size !== copies.length) throw new UserError("two pictures were given the same path");
    const up = this.db.prepare("UPDATE picture_duty SET state = 'copied', path = ?, at = ? WHERE project_id = ? AND reader = ? AND id = ? AND state = 'due'");
    this.db.transaction(() => { for (const c of copies) if (!up.run(c.path, now, this.pid, reader, c.id).changes) throw new UserError(`picture ${c.id} is not due for you`); })();
  }
  toRead(reader: string): { id: number; title: string; path: string }[] {
    return (this.db.prepare("SELECT id, label, source_doc, path FROM picture_duty WHERE project_id = ? AND reader = ? AND state = 'copied' ORDER BY id").all(this.pid, reader) as { id: number; label: string; source_doc: string; path: string }[])
      .map((r) => ({ id: r.id, title: `${r.label} (source ${r.source_doc})`, path: r.path }));
  }
  markRead(reader: string, filePath: string, now = new Date().toISOString()): number {
    return Number(this.db.prepare("UPDATE picture_duty SET state = 'read', at = ? WHERE project_id = ? AND reader = ? AND state = 'copied' AND path = ?").run(now, this.pid, reader, filePath).changes);
  }
  /** A compaction of the reader: every source is unread again and every picture obsolete. */
  markObsolete(reader: string): number {
    return this.db.transaction(() => {
      this.db.prepare("UPDATE source_read SET state = 'obsolete' WHERE project_id = ? AND reader = ? AND state = 'read'").run(this.pid, reader);
      return Number(this.db.prepare("UPDATE picture_duty SET state = 'obsolete', path = NULL WHERE project_id = ? AND reader = ? AND state IN ('due', 'copied', 'read')").run(this.pid, reader).changes);
    })();
  }
}

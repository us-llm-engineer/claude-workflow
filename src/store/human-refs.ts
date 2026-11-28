// Human references (migration 112,. The human picks a selection on a surface of the page (Ctrl+drag), writes a fixed
// comment of 20 to 90 words, and may push the reference to the Creator with a fresh 20 to 90 word intent clarification. Only the page writes here
// (the HTTP route checks the page token); agents read a reference through its qr address or get_human_reference.
// Every press of Push is a row, sent or cancelled: the count is shown on the card. The alert to the Creator carries ids and counts only (alerts.ts:
// no prose in alert text); the Creator reads the words themselves.
import { randomUUID } from "node:crypto";
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { ADDIN_KINDS, MAX_ADDINS, addinItem, gatherDetails, suggestAddins, type Addin, type AddinKind } from "./human-refs-gather.js";

export const ITEM_TYPES = ["text", "node", "edge", "point", "row", "code"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const MIN_WORDS = 20, MAX_WORDS = 90;
export const words = (t: string): number => (String(t ?? "").trim().match(/\S+/g) ?? []).length;

export interface PickItem { type: ItemType; [k: string]: unknown }
export interface NewReference { title: string; intent?: string | null; comment: string; snapshot: string; items: PickItem[]; details?: Record<string, unknown>; source_surface: string; picked_at?: string }
export interface EditReference { title?: string; intent?: string | null; kept?: number[]; stats_window?: Record<string, unknown> }
export interface ReferenceRow {
  id: number; uuid: string; title: string; intent: string | null; comment: string; snapshot: string; items: PickItem[]; details: Record<string, unknown>;
  kept: number[]; stats_window: Record<string, unknown>; source_surface: string; picked_at: string; qr: string | null; created_at: string; updated_at: string | null;
  pushes: { sent: number; cancelled: number; last_result: "sent" | "cancelled" | null; last_at: string | null };
  addins: Addin[];
}
export interface ListFilter { source?: string; intent?: string; q?: string; from?: string; to?: string; pushed?: "never" | "sent" | "cancelled-only" }
export interface PushResult { id: number; result: "sent" | "cancelled"; reason: string; words: number; delivered_to: string | null; presses: number }

const FIXED = ["comment", "snapshot", "items", "details", "source_surface", "picked_at", "uuid"] as const;

export class HumanReferenceStore {
  constructor(private readonly s: Store) {}
  private get db() { return this.s.db; }
  private get pid() { return this.s.projectId; }

  intents(): string[] { return (this.db.prepare("SELECT label FROM human_reference_intent ORDER BY label").all() as { label: string }[]).map((r) => r.label); }

  private checkIntent(intent: string | null | undefined): string | null {
    if (intent === undefined || intent === null || intent === "") return null;
    if (!this.intents().includes(intent)) throw new UserError(`intent "${intent}" is not one of: ${this.intents().join(", ")} (or none)`);
    return intent;
  }

  private checkComment(comment: string, what = "the comment"): void {
    const n = words(comment);
    if (n < MIN_WORDS || n > MAX_WORDS) throw new UserError(`${what} has ${n} words; it needs ${MIN_WORDS} to ${MAX_WORDS}`);
  }

  private checkItems(items: unknown): PickItem[] {
    if (!Array.isArray(items) || items.length === 0) throw new UserError("a reference needs at least one picked item");
    if (items.length > 500) throw new UserError("a reference holds at most 500 picked items");
    for (const [i, it] of items.entries()) {
      if (!it || typeof it !== "object" || !ITEM_TYPES.includes((it as PickItem).type)) throw new UserError(`item ${i} needs a type, one of: ${ITEM_TYPES.join(", ")}`);
    }
    return items as PickItem[];
  }

  create(input: NewReference, at = new Date().toISOString()): ReferenceRow {
    const title = String(input.title ?? "").trim();
    if (!title || title.length > 200) throw new UserError("the title needs 1 to 200 characters");
    this.checkComment(input.comment);
    const intent = this.checkIntent(input.intent);
    const items = this.checkItems(input.items);
    const snapshot = String(input.snapshot ?? "");
    if (!snapshot.trim()) throw new UserError("the snapshot (the text of the pick as shown) is empty");
    const surface = String(input.source_surface ?? "");
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(surface)) throw new UserError("source_surface must be a lower-case name such as work-graph or stacks");
    const uuid = randomUUID(), pickedAt = input.picked_at ?? at;
    // The page sends only where the pick was made (view, filters, time range) and, for charts, the unpicked values per series; the server gathers the rest
    // from the database (hr-gather) and the result is fixed with the reference. The unpicked values themselves are not stored, only their statistics.
    const ctx = (input.details && typeof input.details === "object" && !Array.isArray(input.details) ? input.details : {}) as Record<string, unknown>;
    const details = gatherDetails(this.s, items, { surface, picked_at: pickedAt, view: ctx.view, filters: ctx.filters, time_range: ctx.time_range, rest: ctx.rest && typeof ctx.rest === "object" && !Array.isArray(ctx.rest) ? (ctx.rest as Record<string, unknown>) : undefined });
    const r = this.db.prepare("INSERT INTO human_reference (uuid, project_id, title, intent, comment, snapshot, items_json, details_json, kept_json, source_surface, picked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(uuid, this.pid, title, intent, String(input.comment).trim(), snapshot, JSON.stringify(items), JSON.stringify(details), JSON.stringify(items.map((_, i) => i)), surface, pickedAt, at);
    return this.get(Number(r.lastInsertRowid));
  }

  /** Only title, intent, kept items and the stats window change; a fixed field is refused by name. */
  edit(id: number, change: EditReference & Record<string, unknown>, at = new Date().toISOString()): ReferenceRow {
    const cur = this.get(id);
    const fixed = Object.keys(change).filter((k) => (FIXED as readonly string[]).includes(k));
    if (fixed.length) throw new UserError(`${fixed.join(", ")} ${fixed.length > 1 ? "are" : "is"} fixed once picked; only title, intent, kept items and the stats window change`);
    const unknown = Object.keys(change).filter((k) => !["title", "intent", "kept", "stats_window"].includes(k));
    if (unknown.length) throw new UserError(`unknown field ${unknown.join(", ")}`);
    const title = change.title === undefined ? cur.title : String(change.title).trim();
    if (!title || title.length > 200) throw new UserError("the title needs 1 to 200 characters");
    const intent = change.intent === undefined ? cur.intent : this.checkIntent(change.intent);
    let kept = cur.kept;
    if (change.kept !== undefined) {
      if (!Array.isArray(change.kept) || change.kept.length === 0) throw new UserError("keep at least one picked item");
      const n = cur.items.length;
      if (change.kept.some((k) => !Number.isInteger(k) || k < 0 || k >= n)) throw new UserError(`kept holds item indexes from 0 to ${n - 1}`);
      kept = [...new Set(change.kept)].sort((a, b) => a - b);
    }
    const win = change.stats_window === undefined ? cur.stats_window : change.stats_window;
    if (!win || typeof win !== "object" || Array.isArray(win)) throw new UserError("the stats window is an object");
    this.db.prepare("UPDATE human_reference SET title = ?, intent = ?, kept_json = ?, stats_window_json = ?, updated_at = ? WHERE id = ? AND project_id = ?")
      .run(title, intent, JSON.stringify(kept), JSON.stringify(win), at, id, this.pid);
    return this.get(id);
  }

  /** The qr address of the reference once its snapshot is registered in the by-human system; set once. */
  setQr(id: number, doc: string, uuid: string): ReferenceRow {
    const cur = this.get(id);
    if (cur.qr) throw new UserError(`reference ${id} already has its qr address ${cur.qr}`);
    this.db.prepare("UPDATE human_reference SET qr_doc = ?, qr_uuid = ? WHERE id = ? AND project_id = ?").run(doc, uuid, id, this.pid);
    return this.get(id);
  }

  private pushStats(id: number): ReferenceRow["pushes"] {
    const c = this.db.prepare("SELECT SUM(result = 'sent') AS sent, SUM(result = 'cancelled') AS cancelled FROM human_reference_push WHERE reference_id = ?").get(id) as { sent: number | null; cancelled: number | null };
    const last = this.db.prepare("SELECT result, pressed_at FROM human_reference_push WHERE reference_id = ? ORDER BY id DESC LIMIT 1").get(id) as { result: "sent" | "cancelled"; pressed_at: string } | undefined;
    return { sent: c.sent ?? 0, cancelled: c.cancelled ?? 0, last_result: last?.result ?? null, last_at: last?.pressed_at ?? null };
  }

  get(id: number): ReferenceRow {
    const r = this.db.prepare("SELECT * FROM human_reference WHERE id = ? AND project_id = ?").get(id, this.pid) as Record<string, unknown> | undefined;
    if (!r) throw new UserError(`no human reference ${id} in this project`);
    return this.toRow(r);
  }

  byUuid(uuid: string): ReferenceRow {
    const r = this.db.prepare("SELECT * FROM human_reference WHERE uuid = ? AND project_id = ?").get(uuid, this.pid) as Record<string, unknown> | undefined;
    if (!r) throw new UserError(`no human reference ${uuid} in this project`);
    return this.toRow(r);
  }

  private toRow(r: Record<string, unknown>): ReferenceRow {
    const id = Number(r.id);
    return {
      id, uuid: String(r.uuid), title: String(r.title), intent: (r.intent as string | null) ?? null, comment: String(r.comment), snapshot: String(r.snapshot),
      items: JSON.parse(String(r.items_json)), details: JSON.parse(String(r.details_json)), kept: JSON.parse(String(r.kept_json)), stats_window: JSON.parse(String(r.stats_window_json)),
      source_surface: String(r.source_surface), picked_at: String(r.picked_at), qr: r.qr_doc ? `qr:${r.qr_doc}~${r.qr_uuid}` : null,
      created_at: String(r.created_at), updated_at: (r.updated_at as string | null) ?? null, pushes: this.pushStats(id),
      addins: JSON.parse(String(r.addins_json ?? "[]")) as Addin[],
    };
  }

  /** The suggest-more drawer: details worth adding to this reference that its pick did not gather. */
  suggestions(id: number): Addin[] {
    const r = this.get(id);
    return suggestAddins(r.items, r.details, r.addins);
  }

  /** Adds one suggested detail: gathered now, from one item, and appended as an add-in. The pick's own details stay fixed. */
  addAddin(id: number, kind: string, value: string, reason = "", at = new Date().toISOString()): ReferenceRow {
    const r = this.get(id);
    if (!(ADDIN_KINDS as readonly string[]).includes(kind)) throw new UserError(`an add-in kind is one of: ${ADDIN_KINDS.join(", ")}`);
    const v = String(value ?? "").trim();
    if (!v || v.length > 200) throw new UserError("an add-in names a node, a DOC~UUID, a term or a decision in 1 to 200 characters");
    if (r.addins.some((a) => a.kind === kind && a.value === v)) throw new UserError(`${kind} ${v} is already an add-in of this reference`);
    if (r.addins.length >= MAX_ADDINS) throw new UserError(`a reference holds at most ${MAX_ADDINS} add-ins`);
    const gathered = gatherDetails(this.s, [addinItem(kind as AddinKind, v)], { surface: "addin", picked_at: at });
    const addins = [...r.addins, { kind: kind as AddinKind, value: v, reason: String(reason).slice(0, 200), added_at: at, gathered }];
    this.db.prepare("UPDATE human_reference SET addins_json = ?, updated_at = ? WHERE id = ? AND project_id = ?").run(JSON.stringify(addins), at, id, this.pid);
    return this.get(id);
  }

  /** The panel list: newest pick first, with the source, intent, text, date-range and push filters of the pop-up. */
  list(f: ListFilter = {}): ReferenceRow[] {
    const where = ["project_id = ?"], args: unknown[] = [this.pid];
    if (f.source) { where.push("source_surface = ?"); args.push(f.source); }
    if (f.intent) { if (f.intent === "none") where.push("intent IS NULL"); else { where.push("intent = ?"); args.push(f.intent); } }
    if (f.from) { where.push("picked_at >= ?"); args.push(f.from); }
    if (f.to) { where.push("picked_at <= ?"); args.push(f.to); }
    if (f.q) { where.push("(instr(lower(comment), lower(?)) > 0 OR instr(lower(title), lower(?)) > 0 OR instr(lower(snapshot), lower(?)) > 0)"); args.push(f.q, f.q, f.q); }
    const rows = (this.db.prepare(`SELECT * FROM human_reference WHERE ${where.join(" AND ")} ORDER BY picked_at DESC, id DESC`).all(...args) as Record<string, unknown>[]).map((r) => this.toRow(r));
    if (f.pushed === "never") return rows.filter((r) => r.pushes.sent + r.pushes.cancelled === 0);
    if (f.pushed === "sent") return rows.filter((r) => r.pushes.sent > 0);
    if (f.pushed === "cancelled-only") return rows.filter((r) => r.pushes.sent === 0 && r.pushes.cancelled > 0);
    return rows;
  }

  /** One press of Push. Every press is recorded. A clarification outside 20 to 90 words, or no Creator to receive it, is a cancelled press with its reason;
   *  a sent press raises a HUMAN_REFERENCE alert for the Creator carrying ids and counts only. */
  push(id: number, clarification: string, creator: string | null, at = new Date().toISOString(), cancel?: string): PushResult {
    const ref = this.get(id);
    const text = String(clarification ?? "").trim(), n = words(text);
    let result: "sent" | "cancelled" = "sent", reason = "";
    if (cancel !== undefined) { result = "cancelled"; reason = String(cancel).slice(0, 300) || "cancelled by the human"; }
    else if (n < MIN_WORDS || n > MAX_WORDS) { result = "cancelled"; reason = `the clarification has ${n} words; it needs ${MIN_WORDS} to ${MAX_WORDS}`; }
    else if (!creator) { result = "cancelled"; reason = "no Creator is registered for this project"; }
    const row = this.db.transaction(() => {
      const r = this.db.prepare("INSERT INTO human_reference_push (reference_id, pressed_at, clarification, words, result, reason, delivered_to) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, at, text.slice(0, 1200), n, result, reason, result === "sent" ? creator : null);
      const pushId = Number(r.lastInsertRowid);
      if (result === "sent") this.s.obs.fireHumanReference(creator!, { ref: ref.id, uuid: ref.uuid, qr: ref.qr ?? `hr:${ref.uuid}`, push: pushId, intent: ref.intent ?? "none", words: n }, at);
      return pushId;
    })();
    const p = this.pushStats(id);
    return { id: row, result, reason, words: n, delivered_to: result === "sent" ? creator : null, presses: p.sent + p.cancelled };
  }

  /** What the Creator reads: the reference and every sent clarification, oldest first. */
  forCreator(uuid: string): ReferenceRow & { clarifications: { push: number; at: string; text: string }[] } {
    const r = this.byUuid(uuid);
    const clar = this.db.prepare("SELECT id AS push, pressed_at AS at, clarification AS text FROM human_reference_push WHERE reference_id = ? AND result = 'sent' ORDER BY id").all(r.id) as { push: number; at: string; text: string }[];
    return { ...r, clarifications: clar };
  }
}

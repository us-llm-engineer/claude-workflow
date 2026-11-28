// Find: one search over everything the main canvas and its left panel can show. Each hit carries a TARGET, the place the page should take the person to:
// a Work graph, a Work node, an atomic task, a Reading reference, a Linked-graphs pair, a decision, a comment, a Build-plan item, a sheet, a reference, an action trace, a research peer peer, a system tag.
// The search reads the live tables (not the text index), so it also finds what the index never held (graphs, tasks, readings, links) and never goes stale. Every word typed must match (any case, any order).
import path from "node:path";
import type { Store } from "./store.js";
import { rankRows } from "../search/shared.js";

export type FindKind = "graph" | "node" | "task" | "reading" | "linked" | "decision" | "comment" | "plan" | "sheet" | "reference" | "trace" | "peer" | "system";
export interface FindTarget {
  graph?: string; node?: string; nodeId?: number;
  /** Atomic task key / Reading id to flash in the left panel. */
  item?: string; reading?: number;
  /** Linked graphs: the other end. The page shows the Linked graphs mode with both boxes framed. */
  other?: string;
  /** A decision opens as a pop-up when it affects no node; otherwise its nodes light up on the canvas. */
  decision?: number; lightKeys?: string[];
  sheet?: string; tag?: string; plan?: string;
}
export interface FindHit { kind: FindKind; kind_label: string; label: string; detail: string; target: FindTarget | null; rank: number }

const LABEL: Record<FindKind, string> = { graph: "Work graph", node: "Work node", task: "Atomic task", reading: "Reading reference", linked: "Linked graphs", decision: "Decision", comment: "Comment", plan: "Build plan item", sheet: "Sheet", reference: "Reference", trace: "Action trace", peer: "research peer peer", system: "System tag" };
export const FIND_PER_KIND = 8;
export const FIND_MAX_QUERY_WORDS = 8;

const short = (s: string, n = 160): string => { const t = (s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
export const words = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, FIND_MAX_QUERY_WORDS);

/** Candidates per kind before Tantivy decides: every row of the project, up to this many. */
const CANDIDATES = 5000;

/** Find. The per-kind queries read every candidate row of the project; Tantivy then keeps
 * the rows where every typed word is the start of a word in the row's text, in its own order. A row's label rank (exact, starts with, contains)
 * keeps an exact label first; at most FIND_PER_KIND hits per kind. When Tantivy is down the rows are matched by plain substring. */
export async function findAll(s: Store, q: string): Promise<FindHit[]> {
  const toks = words(q);
  if (!toks.length) return [];
  const db = s.db, pid = s.projectId, qq = toks.join(" ");
  /** The word match is done by Tantivy, so the SQL takes every row. */
  const match = (_hay: string): string => "1 = 1";
  const rows = <T>(sql: string, ...pre: (string | number)[]): T[] => db.prepare(sql).all(...pre, CANDIDATES) as T[];
  const hits: FindHit[] = [];
  const texts: string[] = [];
  const rank = (label: string): number => { const l = label.toLowerCase(); return l === qq ? 0 : l.startsWith(qq) ? 1 : l.includes(qq) ? 2 : toks.every((t) => l.includes(t)) ? 3 : 4; };
  const add = (kind: FindKind, label: string, detail: string, target: FindTarget | null, extra = ""): void => { hits.push({ kind, kind_label: LABEL[kind], label: short(label, 120), detail: short(detail), target, rank: rank(label) }); texts.push(`${label} ${detail} ${LABEL[kind]}${extra ? ` ${extra}` : ""}`); };

  for (const r of rows<{ key: string; title: string; description: string }>(`SELECT key, title, description FROM work_graph WHERE project_id = ? AND ${match("key||' '||title||' '||description")} ORDER BY id LIMIT ?`, pid))
    add("graph", r.title, r.description || `key ${r.key}`, { graph: r.key });

  for (const r of rows<{ id: number; key: string; title: string; description: string; state: string; gk: string; gt: string; tg: string }>(
    `SELECT n.id, n.key, n.title, n.description, n.state, g.key AS gk, g.title AS gt, coalesce((SELECT group_concat(t.name,' ') FROM node_tag nt JOIN system_tag t ON t.id = nt.system_tag_id WHERE nt.node_id = n.id),'') AS tg FROM work_node n JOIN work_graph g ON g.id = n.graph_id
     WHERE n.project_id = ? AND ${match("n.key||' '||n.title||' '||n.description||' '||coalesce((SELECT group_concat(t.name,' ') FROM node_tag nt JOIN system_tag t ON t.id = nt.system_tag_id WHERE nt.node_id = n.id),'')")} ORDER BY n.id LIMIT ?`, pid))
    add("node", r.title, `${r.state} · in graph "${r.gt}"${r.description ? ` · ${r.description}` : ""}`, { graph: r.gk, node: r.key, nodeId: r.id }, `${r.key} ${r.tg}`);

  for (const r of rows<{ id: number; key: string; title: string; nk: string; nt: string; gk: string; nid: number }>(
    `SELECT c.id, c.key, c.title, n.key AS nk, n.title AS nt, g.key AS gk, n.id AS nid FROM checklist_item c JOIN work_node n ON n.id = c.node_id JOIN work_graph g ON g.id = n.graph_id
     WHERE c.project_id = ? AND ${match("c.key||' '||c.title")} ORDER BY c.id LIMIT ?`, pid))
    add("task", r.title, `Atomic task of node "${r.nt}"`, { graph: r.gk, node: r.nk, nodeId: r.nid, item: r.key });

  for (const r of rows<{ id: number; address: string; title: string; read_at: string | null; ik: string; it: string; nk: string; nt: string; gk: string; nid: number }>(
    `SELECT r.id, r.address, r.title, r.read_at, c.key AS ik, c.title AS it, n.key AS nk, n.title AS nt, g.key AS gk, n.id AS nid
     FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id JOIN work_node n ON n.id = r.node_id JOIN work_graph g ON g.id = n.graph_id
     WHERE r.project_id = ? AND ${match("r.title||' '||r.address")} ORDER BY r.id LIMIT ?`, pid))
    add("reading", r.title, `${r.read_at ? "read" : "not read yet"} · ${r.address} · task "${r.it}" of node "${r.nt}"`, { graph: r.gk, node: r.nk, nodeId: r.nid, item: r.ik, reading: r.id });

  for (const r of rows<{ ak: string; at: string; bk: string; bt: string; note: string }>(
    `SELECT a.key AS ak, a.title AS at, b.key AS bk, b.title AS bt, l.note FROM graph_link l JOIN work_graph a ON a.id = l.from_graph_id JOIN work_graph b ON b.id = l.to_graph_id
     WHERE l.project_id = ? AND ${match("a.key||' '||a.title||' '||b.key||' '||b.title||' '||l.note")} ORDER BY l.created_at LIMIT ?`, pid))
    add("linked", `${r.at} → ${r.bt}`, r.note || "Two work graphs linked as a whole", { graph: r.ak, other: r.bk });

  for (const r of rows<{ id: number; key: string; text: string; why: string }>(
    `SELECT id, key, text, why FROM decision WHERE project_id = ? AND ${match("key||' '||text||' '||why")} ORDER BY id DESC LIMIT ?`, pid)) {
    const scope = db.prepare("SELECT n.key FROM decision_scope d JOIN work_node n ON n.id = d.node_id WHERE d.decision_id = ? ORDER BY n.id").all(r.id) as { key: string }[];
    add("decision", r.text, `decision ${r.key}${scope.length ? ` · affects ${scope.length} Work node${scope.length === 1 ? "" : "s"}` : " · affects no Work node"} · ${r.why}`, { decision: r.id, lightKeys: scope.map((x) => x.key) });
  }

  for (const r of rows<{ id: number; body: string; author: string; did: number | null; nk: string | null; nt: string | null; gk: string | null; nid: number | null }>(
    `SELECT c.id, c.body, c.author, c.decision_id AS did, n.key AS nk, n.title AS nt, g.key AS gk, n.id AS nid FROM comment c LEFT JOIN work_node n ON n.id = c.node_id LEFT JOIN work_graph g ON g.id = n.graph_id
     WHERE c.project_id = ? AND ${match("c.body")} ORDER BY c.id DESC LIMIT ?`, pid))
    add("comment", r.body, `${r.author}'s comment on ${r.nk ? `node "${r.nt}"` : "a decision"}`, r.nk ? { graph: r.gk!, node: r.nk, nodeId: r.nid! } : { decision: r.did! });

  for (const r of rows<{ id: number; key: string; title: string; weight: number }>(
    `SELECT id, key, title, weight FROM plan_item WHERE project_id = ? AND ${match("key||' '||title")} ORDER BY ordinal LIMIT ?`, pid)) {
    const g = db.prepare("SELECT g.key FROM plan_item_graph pg JOIN work_graph g ON g.id = pg.work_graph_id WHERE pg.plan_item_id = ? ORDER BY g.id").all(r.id) as { key: string }[];
    add("plan", r.title, `Build plan item, weight ${r.weight}, draws on ${g.length} work graph${g.length === 1 ? "" : "s"}`, g.length ? { graph: g[0]!.key, plan: r.key } : null);
  }

  for (const r of rows<{ key: string; title: string }>(`SELECT key, title FROM sheet WHERE project_id = ? AND ${match("key||' '||title")} ORDER BY ordinal LIMIT ?`, pid))
    add("sheet", r.title, "A sheet (a saved set of work graphs)", { sheet: r.key });

  for (const r of rows<{ id: number; label: string; state: string; nk: string; nt: string; gk: string; nid: number }>(
    `SELECT t.id, t.label, t.state, n.key AS nk, n.title AS nt, g.key AS gk, n.id AS nid FROM action_trace t JOIN work_node n ON n.id = t.node_id JOIN work_graph g ON g.id = n.graph_id
     WHERE t.project_id = ? AND ${match("t.label")} ORDER BY t.id DESC LIMIT ?`, pid))
    add("trace", r.label, `${r.state} trace on node "${r.nt}"`, { graph: r.gk, node: r.nk, nodeId: r.nid });

  for (const r of rows<{ name: string; kind: string }>(`SELECT name, kind FROM system_tag WHERE project_id = ? AND ${match("name||' '||kind")} ORDER BY name LIMIT ?`, pid))
    add("system", r.name, `A ${r.kind} tag: filters the canvas to its Work nodes`, { tag: r.name });

  const ranked = await rankRows({
    dir: path.join(s.dir, "search-index", "find"), q: qq, rows: hits.map((h, i) => ({ h, text: texts[i]! })), limit: CANDIDATES,
    fields: (x) => ({ term: x.h.label, what: x.h.detail, why: x.h.kind_label, examples: x.text, tags: x.h.kind }),
  });
  const order = Object.keys(LABEL);
  const position = new Map(ranked.rows.map((x, i) => [x.h, i]));
  const sorted = ranked.rows.map((x) => x.h).sort((a, b) => a.rank - b.rank || position.get(a)! - position.get(b)! || order.indexOf(a.kind) - order.indexOf(b.kind));
  const perKind = new Map<FindKind, number>();
  const out: FindHit[] = [];
  for (const h of sorted) {
    const n = perKind.get(h.kind) ?? 0;
    if (n >= FIND_PER_KIND) continue;
    perKind.set(h.kind, n + 1);
    out.push(h);
  }
  return out;
}

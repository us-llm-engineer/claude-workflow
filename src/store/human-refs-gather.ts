// Human references: what the app gathers around a pick, 2 and 4: "our app logic must intelligently collect
// more related information, statistics for a more rounded answers"; "Linked items + states, Stats of the pick vs rest, Where and when"; "For now, pick your
// list for the MVP and be safe"). The MVP list is fixed (human-references-brainstorm.md, "MVP gathered details"):
//   always: identity, provenance, content;
//   chart points and report results: statistics of the pick against the rest;
//   work nodes, edges and Definition View nodes: relations and graph measures;
//   code lines: history and outcome of the attempts on the range; decisions and nodes: history and activity;
//   research findings: which tasks cite the DOC~UUID.
// Choosing details by intent, or ranking them, is deferred to research. Each source is gathered on its own: one that fails is named under `errors`
// and never stops the save. Every list is capped, so a pick gets only enough details.
import type { Store } from "./store.js";
import type { PickItem } from "./human-refs.js";

export const CAP = 10;

export interface Numbers { count: number; mean: number | null; median: number | null; min: number | null; max: number | null }
export interface SeriesStats { series: string; picked: Numbers; rest: Numbers; share: number | null; percentile: number | null }
export interface GatherContext { surface: string; picked_at: string; view?: unknown; filters?: unknown; time_range?: unknown; rest?: Record<string, unknown> }
export interface Gathered {
  identity: { type: string; id: string }[];
  provenance: { surface: string; picked_at: string; view?: unknown; filters?: unknown; time_range?: unknown };
  content: { items: number; by_type: Record<string, number> };
  stats?: SeriesStats[];
  relations?: Record<string, unknown>[];
  history?: Record<string, unknown>[];
  findings?: { ref: string; cited_by: { node: string; task: string; read: boolean }[] }[];
  definitions?: Record<string, unknown>[];
  errors?: string[];
}

const num = (v: unknown): number | null => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN; return Number.isFinite(n) ? n : null; };
const round = (n: number): number => Math.round(n * 1e6) / 1e6;

/** count, mean, median, min and max of a list of numbers (null when empty). */
export function describe(values: number[]): Numbers {
  if (!values.length) return { count: 0, mean: null, median: null, min: null, max: null };
  const v = [...values].sort((a, b) => a - b), n = v.length, mid = Math.floor(n / 2);
  return { count: n, mean: round(v.reduce((s, x) => s + x, 0) / n), median: round(n % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2), min: v[0]!, max: v[n - 1]! };
}

/** The pick against the rest, per series: the picked points' numbers, the unpicked ones', the picked share of all points, and the percentile of the picked
 *  mean among all values (the share of all values at or below it). `rest` holds the unpicked values per series, as the chart sent them. */
export function statsOf(items: PickItem[], rest: Record<string, unknown> = {}): SeriesStats[] {
  const picked = new Map<string, number[]>();
  for (const i of items) if (i.type === "point") { const y = num(i.y); if (y === null) continue; const s = String(i.series ?? ""); (picked.get(s) ?? picked.set(s, []).get(s)!).push(y); }
  return Array.from(picked.entries()).map(([series, p]) => {
    const r = (Array.isArray(rest[series]) ? (rest[series] as unknown[]) : []).map(num).filter((x): x is number => x !== null);
    const all = [...p, ...r], a = describe(p);
    return { series, picked: a, rest: describe(r), share: all.length ? round(p.length / all.length) : null, percentile: a.mean === null ? null : round((all.filter((x) => x <= a.mean!).length / all.length) * 100) };
  });
}

const QR_REF = /\b([a-z0-9][a-z0-9._:-]{0,80}~[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/g;
/** The DOC~UUID references a pick names, anywhere in its items' strings, once each. */
export function refsIn(items: PickItem[]): string[] {
  const out = new Set<string>();
  for (const i of items) for (const v of Object.values(i)) if (typeof v === "string") for (const m of v.matchAll(QR_REF)) out.add(m[1]!.replace(/^qr:/, ""));
  return [...out].slice(0, CAP);
}

function identityOf(i: PickItem): { type: string; id: string } | null {
  const s = (v: unknown): string => String(v ?? "");
  switch (i.type) {
    case "node": return i.key ? { type: "node", id: s(i.key) } : null;
    case "edge": return i.from && i.to ? { type: "edge", id: `${s(i.from)}->${s(i.to)}` } : null;
    case "point": return { type: "point", id: `${s(i.series)}@${s(i.x)}` };
    case "code": return i.file ? { type: "code", id: `${s(i.file)}:${s(i.start)}-${s(i.end)}` } : null;
    case "row": return i.key ? { type: s(i.kind || "row"), id: s(i.key) } : null;
    default: return null;
  }
}

export function gatherDetails(s: Store, items: PickItem[], ctx: GatherContext): Gathered {
  const db = s.db, pid = s.projectId, errors: string[] = [];
  const by_type: Record<string, number> = {};
  for (const i of items) by_type[i.type] = (by_type[i.type] ?? 0) + 1;
  const identity = items.map(identityOf).filter((x): x is { type: string; id: string } => !!x);
  const out: Gathered = {
    identity: identity.filter((x, k) => identity.findIndex((y) => y.type === x.type && y.id === x.id) === k).slice(0, 50),
    provenance: { surface: ctx.surface, picked_at: ctx.picked_at, ...(ctx.view !== undefined ? { view: ctx.view } : {}), ...(ctx.filters !== undefined ? { filters: ctx.filters } : {}), ...(ctx.time_range !== undefined ? { time_range: ctx.time_range } : {}) },
    content: { items: items.length, by_type },
  };
  const step = <T>(name: string, fn: () => T): T | undefined => { try { return fn(); } catch (e) { errors.push(`${name}: ${(e as Error).message}`); return undefined; } };

  // Charts and reports: statistics of the pick against the rest.
  if (by_type.point) { const st = step("stats", () => statsOf(items, ctx.rest)); if (st?.length) out.stats = st; }

  // Work nodes and edges: relations, graph measures, history and activity.
  const nodeKeys = new Set<string>();
  for (const i of items) { if (i.type === "node" && i.key) nodeKeys.add(String(i.key)); if (i.type === "edge") { if (i.from) nodeKeys.add(String(i.from)); if (i.to) nodeKeys.add(String(i.to)); } }
  if (nodeKeys.size) {
    const rel = step("relations", () => {
      const node = db.prepare("SELECT n.id, n.key, n.title, n.state, g.key AS graph FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.project_id = ? AND n.key = ? ORDER BY n.id LIMIT 1");
      const neigh = db.prepare("SELECT 'in' AS dir, n.key, n.state FROM work_edge e JOIN work_node n ON n.id = e.from_node_id WHERE e.to_node_id = ? UNION ALL SELECT 'out', n.key, n.state FROM work_edge e JOIN work_node n ON n.id = e.to_node_id WHERE e.from_node_id = ?");
      const tasks = db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id)), 0) AS done FROM checklist_item c WHERE c.node_id = ?");
      const reads = db.prepare("SELECT COUNT(*) AS total, COUNT(read_at) AS read FROM lab_reading WHERE node_id = ?");
      const isDecision = db.prepare("SELECT 1 FROM decision_node WHERE node_id = ?");
      const hist = db.prepare("SELECT (SELECT COUNT(*) FROM attempt WHERE node_id = ?) AS attempts, (SELECT MAX(created_at) FROM attempt WHERE node_id = ?) AS last_attempt, (SELECT COUNT(*) FROM comment WHERE node_id = ?) AS comments, (SELECT MAX(created_at) FROM comment WHERE node_id = ?) AS last_comment");
      const relations: Record<string, unknown>[] = [], history: Record<string, unknown>[] = [];
      for (const key of [...nodeKeys].slice(0, CAP)) {
        const n = node.get(pid, key) as { id: number; key: string; title: string; state: string; graph: string } | undefined;
        if (!n) continue;
        const nb = neigh.all(n.id, n.id) as { dir: "in" | "out"; key: string; state: string }[];
        const t = tasks.get(n.id) as { total: number; done: number }, r = reads.get(n.id) as { total: number; read: number };
        relations.push({ node: n.key, graph: n.graph, title: n.title, state: n.state, decision: !!isDecision.get(n.id),
          in_degree: nb.filter((x) => x.dir === "in").length, out_degree: nb.filter((x) => x.dir === "out").length,
          neighbours: nb.slice(0, CAP).map((x) => ({ node: x.key, state: x.state, dir: x.dir })),
          tasks: { total: t.total, done: t.done }, readings: { total: r.total, read: r.read } });
        const h = hist.get(n.id, n.id, n.id, n.id) as { attempts: number; last_attempt: string | null; comments: number; last_comment: string | null };
        history.push({ node: n.key, attempts: h.attempts, last_attempt: h.last_attempt, comments: h.comments, last_comment: h.last_comment, tasks_done: t.done, tasks_total: t.total });
      }
      return { relations, history };
    });
    if (rel?.relations.length) out.relations = rel.relations;
    if (rel?.history.length) out.history = rel.history;
  }

  // Code lines: the attempts whose ranges overlap the picked lines, and their outcome.
  const code = items.filter((i) => i.type === "code" && i.file).slice(0, CAP);
  if (code.length) {
    const h = step("code history", () => {
      const q = db.prepare("SELECT a.peer, a.verdict, a.started_at, a.rework_lines FROM code_attempt_range r JOIN code_attempt a ON a.read_attempt_id = r.read_attempt_id WHERE a.project_id = ? AND r.file = ? AND r.start_line <= ? AND r.end_line >= ? GROUP BY a.read_attempt_id ORDER BY a.started_at DESC");
      return code.map((i) => {
        const start = num(i.start) ?? 1, end = num(i.end) ?? start;
        const rows = q.all(pid, String(i.file), end, start) as { peer: string; verdict: string | null; started_at: string; rework_lines: number | null }[];
        const verdicts: Record<string, number> = {};
        for (const x of rows) verdicts[x.verdict ?? "open"] = (verdicts[x.verdict ?? "open"] ?? 0) + 1;
        return { code: `${String(i.file)}:${start}-${end}`, attempts: rows.length, verdicts, peers: [...new Set(rows.map((x) => x.peer))].slice(0, CAP), rework_lines: rows.reduce((a, x) => a + (x.rework_lines ?? 0), 0), last_attempt: rows[0]?.started_at ?? null };
      });
    });
    if (h?.length) out.history = [...(out.history ?? []), ...h];
  }

  // Decisions picked as rows: history and activity.
  const decisions = items.filter((i) => i.type === "row" && i.kind === "decision" && i.key).slice(0, CAP);
  if (decisions.length) {
    const h = step("decision history", () => {
      const q = db.prepare("SELECT d.id, d.key, d.created_at, (SELECT COUNT(*) FROM comment c WHERE c.decision_id = d.id) AS comments, (SELECT COUNT(*) FROM decision x WHERE x.improves_id = d.id) AS improved_by FROM decision d WHERE d.project_id = ? AND d.key = ? ORDER BY d.id DESC LIMIT 1");
      return decisions.map((i) => q.get(pid, String(i.key)) as Record<string, unknown> | undefined).filter((x): x is Record<string, unknown> => !!x).map((d) => ({ decision: d.key, created_at: d.created_at, comments: d.comments, improved_by: d.improved_by }));
    });
    if (h?.length) out.history = [...(out.history ?? []), ...h];
  }


  // Research findings: which tasks cite the DOC~UUID in their Reading references.
  const refs = refsIn(items);
  if (refs.length) {
    const f = step("findings", () => {
      const q = db.prepare("SELECT n.key AS node, c.key AS task, r.read_at FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id JOIN work_node n ON n.id = c.node_id WHERE r.project_id = ? AND (r.address = ? OR r.address LIKE ?) ORDER BY r.id LIMIT ?");
      return refs.map((ref) => {
        const [doc, uuid] = ref.split("~") as [string, string];
        const rows = q.all(pid, `qr:${ref}`, `qr:${doc}~${uuid}%`, CAP) as { node: string; task: string; read_at: string | null }[];
        return { ref, cited_by: rows.map((x) => ({ node: x.node, task: x.task, read: x.read_at !== null })) };
      });
    });
    if (f?.length) out.findings = f;
  }

  if (errors.length) out.errors = errors;
  return out;
}

// ---- Add-ins: the suggest-more drawer offers details the pick did not gather; each one the human adds is gathered NOW,
// by the same gatherDetails on one item, and appended to the reference as an add-in. The details gathered at the pick stay fixed.
export const ADDIN_KINDS = ["node", "ref", "term", "decision"] as const;
export type AddinKind = (typeof ADDIN_KINDS)[number];
export interface Addin { kind: AddinKind; value: string; reason: string; added_at?: string; gathered?: Gathered }
export const MAX_ADDINS = 20, MAX_SUGGESTIONS = 12;

/** The one item an add-in gathers from. */
export function addinItem(kind: AddinKind, value: string): PickItem {
  switch (kind) {
    case "node": return { type: "node", key: value, label: value };
    case "ref": return { type: "text", text: value };
    case "term": return { type: "row", kind: "definition", key: value, label: value };
    case "decision": return { type: "row", kind: "decision", key: value, label: value };
  }
}

/** What else is worth gathering for this pick: neighbours of the picked nodes that were not picked, DOC~UUID references and [[terms]] named in the picked text
 *  whose details were not gathered, and none that is already an add-in. Pure: from the items, the fixed details and the add-ins only. */
export function suggestAddins(items: PickItem[], details: Record<string, unknown>, addins: Addin[]): Addin[] {
  const have = new Set(addins.map((a) => `${a.kind}:${a.value}`)), out: Addin[] = [];
  const add = (a: Addin): void => { const k = `${a.kind}:${a.value}`; if (!have.has(k) && out.length < MAX_SUGGESTIONS) { have.add(k); out.push(a); } };
  const arr = (k: string): Record<string, unknown>[] => (Array.isArray(details[k]) ? (details[k] as Record<string, unknown>[]) : []);
  const pickedNodes = new Set(arr("relations").map((r) => String(r.node)));
  for (const i of items) if (i.type === "node" && i.key) pickedNodes.add(String(i.key));
  for (const r of arr("relations")) for (const nb of (Array.isArray(r.neighbours) ? r.neighbours : []) as { node: string; dir: string }[]) {
    if (!pickedNodes.has(nb.node)) add({ kind: "node", value: nb.node, reason: `${nb.dir === "in" ? "leads into" : "follows"} ${String(r.node)}` });
  }
  const cited = new Set(arr("findings").map((f) => String(f.ref)));
  for (const ref of refsIn(items)) if (!cited.has(ref)) add({ kind: "ref", value: ref, reason: "named in the picked text" });
  const known = new Set(arr("definitions").map((d) => String(d.term)));
  for (const i of items) for (const m of String(i.text ?? i.label ?? "").matchAll(/\[\[([^\]\n]{1,120})\]\]/g)) { const t = m[1]!.trim(); if (t && !known.has(t)) add({ kind: "term", value: t, reason: "a [[term]] in the picked text" }); }
  return out;
}

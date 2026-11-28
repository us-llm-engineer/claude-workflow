// The three-level harness, database side. Reads a graph into the pure rules in constraints.ts and holds the two gates:
//   growth gate: adding an edge to an Idea-implementation or Build plan graph is refused while the graph breaks a rule (the "next loop" is refused);
//   tick gate: a task cannot be ticked while a node upstream is unfinished, or while the task's own Reading references are unread. There is no quota of references.
// A Graph-node or a Variant is finished when its embedded graph is finished; this is computed here and never stored.
import type { Db } from "../db/database.js";
import { UserError } from "../util/errors.js";
import { checkGraph, layers, loopOfLayer, loopsFor, type LabGraph, type Violation } from "./constraints.js";

export type ScopeKind = "idea_implementation" | "experiment" | "build_plan";
export interface Scope { kind: ScopeKind; budget: number }

export function scopeOf(db: Db, graphId: number): Scope | null {
  const lg = db.prepare("SELECT kind, loop_budget FROM lab_graph WHERE graph_id = ?").get(graphId) as { kind: string; loop_budget: number } | undefined;
  if (lg && (lg.kind === "idea_implementation" || lg.kind === "experiment")) return { kind: lg.kind, budget: lg.loop_budget };
  const bp = db.prepare("SELECT loop_budget FROM lab_build_plan WHERE graph_id = ?").get(graphId) as { loop_budget: number } | undefined;
  return bp ? { kind: "build_plan", budget: bp.loop_budget } : null;
}

/** The loop budget of any graph: 1, 2 or 4, default 1. */
export function budgetOf(db: Db, graphId: number): number {
  const sc = scopeOf(db, graphId);
  if (sc) return sc.budget;
  return (db.prepare("SELECT loop_budget AS b FROM lab_graph_budget WHERE graph_id = ?").get(graphId) as { b: number } | undefined)?.b ?? 1;
}

/** Every node's loop, DERIVED from its layer: layers 0-3 are loop 1, 4-7 loop 2, ... */
export function withBands(g: LabGraph): LabGraph { const lay = layers(g), depth = g.nodes.length ? Math.max(...lay.values()) + 1 : 0; for (const n of g.nodes) n.loop = loopOfLayer(lay.get(n.id) ?? 0, depth); return g; }
/** How many layers the graph has (the longest path, in nodes); 0 for an empty graph. */
export function depthOf(g: LabGraph): number { if (!g.nodes.length) return 0; return Math.max(...layers(g).values()) + 1; }
/** The loops that exist in the project database for this graph: the highest one with a description row, and at least 1 (loop 1 always exists). */
export function materializedLoops(db: Db, graphId: number): number {
  return (db.prepare("SELECT COALESCE(MAX(loop), 1) AS m FROM lab_loop WHERE graph_id = ?").get(graphId) as { m: number }).m;
}
/** The loop a graph would need after a change, when that loop does not exist yet (the change must be filed, then resolved with resolve_loops); null when every loop it needs exists. */
export function newLoopNeeded(db: Db, graphId: number, g: LabGraph): number | null {
  const need = Math.max(1, ...withBands({ ...g, nodes: g.nodes.map((n) => ({ ...n })) }).nodes.map((n) => n.loop ?? 1));
  return need > materializedLoops(db, graphId) ? need : null;
}

/** Loops are derived, so an old wire can start to climb between loops without anyone touching it (another wire moved a layer). Only a wire that is being ADDED needs a reason from a person; every other climbing wire that has
 *  none counts as "loop boundary", so growth in one corner never fails because of a wire elsewhere. `except` is the wire being added ("a>b"): it keeps its missing reason so R4 asks for one. */
export function fillBoundaryReasons(g: LabGraph, except?: string): LabGraph {
  const loopOf = new Map(g.nodes.map((n) => [n.id, n.loop ?? 1] as const));
  g.reasons ??= {};
  for (const [a, b] of g.edges) { const k = `${a}>${b}`; if (k !== except && (loopOf.get(a) ?? 1) < (loopOf.get(b) ?? 1) && !(g.reasons[k] ?? "").trim()) g.reasons[k] = "loop boundary"; }
  return g;
}

/** The graph as the pure rules see it (loops derived from layers). A Graph-node counts as an Experiment node (it stands for an embedded Experiment or Idea-implementation graph). */
export function loadGraph(db: Db, graphId: number, budget: number): LabGraph {
  const nodes = db.prepare("SELECT n.key AS id, COALESCE(ln.kind, 'other') AS kind, COALESCE(ln.loop, 1) AS loop FROM work_node n LEFT JOIN lab_node ln ON ln.node_id = n.id WHERE n.graph_id = ? ORDER BY n.id").all(graphId) as { id: string; kind: "experiment" | "other"; loop: number }[];
  const edges = (db.prepare("SELECT a.key AS a, b.key AS b FROM work_edge e JOIN work_node a ON a.id = e.from_node_id JOIN work_node b ON b.id = e.to_node_id WHERE e.graph_id = ? ORDER BY e.rowid").all(graphId) as { a: string; b: string }[]).map((e) => [e.a, e.b] as [string, string]);
  const reasons: Record<string, string> = {};
  for (const r of db.prepare("SELECT a.key AS a, b.key AS b, r.reason FROM lab_edge_reason r JOIN work_node a ON a.id = r.from_node_id JOIN work_node b ON b.id = r.to_node_id WHERE r.graph_id = ?").all(graphId) as { a: string; b: string; reason: string }[]) reasons[`${r.a}>${r.b}`] = r.reason;
  return fillBoundaryReasons(withBands({ nodes, edges, loopBudget: budget, reasons }));
}

/** Violations of the rules for the graph as it is now (nothing is thrown); an empty list for a graph outside the three levels. */
export function graphViolations(db: Db, graphId: number): Violation[] {
  const sc = scopeOf(db, graphId);
  try { return checkGraph(loadGraph(db, graphId, budgetOf(db, graphId)), { tree: false, frame: !sc }); } catch (e) { return [{ rule: "R0", message: (e as Error).message, nodes: [] }]; }
}

/** Refuse growth. Checked BEFORE the edge is written, on the graph as it would be with `added` (the friendly path: it names the nodes), and again after the write inside the transaction
 *  (a violation throws and the transaction rolls the edge back). The database's own triggers (migration 075) are the backstop for a write that goes around this code. */
export function assertGrowth(db: Db, graphId: number, added?: { a: string; b: string; reason?: string }): void {
  const sc = scopeOf(db, graphId);
  if (sc?.kind === "experiment") return;   // Experiment graphs are saved whole (save_experiment_graph)
  let v: Violation[];
  try {
    const g = loadGraph(db, graphId, budgetOf(db, graphId));
    if (added && !g.edges.some(([x, y]) => x === added.a && y === added.b)) { g.edges.push([added.a, added.b]); if (added.reason?.trim() && g.reasons) g.reasons[`${added.a}>${added.b}`] = added.reason.trim(); withBands(g); fillBoundaryReasons(g, added.reason?.trim() ? undefined : `${added.a}>${added.b}`); }   // the new edge may move layers: loops follow; only the new wire needs a person's reason
    // R5 (branch limits) is judged on the nodes THIS edge touches: an older node already over a limit must not block an edit elsewhere in its graph (the migration re-hangs those); the database trigger and
    // resolve_loops check the limits on the whole result.
    v = checkGraph(g, { tree: false, growth: true, frame: !sc }).filter((x) => x.rule !== "R5" || (!!added && x.nodes.some((n) => (n === added.a && /branches to/.test(x.message)) || (n === added.b && /pointed to/.test(x.message)))));
  } catch (e) { throw new UserError((e as Error).message); }
  if (v.length) throw new UserError(`the graph may not grow: ${v.map((x) => `${x.rule}: ${x.message}`).join("; ")}. Nothing was changed.`);
}

/** Runs a write; a refusal by the layer-rule triggers (migration 075) becomes a readable message that says nothing was changed. */
export function refuseAsUser<T>(fn: () => T): T {
  try { return fn(); } catch (e) {
    const m = (e as Error).message ?? "";
    if (/^three-level rule R\d/.test(m)) throw new UserError(`${m}. Nothing was changed.`);
    throw e;
  }
}

// ---------- finished nodes ----------
export function embeddedComplete(db: Db, embeddedGraphId: number): boolean {
  const r = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(state = 'done'), 0) AS d FROM work_node WHERE graph_id = ?").get(embeddedGraphId) as { n: number; d: number };
  return r.n > 0 && r.n === r.d;
}
export function effectiveDone(db: Db, nodeId: number): boolean {
  const n = db.prepare("SELECT state FROM work_node WHERE id = ?").get(nodeId) as { state: string } | undefined;
  if (!n) return false;
  if (n.state === "done") return true;
  const emb = (db.prepare("SELECT embedded_graph_id AS g FROM lab_graph_node WHERE node_id = ?").get(nodeId)
    ?? db.prepare("SELECT gn.embedded_graph_id AS g FROM lab_variant v JOIN lab_graph_node gn ON gn.node_id = v.graph_node_id WHERE v.node_id = ?").get(nodeId)) as { g: number } | undefined;
  return emb ? embeddedComplete(db, emb.g) : false;
}
/** Keys of the nodes upstream of this one (along the edges, back to the starting node) that are not finished. */
export function unfinishedAncestors(db: Db, nodeId: number): string[] {
  const rows = db.prepare(
    `WITH RECURSIVE up(id) AS (SELECT from_node_id FROM work_edge WHERE to_node_id = @id UNION SELECT e.from_node_id FROM work_edge e JOIN up ON e.to_node_id = up.id)
     SELECT n.id, n.key FROM up JOIN work_node n ON n.id = up.id ORDER BY n.id`).all({ id: nodeId }) as { id: number; key: string }[];
  return rows.filter((r) => !effectiveDone(db, r.id)).map((r) => r.key);
}

// ---------- Reading references ----------
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const ADDRESS_HELP = "qr:DOC~UUID, idea:<node id>#title|what|why|motivation, node:<node id>, stack:<slug>/<id> or url:https://...";
export function checkAddress(db: Db, pid: number, address: string): void {
  const m = /^([a-z]+):(\S+)$/.exec(address);
  if (!m) throw new UserError(`a Reading reference address looks like ${ADDRESS_HELP}`);
  const scheme = m[1]!, rest = m[2]!;
  const bad = (why: string): never => { throw new UserError(`bad ${scheme}: address: ${why}. Addresses: ${ADDRESS_HELP}`); };
  if (scheme === "qr") { if (!/^[^~\s]+~[^~\s]+$/.test(rest)) bad("use qr:DOC~UUID"); }
  else if (scheme === "idea") {
    const mm = new RegExp(`^(${UUID})#(title|what|why|motivation)$`).exec(rest);
    if (!mm) return bad("use idea:<node id>#what (or why, motivation, title)");
    if (!db.prepare("SELECT 1 FROM work_node n JOIN lab_idea i ON i.node_id = n.id WHERE n.project_id = ? AND n.uuid = ?").get(pid, mm[1])) bad("no Original-idea node has that id");
  } else if (scheme === "node") {
    if (!new RegExp(`^${UUID}$`).test(rest) || !db.prepare("SELECT 1 FROM work_node WHERE project_id = ? AND uuid = ?").get(pid, rest)) bad("no work node has that id");
  } else if (scheme === "decision") bad("there are no decisions any more. What to do: cite the human's own words, a qr:DOC~UUID extraction of a human-prompt or human-interview source, or point at a Decision node");
  else if (scheme === "stack") { if (!/^[a-z0-9_-]+\/\S+$/.test(rest)) bad("use stack:<slug>/<id>"); }
  else if (scheme === "url") { if (!/^https?:\/\/\S+$/.test(rest)) bad("use url:https://..."); }
  else bad("unknown scheme");
}
/**: an AGENT registers only qr: (and url:) references. node:, idea: and stack: are picked by the human in the Web UI
 *  (Human references, Ctrl+drag), which writes them into the by-human system so agents read them through qr. Old rows stay as they are; only new registrations are checked. */
export const AGENT_SCHEMES = ["qr", "url"] as const;
export function assertAgentAddress(address: string): void {
  const scheme = /^([a-z]+):/.exec(address)?.[1];
  if (scheme === "node" || scheme === "idea" || scheme === "stack")
    throw new UserError(`refused: a ${scheme}: reference is registered by the human in the Web UI only, not by an agent. What to do: cite the passage with a qr:DOC~UUID extraction (qr_extract_add), or ask the human to pick it with Ctrl+drag (Human references); the page then makes it a qr source you can cite.`);
}
/** What the agent should run to read a reference again (qr fails loudly when the passage moved). */
export function readCommand(address: string): string {
  const [scheme, ...r] = address.split(":"); const rest = r.join(":");
  if (scheme === "qr") return `qr read ${rest}`;
  if (scheme === "idea") return `read the ${rest.split("#")[1]} of Original-idea node ${rest.split("#")[0]} on the page`;
  return `open ${address}`;
}
/** The page's summary of a graph: how many Reading references its nodes carry and how many atomic tasks they count. There is no quota; a task is gated only by its own unread references. */
export function readingsRule(db: Db, graphId: number): { have: number; items: number } {
  const c = (sql: string) => (db.prepare(sql).get(graphId) as { n: number }).n;
  return { have: c("SELECT COUNT(*) AS n FROM lab_reading r JOIN work_node n ON n.id = r.node_id WHERE n.graph_id = ?"), items: c("SELECT COUNT(*) AS n FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE n.graph_id = ?") };
}

/** The tick gate (see the header). Throws a UserError that says what to do. */
export function gateTick(db: Db, nodeId: number, nodeKey: string, itemId: number, itemKey: string, skipReadings = false): void {
  // a task with no Reading reference of its own is never accepted as done, in ANY graph, and the Creator's takeover cannot overrule it.
  if (!db.prepare("SELECT 1 FROM lab_reading WHERE checklist_item_id = ?").get(itemId)) throw new UserError(`task "${itemKey}" of node "${nodeKey}" has no Reading reference of its own, so it is never accepted as done. Add one (add_reading) and read it before ticking.`);
  const n = db.prepare("SELECT graph_id FROM work_node WHERE id = ?").get(nodeId) as { graph_id: number } | undefined;
  if (!n || !scopeOf(db, n.graph_id)) return;
  const open = unfinishedAncestors(db, nodeId);
  if (open.length) throw new UserError(`node "${nodeKey}" cannot be checklisted yet: ${open.length} node${open.length === 1 ? "" : "s"} upstream ${open.length === 1 ? "is" : "are"} not finished (first: "${open[0]}"). Finish the earlier work first.`);
  const unread = db.prepare("SELECT id, address FROM lab_reading WHERE checklist_item_id = ? AND read_at IS NULL ORDER BY id").all(itemId) as { id: number; address: string }[];
  // skipReadings: the Creator's takeover, recorded by the caller. Only the reading-read requirement is overruled.
  if (unread.length && !skipReadings) throw new UserError(`task "${itemKey}" of node "${nodeKey}" has ${unread.length} Reading reference${unread.length === 1 ? "" : "s"} not read yet. Read each one again before working (${unread.map((r) => `#${r.id}: ${readCommand(r.address)}`).join("; ")}) and tick it with tick_reading.`);
}

/** Writes every node's derived loop (balanced bands, see loopOfLayer) for one graph. Called by the store after every write that can move a layer: an edge added or removed, a node removed, a graph resolved. */
export function deriveLoops(db: Db, projectId: number, graphId: number): void {
  //: the loop spans the project's loop_layer_cap layers (4 unless the project is set lower): loops = ceil(depth / cap), at most 4.
  const cap = (db.prepare("SELECT loop_layer_cap AS c FROM project WHERE id = ?").get(projectId) as { c: number } | undefined)?.c ?? 4;
  db.prepare("INSERT INTO lab_node (node_id, project_id, kind, loop) SELECT l.node_id, ?, 'other', MIN(4, (l.layer * MIN(4, (d.depth + CAST(? AS INTEGER) - 1) / CAST(? AS INTEGER))) / d.depth + 1) FROM lab_node_layer l JOIN lab_graph_depth d ON d.graph_id = l.graph_id WHERE l.graph_id = ? ON CONFLICT(node_id) DO UPDATE SET loop = excluded.loop WHERE loop <> excluded.loop").run(projectId, cap, cap, graphId);
}

/** Gives every loop the graph's layers need a row with a drafted description when it has none (the Creator edits it with resolve_loops). Used where a whole graph is saved at once (an Experiment graph), never to open a loop on growth. */
export function ensureLoopRows(db: Db, projectId: number, graphId: number, depth: number): void {
  const loops = loopsFor(depth);
  for (let l = 1; l <= loops; l++) {
    const ls = Array.from({ length: depth }, (_, i) => i).filter((i) => loopOfLayer(i, depth) === l);
    db.prepare("INSERT OR IGNORE INTO lab_loop (graph_id, project_id, loop, description) VALUES (?, ?, ?, ?)").run(graphId, projectId, l, `Layers ${ls[0]! + 1} to ${ls[ls.length - 1]! + 1} of the graph (drafted by the system; the Creator edits it)`);
  }
}

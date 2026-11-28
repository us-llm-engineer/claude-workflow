// Layered graphs: "A graph must be at least three-level deep and forms a connected Graph. So, upsert_graph must specify nodes, edges and your Project database schema must constrain those as well."
// The pure rules (shapeProblems) check a spec before anything is written and name what is wrong; migration 102 makes the database refuse the rest. defineGraph writes a whole graph in ONE transaction and only then lets the
// database prove it (UPDATE work_graph SET layered = 1: the trigger checks v_graph_shape). A layered graph takes later nodes only together with their edges (extendGraph / upsert_node after, before).
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";

export interface NodeSpec { name: string; title: string; description?: string }
export interface EdgeSpec { from: string; to: string }
export interface GraphSpec { name: string; title: string; description?: string; nodes: NodeSpec[]; edges: EdgeSpec[] }
export const MIN_LEVELS = 3, MIN_NODES = 3;

/** Why a node and edge set is not a layered graph; empty when it is: at least 3 nodes, unique names, edges between known nodes, no self-edge, no cycle, ONE connected component, and a path of at least three nodes. */
export function shapeProblems(nodeNames: string[], edges: [string, string][]): string[] {
  const problems: string[] = [], names = new Set(nodeNames);
  if (names.size !== nodeNames.length) problems.push("node names must be unique");
  if (names.size < MIN_NODES) problems.push(`a graph needs at least ${MIN_NODES} nodes (it has ${names.size})`);
  const out = new Map<string, string[]>(), und = new Map<string, string[]>(); for (const n of names) { out.set(n, []); und.set(n, []); }
  for (const [a, b] of edges) {
    if (!names.has(a) || !names.has(b)) { problems.push(`edge ${a} -> ${b} names a node that is not in the graph`); continue; }
    if (a === b) { problems.push(`edge ${a} -> ${b} joins a node to itself`); continue; }
    out.get(a)!.push(b); und.get(a)!.push(b); und.get(b)!.push(a);
  }
  if (problems.length) return problems;
  // acyclic and longest path (in nodes), by repeated relaxation over a topological order
  const indeg = new Map<string, number>(); for (const n of names) indeg.set(n, 0); for (const [, bs] of out) for (const b of bs) indeg.set(b, indeg.get(b)! + 1);
  const queue = [...names].filter((n) => indeg.get(n) === 0), depth = new Map<string, number>(); for (const n of names) depth.set(n, 1);
  let seen = 0; while (queue.length) { const n = queue.shift()!; seen++; for (const b of out.get(n)!) { depth.set(b, Math.max(depth.get(b)!, depth.get(n)! + 1)); indeg.set(b, indeg.get(b)! - 1); if (indeg.get(b) === 0) queue.push(b); } }
  if (seen !== names.size) return ["the edges form a cycle: a graph is a chain of steps, a step cannot lead back to itself"];
  const first = [...names][0]!, reached = new Set([first]), stack = [first];
  while (stack.length) { const n = stack.pop()!; for (const m of und.get(n)!) if (!reached.has(m)) { reached.add(m); stack.push(m); } }
  if (reached.size !== names.size) problems.push(`the graph is not connected: ${names.size - reached.size} node(s) cannot be reached from "${first}" over the edges (${[...names].filter((n) => !reached.has(n)).slice(0, 5).join(", ")})`);
  const levels = Math.max(...depth.values());
  if (levels < MIN_LEVELS) problems.push(`the graph is only ${levels} level${levels === 1 ? "" : "s"} deep: the longest chain of edges must hold at least ${MIN_LEVELS} nodes`);
  return problems;
}

/** The shape the DATABASE sees for one graph (v_graph_shape): empty when it is layered-valid. */
export function dbShapeProblems(s: Store, graphId: number): string[] {
  const r = s.db.prepare("SELECT nodes, reached, levels FROM v_graph_shape WHERE graph_id = ?").get(graphId) as { nodes: number; reached: number; levels: number } | undefined;
  if (!r) return ["no such graph"];
  const p: string[] = [];
  if (r.nodes < MIN_NODES) p.push(`only ${r.nodes} node(s)`); if (r.reached !== r.nodes) p.push(`${r.nodes - r.reached} node(s) disconnected`); if (r.levels < MIN_LEVELS) p.push(`only ${r.levels} level(s) deep`);
  return p;
}
export function isLayered(s: Store, graphId: number): boolean { return (s.db.prepare("SELECT layered FROM work_graph WHERE id = ?").get(graphId) as { layered: number } | undefined)?.layered === 1; }

/** Run `fn` inside one transaction with the graph's extend flag set, then prove the shape before it ends; a layered graph that no longer fits rolls the whole thing back with the reason. */
export function withLayeredProof<T>(s: Store, graphId: number, what: string, fn: () => T): T {
  if (!isLayered(s, graphId)) return fn();
  return s.db.transaction(() => {
    s.db.prepare("INSERT OR IGNORE INTO graph_extend (graph_id) VALUES (?)").run(graphId);
    const r = fn(); s.db.prepare("DELETE FROM graph_extend WHERE graph_id = ?").run(graphId);
    const bad = dbShapeProblems(s, graphId); if (bad.length) throw new UserError(`${what} refused: the graph must stay connected and at least ${MIN_LEVELS} levels deep (${bad.join("; ")}). Nothing was changed.`);
    return r;
  }).immediate();
}

/** Create or extend a graph from a whole spec: nodes and edges together, proven layered by the database. A graph that already exists and is layered takes the spec as an extension (new nodes need edges into the graph). */
export function defineGraph(s: Store, spec: GraphSpec): { id: number; created: boolean; layered: true; nodes: number; edges: number } {
  const problems = shapeProblems(spec.nodes.map((n) => n.name), spec.edges.map((e) => [e.from, e.to]));
  const existing = s.db.prepare("SELECT id, layered FROM work_graph WHERE project_id = ? AND key = ?").get(s.projectId, spec.name) as { id: number; layered: number } | undefined;
  // an extension of an existing graph is judged on the WHOLE graph afterwards (its new nodes may attach to nodes already there), so the standalone check applies only to a new graph
  if (!existing && problems.length) throw new UserError(`upsert_graph refused: ${problems.join("; ")}. Give the graph's nodes and edges together: at least ${MIN_NODES} nodes, one connected graph, a chain of at least ${MIN_LEVELS} levels.`);
  return s.db.transaction(() => {
    s.upsertGraph(spec.name, spec.title, spec.description);
    const id = (s.db.prepare("SELECT id FROM work_graph WHERE project_id = ? AND key = ?").get(s.projectId, spec.name) as { id: number }).id;
    const layered = isLayered(s, id);
    if (layered) s.db.prepare("INSERT OR IGNORE INTO graph_extend (graph_id) VALUES (?)").run(id);
    for (const n of spec.nodes) s.upsertNode({ graphKey: spec.name, key: n.name, title: n.title, description: n.description });
    for (const e of spec.edges) s.addEdge(spec.name, e.from, e.to);
    if (layered) s.db.prepare("DELETE FROM graph_extend WHERE graph_id = ?").run(id);
    const bad = dbShapeProblems(s, id); if (bad.length) throw new UserError(`upsert_graph refused: the graph must be connected and at least ${MIN_LEVELS} levels deep (${bad.join("; ")}). Nothing was changed.`);
    if (!layered) s.db.prepare("UPDATE work_graph SET layered = 1 WHERE id = ?").run(id);   // the trigger proves it again
    const c = s.db.prepare("SELECT (SELECT COUNT(*) FROM work_node WHERE graph_id = ?) AS nodes, (SELECT COUNT(*) FROM work_edge WHERE graph_id = ?) AS edges").get(id, id) as { nodes: number; edges: number };
    return { id, created: !existing, layered: true as const, nodes: c.nodes, edges: c.edges };
  }).immediate();
}

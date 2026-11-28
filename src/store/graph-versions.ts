// Experiment graph versions: every save that changes the graph is a new, append-only version; fetch_graph_details lists them, find_diffs compares two.
import crypto from "node:crypto";
import type { Db } from "../db/database.js";
import { UserError } from "../util/errors.js";

export interface SpecNode { key: string; title: string; kind: string; loop: number; description: string }
export interface GraphSpec { nodes: SpecNode[]; edges: [string, string][]; reasons: Record<string, string> }
export interface VersionRow { id: number; version: number; sha256: string; created_by: string; created_at: string; nodes: number; edges: number }
export interface SpecDiff {
  nodes_added: SpecNode[]; nodes_removed: SpecNode[];
  nodes_changed: { key: string; changes: Record<string, [unknown, unknown]> }[];
  edges_added: [string, string][]; edges_removed: [string, string][];
  reasons_changed: { edge: string; from: string | null; to: string | null }[];
  identical: boolean;
}

/** The graph as it is now, in canonical order (nodes by key, edges sorted), so the same graph always has the same bytes and the same sha256. */
export function currentSpec(db: Db, graphId: number): GraphSpec {
  const nodes = (db.prepare("SELECT n.key, n.title, COALESCE(l.kind, 'other') AS kind, COALESCE(l.loop, 1) AS loop, n.description FROM work_node n LEFT JOIN lab_node l ON l.node_id = n.id WHERE n.graph_id = ? ORDER BY n.key").all(graphId) as SpecNode[]);
  const edges = (db.prepare("SELECT a.key AS f, b.key AS t FROM work_edge e JOIN work_node a ON a.id = e.from_node_id JOIN work_node b ON b.id = e.to_node_id WHERE e.graph_id = ?").all(graphId) as { f: string; t: string }[])
    .map((e): [string, string] => [e.f, e.t]).sort((x, y) => (x[0] + "\0" + x[1]).localeCompare(y[0] + "\0" + y[1]));
  const reasons: Record<string, string> = {};
  for (const r of db.prepare("SELECT a.key AS f, b.key AS t, r.reason FROM lab_edge_reason r JOIN work_node a ON a.id = r.from_node_id JOIN work_node b ON b.id = r.to_node_id WHERE r.graph_id = ? ORDER BY a.key, b.key").all(graphId) as { f: string; t: string; reason: string }[]) reasons[`${r.f}>${r.t}`] = r.reason;
  return { nodes, edges, reasons };
}

const canonical = (s: GraphSpec): string => JSON.stringify(s);
const sha = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

export function latestVersion(db: Db, graphId: number): { id: number; version: number; sha256: string } | undefined {
  return db.prepare("SELECT id, version, sha256 FROM lab_graph_version WHERE graph_id = ? ORDER BY version DESC LIMIT 1").get(graphId) as { id: number; version: number; sha256: string } | undefined;
}

/** Writes a new version when the graph differs from its latest one (an identical save changes nothing). A graph with no node has no version. Returns the version now current, or null. */
export function recordVersion(db: Db, projectId: number, graphId: number, by: string): { id: number; version: number; created: boolean } | null {
  const spec = currentSpec(db, graphId);
  if (spec.nodes.length === 0) return null;
  const text = canonical(spec), hash = sha(text), last = latestVersion(db, graphId);
  if (last && last.sha256 === hash) return { id: last.id, version: last.version, created: false };
  const version = (last?.version ?? 0) + 1;
  const id = Number(db.prepare("INSERT INTO lab_graph_version (project_id, graph_id, version, spec, sha256, created_by) VALUES (?, ?, ?, ?, ?, ?)").run(projectId, graphId, version, text, hash, by).lastInsertRowid);
  return { id, version, created: true };
}

/** For an Experiment graph saved before versions existed: its first version, made now from what it is. Does nothing for other graphs. */
export function ensureVersion(db: Db, projectId: number, graphId: number, by = "system"): { id: number; version: number } | null {
  if (!db.prepare("SELECT 1 FROM lab_graph WHERE graph_id = ? AND kind = 'experiment'").get(graphId)) return null;
  const r = latestVersion(db, graphId) ?? recordVersion(db, projectId, graphId, by);
  return r ? { id: r.id, version: r.version } : null;
}

export function listVersions(db: Db, graphId: number): VersionRow[] {
  return (db.prepare("SELECT id, version, sha256, created_by, created_at, spec FROM lab_graph_version WHERE graph_id = ? ORDER BY version DESC").all(graphId) as (Omit<VersionRow, "nodes" | "edges"> & { spec: string })[])
    .map(({ spec, ...v }) => { const s = JSON.parse(spec) as GraphSpec; return { ...v, nodes: s.nodes.length, edges: s.edges.length }; });
}

export function versionSpec(db: Db, graphId: number, versionId: number): { version: number; spec: GraphSpec } {
  const r = db.prepare("SELECT version, spec FROM lab_graph_version WHERE id = ? AND graph_id = ?").get(versionId, graphId) as { version: number; spec: string } | undefined;
  if (!r) throw new UserError(`version ${versionId} does not belong to this graph: fetch_graph_details lists its version ids`);
  return { version: r.version, spec: JSON.parse(r.spec) as GraphSpec };
}

/** What changed from `a` (older) to `b` (newer): nodes added, removed and changed field by field, edges added and removed, edge reasons changed. */
export function diffSpecs(a: GraphSpec, b: GraphSpec): SpecDiff {
  const am = new Map(a.nodes.map((n) => [n.key, n])), bm = new Map(b.nodes.map((n) => [n.key, n]));
  const nodes_added = b.nodes.filter((n) => !am.has(n.key)), nodes_removed = a.nodes.filter((n) => !bm.has(n.key));
  const nodes_changed: SpecDiff["nodes_changed"] = [];
  for (const n of b.nodes) {
    const o = am.get(n.key); if (!o) continue;
    const changes: Record<string, [unknown, unknown]> = {};
    for (const f of ["title", "kind", "loop", "description"] as const) if (o[f] !== n[f]) changes[f] = [o[f], n[f]];
    if (Object.keys(changes).length) nodes_changed.push({ key: n.key, changes });
  }
  const ae = new Set(a.edges.map((e) => e.join(">"))), be = new Set(b.edges.map((e) => e.join(">")));
  const edges_added = b.edges.filter((e) => !ae.has(e.join(">"))), edges_removed = a.edges.filter((e) => !be.has(e.join(">")));
  const reasons_changed: SpecDiff["reasons_changed"] = [];
  for (const k of new Set([...Object.keys(a.reasons), ...Object.keys(b.reasons)])) if ((a.reasons[k] ?? null) !== (b.reasons[k] ?? null)) reasons_changed.push({ edge: k, from: a.reasons[k] ?? null, to: b.reasons[k] ?? null });
  return { nodes_added, nodes_removed, nodes_changed, edges_added, edges_removed, reasons_changed, identical: !(nodes_added.length || nodes_removed.length || nodes_changed.length || edges_added.length || edges_removed.length || reasons_changed.length) };
}

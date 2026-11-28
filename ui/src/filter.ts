import { currentSheet } from "./store.js";
// What the left panel lists. The diagram on the right follows the same list.
import type { Decision, Graph, Overview, WorkNode } from "./store.js";

export type Order = "link" | "percent" | "recent";

/** What the diagram shows: recovery and build plan together, recovery with the build-plan nodes it points into, or the build plan alone. */
export type View = "both" | "targets" | "plan" | "original" | "research" | "experiment" | "links";
/** The three Laboratory view modes, each showing only one kind of graph in full. The other modes draw a Laboratory graph reduced to one box. */
export type LabKind = "original_idea" | "idea_implementation" | "experiment";
export const MODE_KIND: Partial<Record<View, LabKind>> = { original: "original_idea", research: "idea_implementation", experiment: "experiment" };
export const KIND_MODE: Record<LabKind, View> = { original_idea: "original", idea_implementation: "research", experiment: "experiment" };
export const KIND_LABEL: Record<LabKind, string> = { original_idea: "Original idea", idea_implementation: "Idea implementation", experiment: "Experiment" };
export const listFilter = { q: "", order: "link" as Order, limit: 0, plan: "", view: "both" as View, previousView: null as View | null };

/** Where the canvas Back button goes: the mode the person came from when a click switched modes, otherwise the current mode (with the graph selection cleared). */
export function backTarget(view: View, previous: View | null): View { return previous ?? view; }

/** Whether a node is drawn in the current view. */
export function labKindOf(d: Overview, graphKey: string): LabKind | null { return d.graphs.find((g) => g.key === graphKey)?.lab_kind ?? null; }

/** A Laboratory graph is drawn as one reduced box only in the Linked graphs mode. Elsewhere it appears only as a Graph-node card inside the graph that embeds it. */
export function reducedLab(d: Overview, graphKey: string): boolean {
  return labKindOf(d, graphKey) !== null && listFilter.view === "links" && hasLink(d, graphKey);
}

export const hasLink = (d: Overview, graphKey: string): boolean => d.graphLinks.some((l) => l.src === graphKey || l.dst === graphKey);

export function visibleNode(d: Overview, n: WorkNode): boolean {
  const kind = labKindOf(d, n.graph);
  const modeKind = MODE_KIND[listFilter.view];
  if (modeKind) return kind === modeKind;
  if (kind) return false;                       // a Laboratory graph in a non-Laboratory mode: only its reduced box is drawn
  if (listFilter.view === "links") return hasLink(d, n.graph);
  if (listFilter.view === "both") return true;
  if (listFilter.view === "plan") return !n.recovery;
  return Boolean(n.recovery) || d.targets.some((t) => t.dst === n.key);
}

function arrange<T>(items: T[], text: (x: T) => string, percent: (x: T) => number, at: (x: T) => string): { rows: T[]; total: number } {
  const q = listFilter.q.trim().toLowerCase();
  const rows = q ? items.filter((x) => text(x).toLowerCase().includes(q)) : items.slice();
  const total = rows.length;
  if (listFilter.order === "percent") rows.sort((a, b) => percent(b) - percent(a) || at(b).localeCompare(at(a)));
  if (listFilter.order === "recent") rows.sort((a, b) => at(b).localeCompare(at(a)) || percent(b) - percent(a));
  return { rows: listFilter.limit > 0 ? rows.slice(0, listFilter.limit) : rows, total };
}

export function latest(d: Overview, graphKey: string): string {
  return d.nodes.filter((n) => n.graph === graphKey).reduce((max, n) => (n.last_activity > max ? n.last_activity : max), "");
}

export function listGraphs(d: Overview): { rows: Graph[]; total: number } {
  const planGraphs = d.plan.find((p) => p.key === listFilter.plan)?.graphs;
  const sheet = currentSheet(d);
  const inSheet = sheet && sheet.graphs.length ? new Set(sheet.graphs) : null;
  const sheetPool = inSheet ? d.graphs.filter((g) => inSheet.has(g.key)) : d.graphs;
  const shownNodes = new Set(d.nodes.filter((n) => visibleNode(d, n)).map((n) => n.graph));
  const viewPool = sheetPool.filter((g) => shownNodes.has(g.key) || (reducedLab(d, g.key) && d.nodes.some((n) => n.graph === g.key)));
  const pool = planGraphs ? viewPool.filter((g) => planGraphs.includes(g.key)) : viewPool;
  const text = (g: Graph) => [g.title, g.description, ...d.nodes.filter((n) => n.graph === g.key).map((n) => n.title)].join(" ");
  return arrange(pool, text, (g) => g.percent, (g) => latest(d, g.key));
}

// Depth of each vertex in its chain: the longest path from a start. The pass limit stops a cycle from looping forever.
export function chainDepths(keys: string[], links: { src: string; dst: string }[]): Map<string, number> {
  const known = new Set(keys);
  const inner = links.filter((e) => known.has(e.src) && known.has(e.dst));
  const depth = new Map(keys.map((k) => [k, 0]));
  for (let pass = 0; pass < keys.length; pass++) {
    for (const e of inner) depth.set(e.dst, Math.max(depth.get(e.dst)!, Math.min(depth.get(e.src)! + 1, keys.length - 1)));
  }
  return depth;
}

export function listSteps(d: Overview, graphKey: string): { rows: WorkNode[]; total: number } {
  const members = d.nodes.filter((n) => n.graph === graphKey);
  const depth = chainDepths(members.map((n) => n.key), d.edges);
  members.sort((a, b) => depth.get(a.key)! - depth.get(b.key)! || a.id - b.id);
  return arrange(members, (n) => `${n.title} ${n.description}`, (n) => n.percent, (n) => n.last_activity);
}

const liveDecisions = (d: Overview): Decision[] => d.decisions.filter((x) => x.state !== "superseded");

// The decisions drawn inside one work graph: those affecting its steps, plus the decisions that imply them.
export function decisionsOfGraph(d: Overview, graphKey: string): Decision[] {
  const steps = new Set(d.nodes.filter((n) => n.graph === graphKey).map((n) => n.key));
  const live = liveDecisions(d);
  const chosen = new Set(live.filter((x) => x.scope.some((k) => steps.has(k))).map((x) => x.key));
  for (let grew = true; grew; ) {
    grew = false;
    for (const l of d.decisionLinks) {
      if (chosen.has(l.dst) && !chosen.has(l.src) && live.some((x) => x.key === l.src)) { chosen.add(l.src); grew = true; }
    }
  }
  return live.filter((x) => chosen.has(x.key));
}

export const MAX_CHAIN_VERTICES = 6;
const MAX_CHAINS = 400;

export interface Vertex {
  kind: "decision" | "node";
  id: number;
  key: string;
  title: string;
  state: string;
  percent: number;
  // How this vertex joins the one before it.
  link: "" | "implies" | "affects" | "then";
}
export interface Chain { id: string; vertices: Vertex[]; cut: boolean; rank: number; percent: number; at: string; graphs: string[] }

// Every straight chain from a decision nothing implies, through what it implies and affects, up to the vertex cap.
export function allChains(d: Overview): Chain[] {
  const live = liveDecisions(d);
  const decisionByKey = new Map(live.map((x) => [x.key, x]));
  const nodeByKey = new Map(d.nodes.map((n) => [n.key, n]));
  const rankOf = new Map(d.graphs.map((g) => [g.key, g.rank ?? 1e9]));
  const implied = new Set(d.decisionLinks.filter((l) => decisionByKey.has(l.src)).map((l) => l.dst));
  const asDecision = (x: Decision, link: Vertex["link"]): Vertex => ({ kind: "decision", id: x.id, key: x.key, title: x.text, state: x.state, percent: 0, link });
  const asNode = (n: WorkNode, link: Vertex["link"]): Vertex => ({ kind: "node", id: n.id, key: n.key, title: n.title, state: n.state, percent: n.percent, link });
  const out: Chain[] = [];
  const emit = (vertices: Vertex[], cut: boolean) => {
    if (out.length >= MAX_CHAINS) return;
    const nodes = vertices.filter((v) => v.kind === "node").map((v) => nodeByKey.get(v.key)!);
    out.push({
      id: vertices.map((v) => `${v.kind[0]}:${v.key}`).join(">"),
      vertices,
      cut,
      rank: Math.min(1e9, ...nodes.map((n) => rankOf.get(n.graph) ?? 1e9)),
      percent: nodes.length ? nodes.reduce((sum, n) => sum + n.percent, 0) / nodes.length : 0,
      at: nodes.reduce((max, n) => (n.last_activity > max ? n.last_activity : max), ""),
      graphs: [...new Set(nodes.map((n) => n.graph))],
    });
  };
  const nextOf = (v: Vertex): Vertex[] => {
    if (v.kind === "node") return d.edges.filter((e) => e.src === v.key).flatMap((e) => { const n = nodeByKey.get(e.dst); return n ? [asNode(n, "then")] : []; });
    const decision = decisionByKey.get(v.key)!;
    return [
      ...d.decisionLinks.filter((l) => l.src === v.key).flatMap((l) => { const x = decisionByKey.get(l.dst); return x ? [asDecision(x, "implies")] : []; }),
      ...decision.scope.flatMap((k) => { const n = nodeByKey.get(k); return n ? [asNode(n, "affects")] : []; }),
    ];
  };
  const walk = (path: Vertex[]) => {
    const next = nextOf(path[path.length - 1]!);
    if (next.length === 0) { emit(path, false); return; }
    if (path.length >= MAX_CHAIN_VERTICES) { emit(path, true); return; }
    for (const v of next) walk([...path, v]);
  };
  for (const x of live) if (!implied.has(x.key)) walk([asDecision(x, "")]);
  return out.sort((a, b) => a.rank - b.rank);
}

export function listChains(d: Overview): { rows: Chain[]; total: number } {
  const planGraphs = d.plan.find((p) => p.key === listFilter.plan)?.graphs;
  const pool = allChains(d).filter((c) => !planGraphs || c.graphs.some((g) => planGraphs.includes(g)));
  return arrange(pool, (c) => c.vertices.map((v) => v.title).join(" "), (c) => c.percent, (c) => c.at);
}

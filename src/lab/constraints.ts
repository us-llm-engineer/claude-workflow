// Laboratory Stack: the constraints an Experiment graph must keep (human interview 2026-11-15, rounds 2 and 3). Pure: no I/O, no clock.
// A change that breaks a rule is refused by the store, which calls checkGraph on the graph as it would be after the change. R1, R2 and the layer cap of R3 (4 per loop: a capacity of 4 x budget layers) are ALSO schema triggers
// (migration 075), so a write that goes around the store is refused too; the rest of R3, R4 and connectedness live here only.
//   R1 (one third, ; it was two thirds in windows of two layers): the layers are cut into windows of THREE layers counted from the starting node, and the window moves
//       three layers at a time: (0,1,2), (3,4,5)... In every window at least one third of the nodes are Experiment nodes. While a graph grows only CLOSED windows count.
//   R2 (four-node path): every directed path of four consecutive nodes holds an Experiment node, on every branch (decision chain-rule-branching).
//   R3 (loops): at most `budget` loops, created in order (loop k needs loop k-1), at most 4 layers per loop, an edge may leave a loop for the same
//       or a HIGHER loop only, every loop below the highest has edges into a higher loop ("connected loops mean the lower-level loop's
//       nodes must have edges to the higher-level loop's nodes"; the share is HALF of the loop's nodes since 2026-11-23, in EVERY graph, not only the Laboratory kinds), and the whole graph stays connected.
//       A node's loop is DERIVED from its layer in BALANCED bands (loopOfLayer): a graph D layers deep has ceil(D / 4) loops, cut as evenly as possible (D=5: 3+2, D=9: 3+3+3), so no loop is a one-node stub that the
//       50% rule and the 4-incoming limit could never satisfy. Nothing sets it by hand any more (set_loop and set_node_loop are gone).
//   R5 (branching, ): a node has at most 3 outgoing edges and at most 4 incoming edges, in EVERY graph. It can make the half-up wiring of R3 impossible, so resolve_loops takes `removed` edges to free room.
//   R0 (tree, ): every Laboratory graph is a directed tree: one starting node, every other node has exactly one parent. Depth is the
//       number of edges from the starting node, so a layer has one meaning. R1 to R3 are checked only on a tree.
// A layer is the depth of a node. Window layers with no node are skipped by the count itself.

export type LabKind = "experiment" | "other";
export interface LabNode { id: string; kind: LabKind; loop?: number }
export interface LabGraph { nodes: LabNode[]; edges: [string, string][]; loopBudget: number; /** "a>b" -> why that edge climbs to a higher loop; when absent R4 is not checked */ reasons?: Record<string, string> }
export interface CheckOptions { /** default true: R0 (a tree) is checked first; false for graphs that are built node by node */ tree?: boolean; /** true: only what must stop growth (closed windows, paths, loops) */ growth?: boolean; /** true: an ordinary graph: only the loop frame (budget, order, four layers per loop, half of each lower loop wired upward, no way back) and the reasons on climbing wires */ frame?: boolean }
export interface Violation { rule: "R0" | "R1" | "R2" | "R3" | "R4" | "R5"; message: string; nodes: string[] }

/** R5: a node branches to at most three nodes, and is pointed to by at most four. Every graph. */
export const MAX_BRANCHES = 3;
export const MAX_INCOMING = 4;
export const MAX_LAYERS_PER_LOOP = 4;   // a loop spans at most 4 layers (it was 5)
/** The loop a layer belongs to: layers 0-3 are loop 1, 4-7 loop 2, ... (derived, never set by hand). */
/** How many loops a graph D layers deep has: ceil(D / 4), at least 1. */
export const loopsFor = (depth: number, cap: number = MAX_LAYERS_PER_LOOP): number => Math.max(1, Math.ceil(depth / cap));
/** The loop of a layer in a graph `depth` layers deep (balanced bands: floor(layer x loops / depth) + 1). The same formula runs in SQL (migration 116 and deriveLoops). */
export const loopOfLayer = (layer: number, depth: number): number => (depth <= 0 ? 1 : Math.floor((layer * loopsFor(depth)) / depth) + 1);
/** How many layers a graph may have at a loop budget: 4 x budget. More than that is OVER BUDGET and is refused at once. */
export const layerCapacity = (budget: number, cap: number = MAX_LAYERS_PER_LOOP): number => cap * budget;   // cap: the project's loop_layer_cap (the plan)
/** A lower loop is connected upward when at least HALF of its nodes have an edge into a higher loop. */
export const upwardEnough = (up: number, members: number): boolean => up * 2 >= members;
export const WINDOW_LAYERS = 3;      // one third of the nodes in each three layers are Experiment (Graph-)nodes (was: two thirds in two)
export const MAX_REASON_WORDS = 5;    // the reason on an edge that climbs to a higher loop, under six words
export const LOOP_BUDGETS = [1, 2, 4] as const;

/** Layer of every node: the longest path from any starting node. Throws on a cycle (the graph layer refuses cycles earlier; this is a guard). */
export function layers(g: LabGraph): Map<string, number> {
  const out = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const n of g.nodes) { out.set(n.id, []); indeg.set(n.id, 0); }
  for (const [a, b] of g.edges) { out.get(a)?.push(b); indeg.set(b, (indeg.get(b) ?? 0) + 1); }
  const layer = new Map<string, number>();
  const queue = g.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  for (const id of queue) layer.set(id, 0);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift() as string;
    seen++;
    for (const next of out.get(id) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, (layer.get(id) ?? 0) + 1));
      indeg.set(next, (indeg.get(next) ?? 0) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  if (seen !== g.nodes.length) throw new Error("the graph has a cycle");
  return layer;
}

function ruleThirds(g: LabGraph, layer: Map<string, number>, growth: boolean): Violation[] {
  const byLayer = new Map<number, LabNode[]>();
  for (const n of g.nodes) byLayer.set(layer.get(n.id) as number, [...(byLayer.get(layer.get(n.id) as number) ?? []), n]);
  const depth = Math.max(-1, ...byLayer.keys());
  const bad: Violation[] = [];
  // Windows of three layers, moving three layers at a time from the starting node. A window with no node is skipped; while growing, only closed windows count.
  for (let start = 0; start <= depth; start += WINDOW_LAYERS) {
    if (growth && start + WINDOW_LAYERS - 1 >= depth) continue;
    const win = Array.from({ length: WINDOW_LAYERS }, (_, d) => byLayer.get(start + d) ?? []).flat();
    if (win.length === 0) continue;
    const exp = win.filter((n) => n.kind === "experiment").length;
    if (exp * 3 < win.length) {
      bad.push({ rule: "R1", message: `layers ${start}-${start + WINDOW_LAYERS - 1} have ${exp} Experiment of ${win.length} nodes; at least one third are required`, nodes: win.map((n) => n.id) });
    }
  }
  return bad;
}

function ruleFourNodePath(g: LabGraph): Violation[] {
  const out = new Map<string, string[]>();
  const kind = new Map(g.nodes.map((n) => [n.id, n.kind] as const));
  for (const n of g.nodes) out.set(n.id, []);
  for (const [a, b] of g.edges) out.get(a)?.push(b);
  const bad: Violation[] = [];
  const walk = (path: string[]): void => {
    if (path.length === 4) {
      if (!path.some((id) => kind.get(id) === "experiment")) bad.push({ rule: "R2", message: `the path ${path.join(" -> ")} has four nodes and no Experiment node`, nodes: [...path] });
      return;
    }
    for (const next of out.get(path[path.length - 1]) ?? []) walk([...path, next]);
  };
  for (const n of g.nodes) walk([n.id]);
  return bad;
}

function connected(ids: string[], edges: [string, string][]): boolean {
  if (ids.length <= 1) return true;
  const set = new Set(ids);
  const adj = new Map<string, string[]>(ids.map((i) => [i, []]));
  for (const [a, b] of edges) if (set.has(a) && set.has(b)) { adj.get(a)?.push(b); adj.get(b)?.push(a); }
  const seen = new Set<string>([ids[0]]);
  const stack = [ids[0]];
  while (stack.length) for (const n of adj.get(stack.pop() as string) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); }
  return seen.size === set.size;
}

function ruleLoops(g: LabGraph, layer: Map<string, number>, growth: boolean, frame: boolean): Violation[] {
  const bad: Violation[] = [];
  const loopOf = new Map(g.nodes.map((n) => [n.id, n.loop ?? 1] as const));
  const used = [...new Set(loopOf.values())].sort((a, b) => a - b);
  if (used.length > g.loopBudget) bad.push({ rule: "R3", message: `${used.length} loops are used and the loop budget allows ${g.loopBudget} (${layerCapacity(g.loopBudget)} layers: a loop holds at most ${MAX_LAYERS_PER_LOOP})`, nodes: [] });
  used.forEach((l, i) => { if (l !== i + 1) bad.push({ rule: "R3", message: `loop ${l} exists but loop ${i + 1} does not: loops are created in order`, nodes: [] }); });
  for (const l of used) {
    const members = g.nodes.filter((n) => loopOf.get(n.id) === l).map((n) => n.id);
    const ls = new Set(members.map((m) => layer.get(m) as number));
    if (ls.size > MAX_LAYERS_PER_LOOP) bad.push({ rule: "R3", message: `loop ${l} spans ${ls.size} layers; at most ${MAX_LAYERS_PER_LOOP}`, nodes: members });
    // Connected loops: a loop below the highest must have edges into the nodes of a higher loop.
    const top = used[used.length - 1]!;
    const up = members.filter((m) => g.edges.some(([a, b]) => a === m && (loopOf.get(b) as number) > l)).length;
    // HALF of a lower loop connects into a higher one. While growing it is demanded before the loop after the next may start: no more growth until it holds.
    if (l < top && (!growth || top >= l + 2) && !upwardEnough(up, members.length)) bad.push({ rule: "R3", message: `loop ${l}: ${up} of ${members.length} nodes have an edge into a higher loop; at least half are required${growth ? ` before loop ${l + 2} may start` : ""}`, nodes: members });
  }
  for (const [a, b] of g.edges) if ((loopOf.get(a) as number) > (loopOf.get(b) as number)) bad.push({ rule: "R3", message: `an edge goes from loop ${loopOf.get(a)} back to loop ${loopOf.get(b)}; a loop may point only to the same or a higher loop`, nodes: [a, b] });
  if (!growth && !frame && !connected(g.nodes.map((n) => n.id), g.edges)) bad.push({ rule: "R3", message: "the graph is not connected", nodes: [] });
  return bad;
}

/** R5: out-degree at most MAX_BRANCHES and in-degree at most MAX_INCOMING, for every node of every graph. */
export function degreeViolations(g: LabGraph): Violation[] {
  const out = new Map<string, number>(), inn = new Map<string, number>();
  for (const [a, b] of g.edges) { out.set(a, (out.get(a) ?? 0) + 1); inn.set(b, (inn.get(b) ?? 0) + 1); }
  const bad: Violation[] = [];
  for (const n of g.nodes) {
    if ((out.get(n.id) ?? 0) > MAX_BRANCHES) bad.push({ rule: "R5", message: `node ${n.id} branches to ${out.get(n.id)} nodes; at most ${MAX_BRANCHES}`, nodes: [n.id] });
    if ((inn.get(n.id) ?? 0) > MAX_INCOMING) bad.push({ rule: "R5", message: `node ${n.id} is pointed to by ${inn.get(n.id)} nodes; at most ${MAX_INCOMING}`, nodes: [n.id] });
  }
  return bad;
}

function ruleTree(g: LabGraph): Violation[] {
  const parents = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  for (const [a, b] of g.edges) parents.get(b)?.push(a);
  const bad: Violation[] = [];
  const roots = g.nodes.filter((n) => (parents.get(n.id) ?? []).length === 0).map((n) => n.id);
  if (roots.length === 0) bad.push({ rule: "R0", message: "the graph has no starting node (it has a cycle)", nodes: [] });
  if (roots.length > 1) bad.push({ rule: "R0", message: `the graph has ${roots.length} starting nodes (${roots.join(", ")}); a tree has exactly one`, nodes: roots });
  for (const n of g.nodes) {
    const p = parents.get(n.id) ?? [];
    if (p.length > 1) bad.push({ rule: "R0", message: `node ${n.id} has ${p.length} parents (${p.join(", ")}); in a tree every node has one`, nodes: [n.id, ...p] });
  }
  return bad;
}

function ruleReasons(g: LabGraph): Violation[] {
  if (!g.reasons) return [];
  const loopOf = new Map(g.nodes.map((n) => [n.id, n.loop ?? 1] as const));
  const bad: Violation[] = [];
  for (const [a, b] of g.edges) {
    if ((loopOf.get(a) as number) >= (loopOf.get(b) as number)) continue;
    const why = (g.reasons[`${a}>${b}`] ?? "").trim();
    if (!why) bad.push({ rule: "R4", message: `the wire ${a} -> ${b} climbs from loop ${loopOf.get(a)} to loop ${loopOf.get(b)} and needs a reason of ${MAX_REASON_WORDS} words or fewer`, nodes: [a, b] });
    else if (why.split(/\s+/).length > MAX_REASON_WORDS) bad.push({ rule: "R4", message: `the reason on ${a} -> ${b} has more than ${MAX_REASON_WORDS} words`, nodes: [a, b] });
  }
  return bad;
}

/** Every violation of R0 to R4; an empty list means the graph may be saved. With tree (default) a graph that is not a tree reports only R0. */
export function checkGraph(g: LabGraph, opts: CheckOptions = {}): Violation[] {
  if (g.nodes.length === 0) return [];
  if (opts.tree !== false) { const tree = ruleTree(g); if (tree.length) return tree; }
  const growth = opts.growth === true;
  const layer = layers(g);
  const frame = opts.frame === true;
  return [...(frame ? [] : ruleThirds(g, layer, growth)), ...(frame ? [] : ruleFourNodePath(g)), ...ruleLoops(g, layer, growth, frame), ...ruleReasons(g), ...degreeViolations(g)];
}

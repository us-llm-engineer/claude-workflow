// Layered graphs: a graph made by upsert_graph is connected and at least three levels deep, and the DATABASE refuses anything else (migration 102). Pure rules first, then the schema attacked with raw SQL, then the store paths.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { defineGraph, shapeProblems, withLayeredProof } from "./graph-shape.js";

const N = (...n: string[]) => n;
const E = (...e: [string, string][]) => e;
describe("shapeProblems", () => {
  it("accepts a chain of three, a longer chain, a diamond and a tree with a deep branch", () => {
    expect(shapeProblems(N("a", "b", "c"), E(["a", "b"], ["b", "c"]))).toEqual([]);
    expect(shapeProblems(N("a", "b", "c", "d", "e"), E(["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"]))).toEqual([]);
    expect(shapeProblems(N("a", "b", "c", "d"), E(["a", "b"], ["a", "c"], ["b", "d"], ["c", "d"]))).toEqual([]);
    expect(shapeProblems(N("a", "b", "c", "d"), E(["a", "b"], ["a", "c"], ["c", "d"]))).toEqual([]);
  });
  it("boundary: two levels is refused, three is accepted (the depth is the LONGEST chain, not the shortest)", () => {
    expect(shapeProblems(N("a", "b", "c"), E(["a", "b"], ["a", "c"]))[0]).toMatch(/only 2 levels deep/);   // a star
    expect(shapeProblems(N("a", "b", "c", "d"), E(["a", "b"], ["a", "c"], ["a", "d"]))[0]).toMatch(/only 2 levels deep/);
    expect(shapeProblems(N("a", "b", "c", "d"), E(["a", "b"], ["b", "c"], ["a", "d"]))).toEqual([]);   // a shallow branch next to a deep one is fine
  });
  it("refuses fewer than three nodes, an unconnected graph (and names the stragglers), a cycle, a self-edge, an unknown node and duplicate names", () => {
    expect(shapeProblems(N("a", "b"), E(["a", "b"]))[0]).toMatch(/at least 3 nodes/);
    expect(shapeProblems(N("a", "b", "c", "d", "e"), E(["a", "b"], ["b", "c"]))[0]).toMatch(/not connected: 2 node\(s\).*d, e/);
    expect(shapeProblems(N("a", "b", "c"), E(["a", "b"], ["b", "c"], ["c", "a"]))[0]).toMatch(/cycle/);
    expect(shapeProblems(N("a", "b", "c"), E(["a", "a"], ["a", "b"], ["b", "c"]))[0]).toMatch(/itself/);
    expect(shapeProblems(N("a", "b", "c"), E(["a", "b"], ["b", "x"]))[0]).toMatch(/not in the graph/);
    expect(shapeProblems(N("a", "a", "b", "c"), E(["a", "b"], ["b", "c"]))).toContain("node names must be unique");
  });
  it("two components that are each deep are still refused: connected means ONE component", () => {
    expect(shapeProblems(N("a", "b", "c", "d", "e", "f"), E(["a", "b"], ["b", "c"], ["d", "e"], ["e", "f"]))[0]).toMatch(/not connected/);
  });
});

let fx: Fixture, gid: (k: string) => number;
const spec = (name = "g") => ({ name, title: name, nodes: [{ name: `${name}-a`, title: "A" }, { name: `${name}-b`, title: "B" }, { name: `${name}-c`, title: "C" }], edges: [{ from: `${name}-a`, to: `${name}-b` }, { from: `${name}-b`, to: `${name}-c` }] });
const layered = (k: string) => (fx.db.prepare("SELECT layered FROM work_graph WHERE key = ?").get(k) as { layered: number } | undefined)?.layered;
const sql = (q: string, ...p: unknown[]): string | null => { try { fx.db.prepare(q).run(...p); return null; } catch (e) { return (e as Error).message; } };
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
beforeEach(() => { fx = freshProject("layered"); gid = (k) => (fx.db.prepare("SELECT id FROM work_graph WHERE key = ?").get(k) as { id: number }).id; });
afterEach(() => fx.cleanup());

describe("defineGraph", () => {
  it("writes the graph, its nodes and edges in one go and the database marks it layered", () => {
    const r = defineGraph(fx.store, spec()); expect(r).toMatchObject({ created: true, layered: true, nodes: 3, edges: 2 }); expect(layered("g")).toBe(1);
  });
  it("a spec that breaks the rule is refused with the reason and NOTHING is written (not even the graph row)", () => {
    const m = attempt(() => defineGraph(fx.store, { name: "flat", title: "flat", nodes: [{ name: "a", title: "A" }, { name: "b", title: "B" }, { name: "c", title: "C" }], edges: [{ from: "a", to: "b" }, { from: "a", to: "c" }] }))!;
    expect(m).toMatch(/only 2 levels deep/); expect(layered("flat")).toBeUndefined(); expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_node").get() as { n: number }).n).toBe(0);
  });
  it("calling it again with the same spec changes nothing; a new node needs its edge; a node with an edge extends the graph", () => {
    defineGraph(fx.store, spec()); defineGraph(fx.store, spec()); expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_node").get() as { n: number }).n).toBe(3);
    const s = spec(); const bad = attempt(() => defineGraph(fx.store, { ...s, nodes: [...s.nodes, { name: "g-lone", title: "lone" }] }))!; expect(bad).toMatch(/disconnected/); expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_node").get() as { n: number }).n).toBe(3);
    defineGraph(fx.store, { ...s, nodes: [...s.nodes, { name: "g-d", title: "D" }], edges: [...s.edges, { from: "g-c", to: "g-d" }] }); expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_node").get() as { n: number }).n).toBe(4);
  });
  it("a graph from before the rule (made with the store's own upsertGraph) stays as it is and can be brought under the rule", () => {
    fx.store.upsertGraph("old", "old"); fx.store.upsertNode({ graphKey: "old", key: "o1", title: "o1", state: "pending", tags: [] }); expect(layered("old")).toBe(0);
    expect(attempt(() => fx.store.upsertNode({ graphKey: "old", key: "o2", title: "o2", state: "pending", tags: [] }))).toBeNull();   // free to grow, as before
    defineGraph(fx.store, { name: "old", title: "old", nodes: [{ name: "o1", title: "o1" }, { name: "o2", title: "o2" }, { name: "o3", title: "o3" }], edges: [{ from: "o1", to: "o2" }, { from: "o2", to: "o3" }] }); expect(layered("old")).toBe(1);
  });
});

describe("the schema (migration 102) attacked with raw SQL", () => {
  beforeEach(() => { defineGraph(fx.store, spec()); });
  it("a graph cannot be born layered, cannot become layered unproven, and cannot stop being layered", () => {
    const pid = (fx.db.prepare("SELECT id FROM project LIMIT 1").get() as { id: number }).id;
    expect(sql("INSERT INTO work_graph (project_id, key, title, layered) VALUES (?, 'born', 'born', 1)", pid)).toMatch(/born unlayered/);
    fx.store.upsertGraph("thin", "thin"); expect(sql("UPDATE work_graph SET layered = 1 WHERE key = 'thin'")).toMatch(/at least 3 nodes/);
    expect(sql("UPDATE work_graph SET layered = 0 WHERE key = 'g'")).toMatch(/stays layered/);
  });
  it("an isolated node cannot be inserted into a layered graph; with the extend flag it can (the store's own path)", () => {
    const g = gid("g"), pid = (fx.db.prepare("SELECT id FROM project LIMIT 1").get() as { id: number }).id;
    expect(sql("INSERT INTO work_node (project_id, graph_id, key, title) VALUES (?, ?, 'x', 'x')", pid, g)).toMatch(/only together with its edges/);
    fx.db.prepare("INSERT INTO graph_extend (graph_id) VALUES (?)").run(g); expect(sql("INSERT INTO work_node (project_id, graph_id, key, title) VALUES (?, ?, 'x', 'x')", pid, g)).toBeNull();
  });
  it("deleting an edge or a node that would disconnect it or make it too shallow is refused, and the rows stay", () => {
    const g = gid("g"), id = (k: string) => (fx.db.prepare("SELECT id FROM work_node WHERE key = ?").get(k) as { id: number }).id;
    expect(sql("DELETE FROM work_edge WHERE graph_id = ? AND from_node_id = ? AND to_node_id = ?", g, id("g-b"), id("g-c"))).toMatch(/disconnected or less than three levels/);
    expect(sql("DELETE FROM work_edge WHERE graph_id = ? AND from_node_id = ?", g, id("g-a"))).toMatch(/disconnected or less than three levels/);
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_edge WHERE graph_id = ?").get(g) as { n: number }).n).toBe(2);
    fx.db.prepare("PRAGMA foreign_keys = OFF").run(); expect(sql("DELETE FROM work_node WHERE key = 'g-c'")).toMatch(/removing this node/); fx.db.prepare("PRAGMA foreign_keys = ON").run();
  });
  it("deleting the WHOLE graph still works (the guards look at graphs that exist)", () => { expect(attempt(() => fx.store.removeGraph("g"))).toBeNull(); expect(layered("g")).toBeUndefined(); });
});

describe("the store paths on a layered graph", () => {
  beforeEach(() => { defineGraph(fx.store, spec()); });
  const nodes = () => (fx.db.prepare("SELECT COUNT(*) AS n FROM work_node").get() as { n: number }).n;
  it("an existing node can be edited without edges", () => { expect(attempt(() => fx.store.upsertNodeWithEdges({ graphKey: "g", key: "g-a", title: "A renamed", state: "pending", tags: [] }))).toBeNull(); });
  it("removing a node or an edge that keeps the graph connected and three levels deep works; one that does not is refused with the reason and changes nothing", () => {
    fx.store.upsertNodeWithEdges({ graphKey: "g", key: "g-d", title: "d", state: "pending", tags: [] }, ["g-a"]);   // a leaf next to the chain
    expect(attempt(() => fx.store.removeNode("g-d"))).toBeNull(); expect(nodes()).toBe(3);
    const m = attempt(() => fx.store.removeNode("g-c"))!; expect(m).toMatch(/removing node "g-c" refused: the graph must stay connected and at least 3 levels deep/); expect(nodes()).toBe(3);
    expect(attempt(() => fx.store.removeEdge("g", "g-b", "g-c"))).toMatch(/refused/); expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_edge").get() as { n: number }).n).toBe(2);
  });
  it("withLayeredProof leaves a graph that is not layered alone", () => { fx.store.upsertGraph("old", "old"); const g = gid("old"); expect(withLayeredProof(fx.store, g, "x", () => 7)).toBe(7); });
});

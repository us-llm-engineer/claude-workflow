// filter_nodes: the nodes to tackle next, filtered by label, ordered active first, then pending (then blocked, paused, done); ready before waiting, queued Optional last.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, withReading, withTask, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("filter-nodes"); });
afterEach(() => fx.cleanup());
const s = () => fx.store;
type NodeState = "pending" | "active" | "blocked" | "paused" | "done";
const node = (graph: string, key: string, state: NodeState = "pending", tags: string[] = []) => {
  const put = (st: NodeState) => s().upsertNode({ graphKey: graph, key, title: `Do ${key}`, description: "", state: st, tags });
  if (state === "done") { put("pending"); s().upsertChecklistItem(key, "t", "the task"); withReading(fx.db, key, "t"); s().setItemDone(key, "t", true); s().addEvidence({ nodeKey: key, itemKey: "t", kind: "ci_job", pointer: "job-1", result: "pass", note: "green" }); put("done"); } else { put("pending"); withTask(s(), key); put(state); }   // done needs a finished, evidenced task
};
const names = (r: any) => r.results.map((x: any) => x.name);
const setup = () => {
  s().upsertGraph("g-late", "Late graph"); s().upsertGraph("g-first", "First graph");
};

describe("filter_nodes", () => {
  it("default: active first, then pending; blocked, paused and done are left out", () => {
    setup(); node("g-first", "p1"); node("g-first", "a1", "active"); node("g-first", "b1", "blocked"); node("g-first", "pa1", "paused"); node("g-first", "d1", "done");
    expect(names(s().filterNodes({}))).toEqual(["a1", "p1"]);
  });
  it("states widens the set; the order stays active, pending, blocked, paused, done", () => {
    setup(); for (const [k, st] of [["d", "done"], ["pa", "paused"], ["b", "blocked"], ["p", "pending"], ["a", "active"]] as const) node("g-first", k, st);
    expect(names(s().filterNodes({ states: ["done", "paused", "blocked", "pending", "active"] }))).toEqual(["a", "p", "b", "pa", "d"]);
  });
  it("inside a state the node whose upstream work is finished (ready) comes before one still waiting, then creation order (the graph a node sits in does not matter)", () => {
    setup();
    node("g-late", "late1"); node("g-first", "first-waiting"); node("g-first", "first-ready"); node("g-first", "first-gate");
    s().addEdge("g-first", "first-gate", "first-waiting");   // first-waiting waits for first-gate (pending)
    expect(names(s().filterNodes({}))).toEqual(["late1", "first-ready", "first-gate", "first-waiting"]);
    const r: any = s().filterNodes({}); expect(r.results.find((x: any) => x.name === "first-waiting").ready).toBe(false); expect(r.results.find((x: any) => x.name === "first-gate").ready).toBe(true);
  });
  it("the graph a node sits in does not change its place: creation order decides, and no row carries a graph priority", () => {
    setup(); s().upsertGraph("g-none", "No links"); node("g-none", "n1"); node("g-late", "l1"); node("g-first", "f1");
    const r: any = s().filterNodes({}); expect(names(r)).toEqual(["n1", "l1", "f1"]); expect(r.results[0]).not.toHaveProperty("graph_priority");
  });
  it("tag filters by label; an unknown tag gives an empty list, not an error", () => {
    setup(); s().upsertTag("api", "subsystem"); s().upsertTag("ui", "subsystem"); node("g-first", "x", "pending", ["api"]); node("g-first", "y", "pending", ["ui"]); node("g-first", "z");
    expect(names(s().filterNodes({ tag: "api" }))).toEqual(["x"]); expect(names(s().filterNodes({ tag: "nope" }))).toEqual([]);
  });
  it("graph filters to one graph (by id); every row carries its graph", () => {
    setup(); node("g-first", "f1"); node("g-late", "l1");
    const r: any = s().filterNodes({ graph: s().uuidOf("graph", "g-late") }); expect(names(r)).toEqual(["l1"]); expect(r.results[0].graph).toBe(s().uuidOf("graph", "g-late")); expect(r.results[0].graph_name).toBe("g-late");
  });
  it("blocker_kind keeps nodes with an open blocker of that kind; a closed blocker no longer counts", () => {
    setup(); node("g-first", "bh", "blocked"); node("g-first", "bc", "blocked"); node("g-first", "free");
    s().openBlocker({ nodeKey: "bh", kind: "human", reason: "waiting for a decision" }); s().openBlocker({ nodeKey: "bc", kind: "ci", reason: "waiting for a build" });
    expect(names(s().filterNodes({ states: ["blocked"], blocker_kind: "human" }))).toEqual(["bh"]); expect(names(s().filterNodes({ states: ["blocked"], blocker_kind: "ci" }))).toEqual(["bc"]);
    expect((s().filterNodes({ states: ["blocked"] }) as any).results.map((x: any) => x.blocker).sort()).toEqual(["ci", "human"]);
    s().closeBlocker(s().openBlocker({ nodeKey: "free", kind: "external", reason: "waiting for a vendor" }));
    expect(names(s().filterNodes({ blocker_kind: "external" }))).toEqual([]);   // closed: no longer a label of the node
  });
  it("Optional-queued nodes come last inside their state, and optional=false hides them, optional=true shows only them", () => {
    setup(); node("g-first", "core"); node("g-first", "extra"); s().setOptional("extra", true, "ship the core first");
    expect(names(s().filterNodes({}))).toEqual(["core", "extra"]); expect(names(s().filterNodes({ optional: false }))).toEqual(["core"]); expect(names(s().filterNodes({ optional: true }))).toEqual(["extra"]);
    s().setOptional("extra", false, "needed now"); expect(names(s().filterNodes({ optional: true }))).toEqual([]);
  });
  it("each row carries the open task count and the tags", () => {
    setup(); s().upsertTag("api", "subsystem"); node("g-first", "w", "active", ["api"]); s().upsertChecklistItem("w", "t2", "two");   // "w" already holds "t" from node(): two open tasks
    const r: any = s().filterNodes({}); expect(r.results[0]).toMatchObject({ name: "w", state: "active", open_tasks: 2, tags: ["api"] });
  });
  it("paging: 20 per page, has_more tells when there is another page, and the order holds across pages", () => {
    setup(); for (let i = 0; i < 23; i++) node("g-first", `n${String(i).padStart(2, "0")}`);
    const p1: any = s().filterNodes({}); const p2: any = s().filterNodes({ page: 2 });
    expect(p1.results).toHaveLength(20); expect(p1.has_more).toBe(true); expect(p2.results).toHaveLength(3); expect(p2.has_more).toBe(false); expect(names(p2)[0]).toBe("n20");
  });
  it("active_total counts every active node of the project (not only this page) and a note warns when more than three are active: marking active shapes the order", () => {
    setup(); for (const k of ["a1", "a2", "a3"]) node("g-first", k, "active");
    expect((s().filterNodes({}) as any).note).toBeUndefined(); expect((s().filterNodes({}) as any).active_total).toBe(3);
    node("g-first", "a4", "active"); expect((s().filterNodes({}) as any).note).toMatch(/4 nodes are active/); node("g-late", "a5", "active");
    const r: any = s().filterNodes({ states: ["pending"] }); expect(r.active_total).toBe(5); expect(r.note).toMatch(/5 nodes are active/);
  });
  it("nothing changes: the call reads only", () => {
    setup(); node("g-first", "x", "active"); const before = JSON.stringify(fx.db.prepare("SELECT id, state FROM work_node").all()); s().filterNodes({ states: ["active", "pending", "done"] });
    expect(JSON.stringify(fx.db.prepare("SELECT id, state FROM work_node").all())).toBe(before);
  });
});

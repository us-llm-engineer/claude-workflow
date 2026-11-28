// Drives the three MCP servers in process through the SDK's in-memory transport, the same path an agent uses.
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, withReading, type Fixture, DEEP } from "../test-helpers.js";
import { registerTools, type Group } from "./tools.js";
const REF = [{ address: "url:https://example.org/ref", title: "the passage" }];   // a new atomic task is created with a non-empty `references`

const UUIDRE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALIAS = "test-project-00000000";
let fx: Fixture;
const closers: (() => Promise<void>)[] = [];

async function connect(group: Group) {
  const server = new McpServer({ name: group, version: "0" });
  registerTools(server, fx.hub, "test-agent", group);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  closers.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { project: ALIAS, ...args } });
    const text = (res.content as { text: string }[])[0]!.text;
    return { isError: Boolean(res.isError), text, json: res.isError ? null : JSON.parse(text) };
  };
  return { client, call };
}
const setup = () => { fx = freshProject("mcp"); fx.db.prepare("UPDATE project SET strict_edges = 0").run(); };   // these tests are about the graph tools, as in demo-platform; the strict rule has its own tests (src/mcp/edge-gates.test.ts)
// Migration 101: a task is ticked only with a read Reading reference on it. Creates the task, gives it one (already read), then ticks it through the tool.
type Call = (tool: string, args: object) => Promise<{ json: any; text: string; isError: boolean }>;
const tick = async (call: Call, node: string, nodeName: string, name: string, title: string) => { await call("upsert_checklist_item", { node, name, title, references: REF }); void nodeName; fx.db.prepare("UPDATE lab_reading SET read_at = '2026-11-18T00:00:00Z', read_by = 'test' WHERE read_at IS NULL").run(); return call("upsert_checklist_item", { node, name, title, done: true, references: REF }); };
afterEach(async () => { for (const c of closers.splice(0)) await c(); fx?.cleanup(); });

describe("filter_nodes over the MCP path", () => {
  it("returns the nodes active first, then pending, with their ids, and refuses a malformed graph id", async () => {
    setup();
    const { call } = await connect("graph");
    const g = (await call("upsert_graph", { name: "g1", title: "Graph one", ...DEEP("g1") })).json.id;
    await call("upsert_node", { graph: g, name: "waiting", title: "Pending node" , after: ["g1-3"] });
    const a = (await call("upsert_node", { graph: g, name: "working", title: "Active node", state: "active" , after: ["g1-3"] })).json.id;
    const r = await call("filter_nodes");
    const own = (res: any[]) => res.map((x: any) => x.name).filter((n: string) => !/^g1-\d$/.test(n));   // the layered-graph scaffold g1-1..3 is not under test
    expect(own(r.json.results)).toEqual(["working", "waiting"]); expect(r.json.results[0].id).toBe(a); expect(r.json.active_total).toBe(1);
    expect(own((await call("filter_nodes", { states: ["pending"] })).json.results)).toEqual(["waiting"]);
    expect((await call("filter_nodes", { graph: "not-a-uuid" })).isError).toBe(true);
  });
});

describe("the split: each server offers only its own tools", () => {
  it("lists exactly the agreed tools, and none of the pruned ones", async () => {
    setup();
    const names = async (g: Group) => (await (await connect(g)).client.listTools()).tools.map((t) => t.name).sort();
    expect(await names("workflow")).toEqual(["add_system_of_refs", "allow_worker", "answer_agent_question", "create_project", "delegate_work", "delete_project", "get_agent_open_questions", "get_human_decisions", "get_human_reference", "get_mode", "get_my_work", "get_peer_searches", "link_decisions", "list_human_references", "next_work", "reassign_work", "record_decision", "release_work", "remove_system_of_refs", "search_decisions", "switch_mode", "upsert_sheet"]);
    expect(await names("graph")).toEqual(["add_comment", "add_edge", "add_target", "attach_web_img_reference", "close_blocker", "fetch_graph_details", "fetch_node_details", "filter_nodes", "get_action_traces", "log_attempt", "open_blocker", "remove", "report_action_trace", "search_graph", "set_loop_budget", "set_optional", "split_sheet_plan", "upsert_checklist_item", "upsert_graph", "upsert_node", "upsert_prompt", "upsert_tag"]);
  });
});


describe("graph tools recall by id", () => {
  it("upsert_graph needs nodes and edges that make a connected graph at least three levels deep; nothing is stored for a refused one", async () => {
    setup(); const { call } = await connect("graph"), graphs = () => (fx.db.prepare("SELECT COUNT(*) AS n FROM work_graph").get() as { n: number }).n, before = graphs();
    const bare = await call("upsert_graph", { name: "bare", title: "Bare" }); expect(bare.isError).toBe(true); expect(bare.text).toMatch(/needs its nodes and edges together/);
    const flat = await call("upsert_graph", { name: "flat", title: "Flat", nodes: [{ name: "f1", title: "1" }, { name: "f2", title: "2" }, { name: "f3", title: "3" }], edges: [{ from: "f1", to: "f2" }, { from: "f1", to: "f3" }] });
    expect(flat.isError).toBe(true); expect(flat.text).toMatch(/only 2 levels deep/);
    const split = await call("upsert_graph", { name: "split", title: "Split", nodes: [1, 2, 3, 4].map((i) => ({ name: `s${i}`, title: `${i}` })), edges: [{ from: "s1", to: "s2" }, { from: "s3", to: "s4" }] });
    expect(split.isError).toBe(true); expect(split.text).toMatch(/not connected/); expect(graphs()).toBe(before);
    const ok = await call("upsert_graph", { name: "deep", title: "Deep", ...DEEP("deep") }); expect(ok.isError).toBe(false); expect(ok.json).toMatchObject({ layered: true, nodes: 3, edges: 2, created: true });
  });
  it("upsert_node on a layered graph: a new node needs after or before; an existing one does not; a graph from before the rule may be retitled with no nodes", async () => {
    setup(); const { call } = await connect("graph"); const g = (await call("upsert_graph", { name: "deep", title: "Deep", ...DEEP("deep") })).json.id as string;
    const lone = await call("upsert_node", { graph: g, name: "lone", title: "Lone" }); expect(lone.isError).toBe(true); expect(lone.text).toMatch(/stand alone/);
    expect((await call("upsert_node", { graph: g, name: "tail", title: "Tail", after: ["deep-3"] })).isError).toBe(false);
    expect((await call("upsert_node", { graph: g, name: "deep-1", title: "renamed" })).isError).toBe(false);
    fx.store.upsertGraph("legacy", "Legacy"); const re = await call("upsert_graph", { name: "legacy", title: "Legacy renamed" }); expect(re.isError).toBe(false); expect(re.json).toMatchObject({ layered: false });
  });
  it("creates by name, returns UUIDs, and a node is done only when its items are done", async () => {
    setup();
    const { call } = await connect("graph");
    const g = (await call("upsert_graph", { name: "dispatch", title: "Dispatch", ...DEEP("dispatch") })).json.id as string;
    expect(g).toMatch(UUIDRE);
    expect((await call("upsert_graph", { name: "dispatch", title: "Dispatch v2", ...DEEP("dispatch") })).json.id, "same name, same id").toBe(g);
    const n = (await call("upsert_node", { graph: g, name: "assign", title: "Assign courier", state: "active", after: ["dispatch-3"] })).json.id as string;
    const dup = await call("upsert_checklist_item", { node: n, name: "dup", title: "Twice", references: [...REF, ...REF] });
    expect(dup.isError).toBe(true); expect((fx.db.prepare("SELECT COUNT(*) AS c FROM checklist_item WHERE key = 'dup'").get() as { c: number }).c).toBe(0);
    const item = (await call("upsert_checklist_item", { node: n, name: "tests", title: "Tests pass", references: REF })).json.id as string;
    expect(item).toMatch(UUIDRE);
    for (const [name, references] of [["bare", undefined], ["bare2", []]] as const) {   // a task MAY be created with no Reading reference (an extraction needs an owner task first) ...
      const made = await call("upsert_checklist_item", { node: n, name, title: "No references", ...(references ? { references } : {}) });
      expect(made.isError, String(made.text)).toBe(false);
      // ... but it is never accepted as done, in any graph, and the Creator's takeover cannot overrule that
      const tick = await call("upsert_checklist_item", { node: n, name, title: "No references", done: true });
      expect(tick.isError).toBe(true); expect(String(tick.text)).toMatch(/has no Reading reference of its own/);
      const rm = await call("upsert_checklist_item", { node: n, name, title: "No references", remove: true }); expect(rm.isError, String(rm.text)).toBe(false);
    }
    const early = await call("upsert_node", { graph: g, name: "assign", title: "Assign courier", state: "done" });
    expect(early.isError, "done before the item is done").toBe(true);
    expect((await tick(call, n, "assign", "tests", "Tests pass")).json.done).toBe(true);
    expect((await call("upsert_node", { graph: g, name: "assign", title: "Assign courier", state: "done" })).isError).toBe(false);
    const pct = fx.db.prepare("SELECT percent FROM v_node_percent WHERE key = 'assign'").get() as { percent: number };
    expect(pct.percent).toBe(100);
  });

  it("refuses a name or an unknown id where an id is needed, readably", async () => {
    setup();
    const { call } = await connect("graph");
    expect((await call("upsert_node", { graph: "dispatch", name: "x", title: "X" })).isError).toBe(true);
    const unknown = await call("upsert_node", { graph: "11111111-1111-4111-8111-111111111111", name: "x", title: "X" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/no graph with id .* search_graph/);
  });

  it("search_graph filters tasks and nodes by status and kind", async () => {
    setup();
    const { call } = await connect("graph");
    const g = (await call("upsert_graph", { name: "g1", title: "G1", ...DEEP("g1") })).json.id as string;
    const n = (await call("upsert_node", { graph: g, name: "n1", title: "N1" , after: ["g1-3"] })).json.id as string;
    await call("upsert_checklist_item", { node: n, name: "a", title: "A", references: REF });
    await tick(call, n, "n1", "b", "B");
    const names = async (a: object) => (await call("search_graph", a)).json.results.map((r: { name: string }) => r.name).filter((n: string) => !/^g1-\d$/.test(n));   // not the layered-graph scaffold
    expect(await names({ status: "open", kind: "item" })).toEqual(["a"]);
    expect(await names({ status: "done", kind: "item" })).toEqual(["b"]);
    expect(await names({ status: "open" })).toEqual(["n1", "a"]);
    expect(await names({ kind: "graph" })).toEqual(["g1"]);
  });

  it("refuses, readably and before writing, what the database would only refuse or silently drop", async () => {
    setup();
    const g = await connect("graph"), w = await connect("workflow");
    const gid = (await g.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id as string;
    const n1 = (await g.call("upsert_node", { graph: gid, name: "n1", title: "N1" , after: ["g-2"] })).json.id as string;
    const n2 = (await g.call("upsert_node", { graph: gid, name: "n2", title: "N2" , after: ["g-3"] })).json.id as string;
    // dependencies: a self-loop is refused, a repeat is a no-op, not an error
    expect((await g.call("add_edge", { graph: gid, from: n1, to: n1 })).text).toMatch(/cannot depend on itself/);
    expect((await g.call("add_edge", { graph: gid, from: n1, to: n2 })).isError).toBe(false);
    expect((await g.call("add_edge", { graph: gid, from: n1, to: n2 })).isError).toBe(false);
    expect((fx.db.prepare("SELECT COUNT(*) n FROM work_edge").get() as { n: number }).n, "2 scaffold edges + 2 after-edges + the one n1>n2, the repeat added nothing").toBe(5);
    // blockers: kind and blocking node must agree
    expect((await g.call("open_blocker", { node: n1, kind: "node", reason: "r" })).text).toMatch(/names the blocking node/);
    expect((await g.call("open_blocker", { node: n1, kind: "node", reason: "r", blocking_node: n1 })).text).toMatch(/block itself/);
    // decisions: a name is used once, and a decision cannot imply itself
    const d = (await w.call("record_decision", { name: "same", text: "t", why: "w", nodes: [n1] })).json.id as string;
    expect((await w.call("record_decision", { name: "same", text: "t2", why: "w", nodes: [n2] })).text).toMatch(/already exists: change it by its id/);
    expect((await w.call("link_decisions", { from: d, to: d })).text).toMatch(/cannot imply itself/);
    // a finished node takes a new task by reopening: it goes back to active and the reply says so
    await tick(g.call, n2, "n2", "first", "First");
    const st = await g.call("upsert_node", { graph: gid, name: "n2", title: "N2", state: "done" });
    expect(st.isError, st.text).toBe(false);
    const late = await g.call("upsert_checklist_item", { node: n2, name: "late", title: "Late", references: REF });
    expect(late.isError, late.text).toBe(false);
    expect(late.json).toMatchObject({ done: false, node_reopened: true });
    expect(String(late.json.note)).toMatch(/reopened it/);
    // the same task again (not new) does not reopen anything, and an ordinary node is not flagged
    expect((await g.call("upsert_checklist_item", { node: n2, name: "late", title: "Late again", references: REF })).json.node_reopened).toBeUndefined();
  });

  it("log_attempt returns the id that remove takes, and remove deletes exactly that attempt", async () => {
    setup();
    const g = await connect("graph");
    const gid = (await g.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id as string;
    const a = (await g.call("upsert_node", { graph: gid, name: "a", title: "A" , after: ["g-3"] })).json.id as string;
    const b = (await g.call("upsert_node", { graph: gid, name: "b", title: "B" , after: ["g-3"] })).json.id as string;
    const la = (await g.call("log_attempt", { node: a, text: "on a" })).json, lb = (await g.call("log_attempt", { node: b, text: "on b" })).json;
    expect(la.attempt).toBe(1); expect(lb.attempt).toBe(1);   // per-node numbers collide ...
    expect(la.id).not.toBe(lb.id);                            // ... the ids do not
    expect((await g.call("remove", { kind: "attempt", id: String(lb.id) })).isError).toBe(false);
    const left = fx.db.prepare("SELECT node_id FROM attempt").all() as { node_id: number }[];
    expect(left).toHaveLength(1);
    expect((fx.db.prepare("SELECT key FROM work_node WHERE id = ?").get(left[0]!.node_id) as { key: string }).key).toBe("a");
  });

  it("search_graph finds by name or title, lists everything without a key word, and pages", async () => {
    setup();
    const { call } = await connect("graph");
    const g = (await call("upsert_graph", { name: "billing", title: "Billing", ...DEEP("billing") })).json.id as string;
    // R5 (a node branches to at most 3) and the 4-layer cap: the 24 steps hang from whichever earlier node still has a free branch and is not on the last layer
    const free = new Map<string, number>([["billing-1", 2], ["billing-2", 2], ["billing-3", 3]]), layer = new Map<string, number>([["billing-1", 0], ["billing-2", 1], ["billing-3", 2]]), parents = ["billing-1", "billing-2", "billing-3"];
    for (let i = 0; i < 24; i++) {
      const p = parents.find((x) => (free.get(x) ?? 0) > 0)!; free.set(p, free.get(p)! - 1);
      const r = await call("upsert_node", { graph: g, name: `step-${i}`, title: i === 5 ? "Refund path" : `Step ${i}`, after: [p] }); expect(r.isError, `${p} -> step-${i}: ${r.text}`).toBe(false);
      layer.set(`step-${i}`, layer.get(p)! + 1);
      if (layer.get(`step-${i}`)! < 3) { free.set(`step-${i}`, 3); parents.push(`step-${i}`); }
    }
    const all = (await call("search_graph", {})).json;
    expect(all.results).toHaveLength(20);
    expect(all.has_more).toBe(true);
    expect(all.results[0]).toMatchObject({ kind: "graph", name: "billing" });
    expect((await call("search_graph", { page: 2 })).json.results, "1 graph + 3 scaffold + 24 steps = 28; page 2 holds 8").toHaveLength(8);
    const hit = (await call("search_graph", { key_word: "refund" })).json.results;
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ kind: "node", name: "step-5", parent: g });
    expect((await call("search_graph", { key_word: "100%_" })).json.results, "% and _ are not wildcards").toHaveLength(0);
  });
});

describe("sheets and reopening", () => {
  it("sheet graphs are added and removed one by one; sheets are searchable with ids", async () => {
    setup();
    const g = await connect("graph"), w = await connect("workflow");
    const a = (await g.call("upsert_graph", { name: "a", title: "A", ...DEEP("a") })).json.id, b = (await g.call("upsert_graph", { name: "b", title: "B", ...DEEP("b") })).json.id;
    const sid = (await w.call("upsert_sheet", { name: "s1", title: "Sheet one", add_graphs: [a] })).json.id;
    expect(sid).toMatch(UUIDRE);
    await w.call("upsert_sheet", { name: "s1", title: "Sheet one", add_graphs: [b] });
    const graphsOf = () => (fx.db.prepare("SELECT g.key FROM sheet_graph sg JOIN work_graph g ON g.id = sg.work_graph_id ORDER BY g.key").all() as { key: string }[]).map((r) => r.key);
    expect(graphsOf(), "adding b keeps a").toEqual(["a", "b"]);
    await w.call("upsert_sheet", { name: "s1", title: "Sheet one", remove_graphs: [a] });
    expect(graphsOf()).toEqual(["b"]);
    expect((await g.call("search_graph", { key_word: "sheet one" })).json.results[0]).toMatchObject({ id: sid, kind: "sheet" });
  });

  it("done=false reopens a done task and tells the truth; a finished node falls back to active", async () => {
    setup();
    const g = await connect("graph");
    const gr = (await g.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id;
    const n = (await g.call("upsert_node", { graph: gr, name: "n", title: "N" , after: ["g-3"] })).json.id;
    await tick(g.call, n, "n", "t", "T");
    expect((await g.call("upsert_node", { graph: gr, name: "n", title: "N", state: "done" })).isError).toBe(false);
    expect((await g.call("upsert_checklist_item", { node: n, name: "t", title: "T", done: false, references: REF })).json.done).toBe(false);
    expect((fx.db.prepare("SELECT percent, state FROM v_node_percent WHERE key = 'n'").get() as { percent: number; state: string })).toEqual({ percent: 0, state: "active" });
    expect((await tick(g.call, n, "n", "t", "T")).json.done).toBe(true);
    expect((fx.db.prepare("SELECT percent FROM v_node_percent WHERE key = 'n'").get() as { percent: number }).percent).toBe(100);
  });
});


describe("blockers and search", () => {
  it("close_blocker takes the node and closes its open blockers; a comment hit resolves to its node", async () => {
    setup();
    const g = await connect("graph");
    const gr = (await g.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id;
    const n = (await g.call("upsert_node", { graph: gr, name: "n", title: "N" , after: ["g-3"] })).json.id;
    await g.call("open_blocker", { node: n, kind: "ci", reason: "pipeline red" });
    expect((await g.call("close_blocker", { node: n })).json.closed).toBe(1);
    expect((await g.call("close_blocker", { node: n })).isError, "nothing left to close").toBe(true);
    await g.call("add_comment", { node: n, body: "zebra stripes in the retry path" });
    const hit = fx.store.search("zebra");
    expect(hit[0]).toMatchObject({ kind: "node" });
    expect(Number(hit[0]!.ref_id)).toBe((fx.db.prepare("SELECT id FROM work_node WHERE key = 'n'").get() as { id: number }).id);
  });
});


describe("deleting records", () => {
  it("deleting a node takes its tasks, links, notes and the decisions left without work; other decisions stay", async () => {
    setup();
    const g = await connect("graph"), w = await connect("workflow");
    const gr = (await g.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id;
    const n1 = (await g.call("upsert_node", { graph: gr, name: "n1", title: "N1" , after: ["g-2"] })).json.id, n2 = (await g.call("upsert_node", { graph: gr, name: "n2", title: "N2" , after: ["g-3"] })).json.id;
    await g.call("add_edge", { graph: gr, from: n1, to: n2 });
    await tick(g.call, n1, "n1", "t", "T");
    await g.call("log_attempt", { node: n1, text: "tried" });
    await g.call("add_comment", { node: n1, body: "hello" });
    expect((await g.call("add_comment", { node: n1, text: "alias works" })).json, "F8: text is an alias of body").toHaveProperty("comment_id");
    expect((await g.call("add_comment", { node: n1 })).text, "neither body nor text: a plain message").toMatch(/say the comment/);
    const only = (await w.call("record_decision", { name: "only-n1", text: "only n1", why: "w", nodes: [n1] })).json.id;
    const both = (await w.call("record_decision", { name: "both", text: "both", why: "w", nodes: [n1, n2] })).json.id;
    const r = await g.call("remove", { kind: "node", id: n1 });
    expect(r.json).toMatchObject({ removed: "node", decisions_removed: 1 });
    const left = (t: string) => (fx.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect([left("work_node"), left("work_edge"), left("checklist_item"), left("evidence"), left("attempt"), left("comment")]).toEqual([4, 3, 0, 0, 0, 0]);   // 3 scaffold nodes + n2; 2 scaffold edges + n2's after-edge
    const names = ((await w.call("search_decisions", {})).json.results as { id: string }[]).map((x) => x.id);
    expect(names).toEqual([both]);
    expect(names).not.toContain(only);
  });

  it("deleting a graph removes its nodes; sheets and plan items go with their links; a changed decision is edited in place", async () => {
    setup();
    const g = await connect("graph"), w = await connect("workflow");
    const gr = (await g.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id;
    const n = (await g.call("upsert_node", { graph: gr, name: "n", title: "N" , after: ["g-3"] })).json.id;
    const sid = (await w.call("upsert_sheet", { name: "s", title: "S", add_graphs: [gr] })).json.id;
    const pid = (await g.call("split_sheet_plan", { sheet: "s", parts: [] })).json.plan_items[0].id;
    const d = (await w.call("record_decision", { name: "dd", text: "v1", why: "w", nodes: [n] })).json.id;
    await w.call("record_decision", { id: d, text: "v2", why: "w2", reason: "better" });
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM decision").get() as { n: number }).n, "one row, no versions").toBe(1);
    expect((await w.call("search_decisions", { key_word: "v2" })).json.results[0]).toMatchObject({ id: d, text: "v2" });
    expect((await g.call("remove", { kind: "plan_item", id: pid })).text).toMatch(/default Plan item of a sheet/);
    expect((await g.call("remove", { kind: "sheet", id: sid })).isError).toBe(false);   // its Plan items go with it
    expect((await g.call("remove", { kind: "graph", id: gr })).json).toMatchObject({ nodes_removed: 4, decisions_removed: 1 });   // n and the 3 scaffold nodes
    expect([ "work_graph", "work_node", "sheet", "plan_item", "decision" ].map((t) => (fx.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("record_decision merges make, change and open", () => {
  it("records, changes by id (same id), and searches by name or text", async () => {
    setup();
    const graph = await connect("graph");
    const g = (await graph.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id as string;
    const node = (await graph.call("upsert_node", { graph: g, name: "n", title: "N" , after: ["g-3"] })).json.id as string;
    const { call } = await connect("workflow");
    const d = await call("record_decision", { name: "by-distance", text: "Dispatch by distance", why: "simple", nodes: [node] });
    expect(d.json.id).toMatch(UUIDRE);
    const changed = await call("record_decision", { id: d.json.id, text: "Dispatch by ETA", why: "traffic", reason: "ETA is closer to the truth" });
    expect(changed.json).toMatchObject({ id: d.json.id, changed: true });
    expect((await call("record_decision", { id: d.json.id, text: "x", why: "y" })).isError, "a change needs a reason").toBe(true);
    const found = (await call("search_decisions", { key_word: "ETA" })).json.results;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: d.json.id, name: "by-distance", kind: "recorded", text: "Dispatch by ETA" });
    expect((await call("search_decisions", {})).json.results).toHaveLength(1);
  });

  it("open=true asks the human; only the human answers; settled questions show what they chose", async () => {
    setup();
    const { call } = await connect("workflow");
    const q = await call("record_decision", { name: "db-choice", text: "Which database?", open: true, options: [{ label: "SQLite" }, { label: "Postgres" }] });
    expect(q.json).toMatchObject({ open: true });
    expect((await call("get_human_decisions")).json.open[0]).toMatchObject({ id: q.json.id, name: "db-choice", options: ["SQLite", "Postgres"] });
    expect((await call("record_decision", { id: q.json.id, open: true, text: "x", options: [{ label: "a" }, { label: "b" }] })).isError, "an agent cannot change or answer an open question").toBe(true);
    fx.store.replyOpenDecision({ key: "db-choice", optionLabels: ["SQLite"] });
    const after = (await call("get_human_decisions")).json;
    expect(after.open).toHaveLength(0);
    expect(after.settled[0]).toMatchObject({ id: q.json.id, chosen: ["SQLite"] });
    expect((await call("search_decisions", { key_word: "database" })).json.results[0]).toMatchObject({ kind: "question", state: "settled" });
  });

  it("link_decisions takes ids and refuses a loop", async () => {
    setup();
    const graph = await connect("graph");
    const g = (await graph.call("upsert_graph", { name: "g", title: "G", ...DEEP("g") })).json.id as string;
    const node = (await graph.call("upsert_node", { graph: g, name: "n", title: "N" , after: ["g-3"] })).json.id as string;
    const { call } = await connect("workflow");
    const a = (await call("record_decision", { name: "a-one", text: "A", why: "w", nodes: [node] })).json.id;
    const b = (await call("record_decision", { name: "b-one", text: "B", why: "w", nodes: [node] })).json.id;
    expect((await call("link_decisions", { from: a, to: b })).isError).toBe(false);
    expect((await call("link_decisions", { from: b, to: a })).isError).toBe(true);
  });
});


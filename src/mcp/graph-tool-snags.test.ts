// Workflow tool snags from a peer's report (2026-11-25, items C1-C4), through the real MCP tools:
//  C1 (reversed 2026-11-27) there is no default gate and no placeholder task;
//  C2 upsert_node answers with the node's resulting state;
//  C3 was upsert_plan_items; since 2026-11-26 it is split_sheet_plan (no tool creates a Plan item);
//  C4 title is needed only to create a node or a task.
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { registerTools } from "./tools.js";
import { WIDE_REFERENCE } from "./graph.js";

const ALIAS = "test-project-00000000";
let fx: Fixture;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); fx?.cleanup(); });

async function graphCall() {
  const server = new McpServer({ name: "graph", version: "0" });
  registerTools(server, fx.hub, "test-agent", "graph");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  closers.push(async () => { await client.close(); await server.close(); });
  return async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: { project: ALIAS, ...args } });
    const text = (res.content as { text: string }[])[0]!.text;
    let json: any = null; try { json = JSON.parse(text); } catch { /* an error text */ }
    return { isError: Boolean(res.isError), text, json };
  };
}
const gateTasks = (fx: Fixture, toKey: string) => fx.db.prepare("SELECT g.rule AS rule, c.key AS task FROM edge_gate g JOIN edge_gate_item i ON i.gate_id = g.id JOIN checklist_item c ON c.id = i.checklist_item_id JOIN work_node n ON n.id = g.to_node_id WHERE n.key = ? ORDER BY g.id, c.id").all(toKey) as { rule: string; task: string }[];
const tasksOf = (fx: Fixture, nodeKey: string) => (fx.db.prepare("SELECT c.key FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE n.key = ? ORDER BY c.id").all(nodeKey) as { key: string }[]).map((r) => r.key);

describe("C1: there is no default gate and no placeholder task", () => {
  it("an edge written without gates adds neither, and the node's first real task is just a task; a hand-routed gate keeps its tasks", async () => {
    fx = freshProject("snag-c1", { strict: true });
    const s = fx.store as any;
    s.upsertGraph("g", "G"); for (const k of ["a", "b", "c"]) s.upsertNode({ graphKey: "g", key: k, title: k.toUpperCase() });
    s.upsertChecklistItem("a", "ta", "a task"); s.addEdge("g", "a", "b");
    expect(tasksOf(fx, "b")).toEqual([]);
    const call = await graphCall(), b = s.uuidOf("node", "b");
    const first = await call("upsert_checklist_item", { node: b, name: "real-one", title: "the first real task" });
    expect(first.isError).toBe(false); expect(first.json.placeholder_replaced).toBeUndefined();
    expect(tasksOf(fx, "b")).toEqual(["real-one"]); expect(gateTasks(fx, "b")).toEqual([]);
    s.upsertChecklistItem("c", "tc1", "c one"); s.addEdge("g", "b", "c", undefined, [{ rule: "only tc1", tasks: ["tc1"] }]);
    await call("upsert_checklist_item", { node: s.uuidOf("node", "c"), name: "tc2", title: "c two" });
    expect(gateTasks(fx, "c")).toEqual([{ rule: "only tc1", task: "tc1" }]);
  });
});

describe("C2 and C4: upsert_node", () => {
  it("answers with the resulting state, keeps the stored title when none is given, and refuses a new node with no title", async () => {
    fx = freshProject("snag-c2");
    const s = fx.store as any;
    s.upsertGraph("g", "G"); s.upsertNode({ graphKey: "g", key: "a", title: "Alpha" }); s.upsertNode({ graphKey: "g", key: "b", title: "B" }); s.addEdge("g", "a", "b");
    const call = await graphCall(), g = s.uuidOf("graph", "g");
    const r = await call("upsert_node", { graph: g, name: "a", state: "blocked" });
    expect(r.isError).toBe(false); expect(r.json).toMatchObject({ state: "blocked" });
    expect(fx.db.prepare("SELECT title FROM work_node WHERE key = 'a'").get()).toEqual({ title: "Alpha" });
    const none = await call("upsert_node", { graph: g, name: "brand-new", after: ["a"] });
    expect(none.isError).toBe(true); expect(none.text).toMatch(/a new node needs a title/);
  });
});

describe("C4: upsert_checklist_item without a title", () => {
  it("reopens and removes an existing task with no title, and keeps its title; a new task still needs one", async () => {
    fx = freshProject("snag-c4");
    const s = fx.store as any;
    s.upsertGraph("g", "G"); s.upsertNode({ graphKey: "g", key: "a", title: "A" }); s.upsertChecklistItem("a", "t1", "Task one"); s.upsertChecklistItem("a", "t2", "Task two");
    const call = await graphCall(), a = s.uuidOf("node", "a");
    expect((await call("upsert_checklist_item", { node: a, name: "t1", done: false })).isError).toBe(false);
    expect(fx.db.prepare("SELECT title FROM checklist_item WHERE key = 't1'").get()).toEqual({ title: "Task one" });
    expect((await call("upsert_checklist_item", { node: a, name: "t2", remove: true })).json).toEqual({ removed: true });
    const fresh = await call("upsert_checklist_item", { node: a, name: "t3" });
    expect(fresh.isError).toBe(true); expect(fresh.text).toMatch(/a new task needs a title/);
  });
});

describe("C5: a Reading reference that backs many tasks gets a warning", () => {
  it("no warning up to WIDE_REFERENCE tasks, a warning naming the address after that; never a refusal", async () => {
    fx = freshProject("snag-c5");
    const s = fx.store as any;
    s.upsertGraph("g", "G"); const ref = [{ address: "url:https://example.org/generic", title: "a generic passage" }];
    for (let i = 1; i <= WIDE_REFERENCE + 1; i++) s.upsertNode({ graphKey: "g", key: `n${i}`, title: `N${i}` });
    const call = await graphCall(); const answers = [];
    for (let i = 1; i <= WIDE_REFERENCE + 1; i++) answers.push(await call("upsert_checklist_item", { node: s.uuidOf("node", `n${i}`), name: "t", title: "a task", references: ref }));
    expect(answers.every((x) => !x.isError)).toBe(true);
    expect(answers.slice(0, WIDE_REFERENCE).every((x) => x.json.warning === undefined)).toBe(true);
    expect(answers[WIDE_REFERENCE]!.json.warning).toContain(`url:https://example.org/generic now backs ${WIDE_REFERENCE + 1} tasks`);
  });
});

// replaces C3: no tool creates a Plan item; split_sheet_plan only splits a sheet's default one, and the sheet's graphs always stay a partition.
describe("split_sheet_plan only splits a sheet's default Plan item", () => {
  const setupSheet = async () => {
    fx = freshProject("snag-c3");
    const s = fx.store as any;
    for (const k of ["g1", "g2", "g3", "other"]) s.upsertGraph(k, k.toUpperCase());
    s.upsertSheet({ key: "s", title: "Sheet S", addGraphs: ["g1", "g2", "g3"], removeGraphs: [] });
    s.upsertSheet({ key: "t", title: "Sheet T", addGraphs: ["other"], removeGraphs: [] });
    const [g1, g2, g3, other] = ["g1", "g2", "g3", "other"].map((k) => s.uuidOf("graph", k));
    return { call: await graphCall(), s, g1, g2, g3, other };
  };
  const part = (name: string, graphs: string[], weight = 5) => ({ name, title: name.toUpperCase(), weight, graphs });
  it("splits, keeps the rest in the default, and an empty list merges everything back with no leftover item", async () => {
    const { call, s, g1, g2, g3 } = await setupSheet();
    const out = (await call("split_sheet_plan", { sheet: "s", parts: [part("a", [g2], 7)], default_weight: 3 })).json.plan_items;
    expect(out.map((p: any) => [p.name, p.default, p.weight, p.graphs])).toEqual([[out[0].name, true, 3, [g1, g3]], ["a", false, 7, [g2]]]);
    const id = out[1].id;
    const again = (await call("split_sheet_plan", { sheet: "s", parts: [part("a", [g2, g3]), part("b", [g1])] })).json.plan_items;
    expect(again.map((p: any) => [p.name, p.graphs.length])).toEqual([[out[0].name, 0], ["a", 2], ["b", 1]]);
    expect(again[1].id, "a part named again keeps its identity").toBe(id);
    const merged = (await call("split_sheet_plan", { sheet: "s", parts: [] })).json.plan_items;
    expect(merged).toHaveLength(1); expect(merged[0].graphs).toEqual([g1, g2, g3]);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM plan_item").get()).toEqual({ n: 2 });   // the two defaults
  });
  it("refuses a graph of another sheet, a shared graph, an empty part, a repeated name and the default's name, and changes nothing", async () => {
    const { call, s, g1, g2, other } = await setupSheet();
    const before = JSON.stringify(s.sheetPlan("s"));
    const dflt = s.sheetPlan("s")[0].name;
    for (const [parts, why] of [[[part("a", [other])], /not on the sheet "s"/], [[part("a", [g1]), part("b", [g1])], /must not share/], [[part("a", [g1]), part("a", [g2])], /two parts are named/], [[part(dflt, [g1])], /default item/], [[part("a", [g1]), part("b", [other])], /not on the sheet/]] as const) {
      const r = await call("split_sheet_plan", { sheet: "s", parts }); expect(r.isError).toBe(true); expect(r.text).toMatch(why);
    }
    expect((await call("split_sheet_plan", { sheet: "s", parts: [{ name: "a", title: "A", weight: 1, graphs: [] }] })).isError).toBe(true);
    expect((await call("split_sheet_plan", { sheet: "ghost", parts: [] })).isError).toBe(true);
    expect(JSON.stringify(s.sheetPlan("s"))).toBe(before);
  });
  it("no tool creates a Plan item", async () => {
    const { call } = await setupSheet();
    const r = await call("upsert_plan_items", { items: [{ name: "p", title: "P", weight: 1, ordinal: 0, graphs: [] }] });
    expect(r.isError).toBe(true); expect(r.text).toMatch(/not found|unknown tool/i);
  });
});

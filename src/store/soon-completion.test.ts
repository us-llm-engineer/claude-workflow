// Soon completion: a node that only waits for one more test or event counts as done in the SECOND progress; the real progress never moves.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, withReading, type Fixture } from "../test-helpers.js";
import { overview } from "./read.js";

let fx: Fixture;
beforeEach(() => {
  fx = freshProject("soon");
  fx.store.upsertGraph("g", "G");
  for (const k of ["a", "b"]) { fx.store.upsertNode({ graphKey: "g", key: k, title: k, description: "", state: "pending", tags: [] }); fx.store.upsertChecklistItem(k, "t1", "first"); fx.store.upsertChecklistItem(k, "t2", "second"); }
  fx.store.upsertPlanItem({ key: "p", title: "P", weight: 1, ordinal: 1, graphKeys: ["g"] });
});
afterEach(() => fx.cleanup());
const soon = (n: string) => (fx.db.prepare("SELECT s.reason AS r FROM v_node_soon s JOIN work_node w ON w.id = s.node_id WHERE w.key = ?").get(n) as { r: string | null }).r;
const gp = () => fx.db.prepare("SELECT p.percent AS real, s.percent AS soon FROM v_graph_progress p JOIN v_graph_progress_soon s ON s.work_graph_id = p.work_graph_id JOIN work_graph g ON g.id = p.work_graph_id WHERE g.key = 'g'").get() as { real: number; soon: number };

describe("soon", () => {
  it("nothing is soon by default and the two progresses agree", () => { expect(soon("a")).toBeNull(); expect(gp()).toEqual({ real: 0, soon: 0 }); });
  it("the agent can mark a node soon with a reason; the soon progress counts it as 100 and the real one does not move; null clears it", () => {
    fx.store.setSoon("a", "waits for the gate run of one commit");
    expect(soon("a")).toBe("waits for the gate run of one commit"); expect(gp()).toEqual({ real: 0, soon: 50 });   // a of 2 nodes
    fx.store.setSoon("a", null); expect(soon("a")).toBeNull(); expect(gp().soon).toBe(0);
  });
  it("a reason shorter than 3 characters is refused by the schema", () => { expect(() => fx.store.setSoon("a", "x")).toThrow(); expect(soon("a")).toBeNull(); });
  it("one open ci blocker and at most one unfinished task makes a node soon by itself; two blockers, a human blocker or two unfinished tasks do not", () => {
    fx.store.openBlocker({ nodeKey: "a", kind: "ci", reason: "gate run of commit abc" });
    expect(soon("a")).toBeNull();                                            // 2 unfinished tasks
    withReading(fx.db, "a", "t1"); fx.store.setItemDone("a", "t1", true);
    expect(soon("a")).toBe("one more ci settles: gate run of commit abc");   // 1 unfinished task, 1 ci blocker
    fx.store.openBlocker({ nodeKey: "a", kind: "external", reason: "vendor reply" }); expect(soon("a")).toBeNull();   // two blockers
  });
  it("a human blocker is not soon, and a done node never is; the overview carries both progresses and the reason", () => {
    fx.store.openBlocker({ nodeKey: "b", kind: "human", reason: "needs the human" }); withReading(fx.db, "b", "t1"); fx.store.setItemDone("b", "t1", true); expect(soon("b")).toBeNull();
    fx.store.setSoon("a", "one more test run"); const o = overview(fx.db, fx.store.projectId) as unknown as { build: number; build_soon: number; nodes: { key: string; soon: string | null }[] };
    expect(o.nodes.find((n) => n.key === "a")!.soon).toBe("one more test run"); expect(o.nodes.find((n) => n.key === "b")!.soon).toBeNull(); expect(typeof o.build_soon).toBe("number");
    expect(o.build_soon).toBeGreaterThan(o.build);   // a counted as done
  });
});

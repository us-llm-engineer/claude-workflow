// Recovery nodes: a label on a work node. A recovery node points into build-plan nodes with add_target;
// the pointer runs only from recovery to build-plan, and a label change drops the pointers it makes invalid.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => {
  fx = freshProject("recovery-targets");
  fx.store.upsertGraph("plan", "Build plan graph");
  fx.store.upsertGraph("fix", "Recovery graph");
  fx.store.upsertNode({ graphKey: "plan", key: "build", title: "Build node", state: "active" });
  fx.store.upsertNode({ graphKey: "plan", key: "build2", title: "Build node 2", state: "active" });
  fx.store.upsertNode({ graphKey: "fix", key: "hotfix", title: "Hot-fix", state: "active", recovery: true });
});
afterEach(() => fx.cleanup());

const targets = () => fx.db.prepare("SELECT COUNT(*) AS n FROM node_target").get() as { n: number };

describe("recovery targets", () => {
  it("a recovery node may point at a build-plan node", () => {
    fx.store.addTarget("hotfix", "build", false);
    expect(targets().n).toBe(1);
  });
  it("a build-plan node may not be the source, and nothing may target a recovery node", () => {
    expect(() => fx.store.addTarget("build", "hotfix", false)).toThrow(/not a recovery node/);
    expect(() => fx.store.addTarget("hotfix", "hotfix", false)).toThrow(/cannot target itself/);
    upsertRecovery("build2", "plan", true);
    expect(() => fx.store.addTarget("hotfix", "build2", false)).toThrow(/is a recovery node/);
    expect(targets().n).toBe(0);
  });
  it("remove takes the pointer away, and refuses one that is not there", () => {
    fx.store.addTarget("hotfix", "build", false);
    fx.store.addTarget("hotfix", "build", true);
    expect(targets().n).toBe(0);
    expect(() => fx.store.addTarget("hotfix", "build", true)).toThrow(/no target/);
  });
  it("turning the label off drops the node's outgoing pointers", () => {
    fx.store.addTarget("hotfix", "build", false);
    upsertRecovery("hotfix", "fix", false);
    expect(targets().n).toBe(0);
  });
  it("omitting the label keeps it", () => {
    fx.store.upsertNode({ graphKey: "fix", key: "hotfix", title: "Hot-fix", state: "blocked" });
    const r = fx.db.prepare("SELECT recovery FROM work_node WHERE key = 'hotfix'").get() as { recovery: number };
    expect(r.recovery).toBe(1);
  });
  it("deleting a node removes its pointers with it", () => {
    fx.store.addTarget("hotfix", "build", false);
    fx.store.removeNode("hotfix");
    expect(targets().n).toBe(0);
  });
});

function upsertRecovery(key: string, graph: string, recovery: boolean) {
  const row = fx.db.prepare("SELECT title FROM work_node WHERE key = ?").get(key) as { title: string };
  fx.store.upsertNode({ graphKey: graph, key, title: row.title, state: "active", recovery });
}

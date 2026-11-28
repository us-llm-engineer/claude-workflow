// Self-delegation gate, ): a Worker never hands a task over, even when the Creator allowed it other page tools.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { gateTool, HANDOVER_TOOLS } from "./modes.js";
import { releaseWork } from "./execution.js";
import { workerPermissionFixture } from "../test-helpers.js";

let fx: Fixture;
const W = "worker-sess-0001";
beforeEach(() => { fx = freshProject("self-deleg"); fx.store.upsertGraph("g", "G"); fx.store.upsertNode({ graphKey: "g", key: "n", title: "N", description: "", state: "pending" }); });
afterEach(() => fx.cleanup());

describe("HANDOVER_TOOLS", () => {
  it("names the four tools that hand over, release, re-assign or allow", () => { expect([...HANDOVER_TOOLS].sort()).toEqual(["allow_worker", "delegate_work", "reassign_work", "release_work"]); });
});

describe("gateTool for a Worker", () => {
  it("refuses every handover tool, with and without every Worker permission granted", async () => {
    for (const t of HANDOVER_TOOLS) expect(() => gateTool(fx.store, t, "w", W, "worker"), t).toThrow(/hands a task over/);
    const perm = await workerPermissionFixture();
    try {
      for (const c of ["note", "plan", "execute", "research", "budget"]) perm.grant(fx.store.uuid, W, c);
      for (const t of HANDOVER_TOOLS) expect(() => gateTool(fx.store, t, "w", W, "worker"), `${t} after the grants`).toThrow(/hands a task over/);
    } finally { perm.restore(); }
  });
  it("the refusal is logged and counted as a strike against the Worker", () => {
    expect(() => gateTool(fx.store, "delegate_work", "w", W, "worker")).toThrow();
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM system_log WHERE kind = 'refusal' AND subject LIKE 'delegate_work refused%'").get() as { n: number }).n).toBe(1);
  });
  it("the Creator is not held back, and a Worker's own tools still pass", () => {
    for (const t of HANDOVER_TOOLS) expect(() => gateTool(fx.store, t, "c", "creator-sess-01", "creator"), t).not.toThrow();
    expect(() => gateTool(fx.store, "get_my_work", "w", W, "worker")).not.toThrow(); expect(() => gateTool(fx.store, "report_action_trace", "w", W, "worker")).not.toThrow();
  });
});

describe("a handback leaves no Worker delegation on the node", () => {
  it("one open delegation per node is a database rule, and releasing closes it so the node has none", () => {
    const nid = (fx.db.prepare("SELECT id FROM work_node WHERE key = 'n'").get() as { id: number }).id;
    fx.db.prepare("INSERT INTO work_delegation (project_id, node_id, session_id, delegated_by) VALUES (?, ?, ?, 'boss')").run(fx.store.projectId, nid, W);
    expect(() => fx.db.prepare("INSERT INTO work_delegation (project_id, node_id, session_id, delegated_by) VALUES (?, ?, 'worker-sess-0002', 'boss')").run(fx.store.projectId, nid)).toThrow();
    releaseWork(fx.store, "n", "handed back to the Creator", "boss");
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_delegation WHERE node_id = ? AND closed_at IS NULL").get(nid) as { n: number }).n).toBe(0);
  });
});

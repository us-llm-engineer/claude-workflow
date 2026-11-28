// upsert_node: an omitted description or tags keeps the stored value on an existing node; an explicit "" or [] clears it.
// Regression forthree nodes' descriptions.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, withReading, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => {
  fx = freshProject("node-keep-fields");
  fx.store.upsertGraph("g", "Graph");
  fx.store.upsertTag("alpha", "other");
  fx.store.upsertTag("beta", "other");
  fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node" } as never); fx.store.upsertChecklistItem("n", "t", "the task");   // migration 099: a Work item needs a task before it can be active
});
afterEach(() => fx.cleanup());

const row = () => fx.db.prepare("SELECT description, state FROM work_node WHERE key = 'n'").get() as { description: string; state: string };
const tagNames = () => (fx.db.prepare("SELECT st.name AS name FROM node_tag nt JOIN system_tag st ON st.id = nt.system_tag_id JOIN work_node w ON w.id = nt.node_id WHERE w.key = 'n' ORDER BY st.name").all() as { name: string }[]).map((r) => r.name);

describe("upsertNode keeps fields it was not given", () => {
  it("a state-only update keeps the stored description and tags", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "the long text", state: "active", tags: ["alpha", "beta"] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", state: "blocked", tags: undefined as never, description: undefined as never });
    expect(row()).toEqual({ description: "the long text", state: "blocked" });
    expect(tagNames()).toEqual(["alpha", "beta"]);
  });
  it("a title-only change with description and tags omitted keeps both", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "keep me", state: "active", tags: ["alpha"] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Renamed", state: "active" } as never);
    expect(row().description).toBe("keep me");
    expect(tagNames()).toEqual(["alpha"]);
  });
  it("an explicit empty description clears it", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "gone soon", state: "active", tags: [] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "", state: "active", tags: [] });
    expect(row().description).toBe("");
  });
  it("explicit empty tags clear them", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", state: "active", tags: ["alpha"] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", state: "active", tags: [] });
    expect(tagNames()).toEqual([]);
  });
  it("an explicit new description replaces the old one", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "old", state: "active", tags: [] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "new", state: "active", tags: [] });
    expect(row().description).toBe("new");
  });
  it("a new node with both omitted gets an empty description and no tags", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", state: "pending" } as never);
    expect(row()).toEqual({ description: "", state: "pending" });
    expect(tagNames()).toEqual([]);
  });
});

// Omitted state: an existing node keeps its state; a new node with no state starts pending.
const finishedNode = () => {
  fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", state: "active", tags: [] });
  fx.store.upsertChecklistItem("n", "t", "the task"); withReading(fx.db, "n", "t");   // migration 101: a task is ticked with a read reference
  fx.store.setItemDone("n", "t", true);
  fx.store.addEvidence({ nodeKey: "n", itemKey: "t", kind: "ci_job", pointer: "job-1", result: "pass", note: "green" });
  fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", state: "done", tags: [] });
};
describe("upsertNode keeps the state when none is given", () => {
  it("a new node with no state starts pending", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node" } as never);
    expect(row().state).toBe("pending");
  });
  it("an omitted state on an existing active node keeps it active", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", state: "pending", tags: [] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", state: "active", tags: [] });
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Renamed" } as never);
    expect(row().state).toBe("active");
    expect(row().description).toBe("d");
  });
  it("an omitted state never moves a done node back to pending", () => {
    finishedNode();
    expect(row().state).toBe("done");
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "d", tags: [] } as never);
    expect(row().state).toBe("done");
  });
  it("an omitted state on a done node whose tasks were all done stays done, and an explicit change still applies", () => {
    finishedNode();
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node" } as never);
    expect(row().state).toBe("done");
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", state: "active" } as never);
    expect(row().state).toBe("active");
  });
  it("an explicit state still changes the node (control)", () => {
    fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", state: "blocked" } as never);
    expect(row().state).toBe("blocked");
  });
});

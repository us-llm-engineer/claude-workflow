// The human can hold and release a work node. Every transition is checked, including the ones that must be refused.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, withTask, type Fixture } from "../test-helpers.js";
import { UserError } from "../util/errors.js";
import fs from "node:fs";
import path from "node:path";

let fx: Fixture;
const state = (key = "n") => (fx.db.prepare("SELECT state FROM work_node WHERE key = ?").get(key) as { state: string }).state;
const openBlockers = () => (fx.db.prepare("SELECT COUNT(*) AS c FROM blocker WHERE closed_at IS NULL").get() as { c: number }).c;
const control = (action: "pause" | "resume" | "block" | "unblock", comment = "") => fx.store.nodeControl({ key: "n", action, comment });
const put = (s: "pending" | "active" | "blocked" | "paused") => {
  fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "", state: "pending", tags: [] }); withTask(fx.store, "n");   // migration 099: a Work item needs a task before it can be active
  return fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "", state: s, tags: [] });
};

beforeEach(() => {
  fx = freshProject("node-control");
  fx.store.upsertGraph("g", "Graph");
  put("active");
});
afterEach(() => fx.cleanup());

describe("human node control", () => {
  it("pause then resume restores the earlier state", () => {
    control("pause", "hold");
    expect(state()).toBe("paused");
    control("resume");
    expect(state()).toBe("active");
  });
  it("resume returns a pending node to pending, not active", () => {
    put("pending");
    control("pause");
    control("resume");
    expect(state()).toBe("pending");
  });
  it("block opens a human blocker, unblock closes every open blocker and restores the state", () => {
    fx.store.openBlocker({ nodeKey: "n", kind: "ci", reason: "red pipeline" });
    control("block", "waiting on legal");
    expect(state()).toBe("blocked");
    expect(openBlockers()).toBe(2);
    control("unblock", "cleared");
    expect(state()).toBe("active");
    expect(openBlockers()).toBe(0);
  });
  it("unblock clears a blocker on a node whose state is not blocked and leaves the state alone", () => {
    fx.store.openBlocker({ nodeKey: "n", kind: "external", reason: "vendor" });
    control("unblock");
    expect(state()).toBe("active");
    expect(openBlockers()).toBe(0);
  });
  it("releases a node the agent paused or blocked, with no earlier human event", () => {
    put("paused");
    control("resume");
    expect(state()).toBe("active");
    put("blocked");
    control("unblock");
    expect(state()).toBe("active");
  });
  it("refuses transitions that make no sense and changes nothing", () => {
    const refused = (fn: () => unknown, pattern: RegExp) => {
      const before = state();
      const actions = fx.db.prepare("SELECT COUNT(*) AS c FROM human_action").get();
      expect(fn).toThrow(pattern);
      expect(fn).toThrow(UserError);
      expect(state()).toBe(before);
      expect(fx.db.prepare("SELECT COUNT(*) AS c FROM human_action").get()).toEqual(actions);
    };
    refused(() => control("resume"), /not paused/);
    refused(() => control("unblock"), /no blockers/);
    refused(() => control("block", "   "), /say why/);
    control("pause");
    refused(() => control("pause"), /resume it first/);
    refused(() => control("block", "x"), /resume it first/);
  });
  it("the agent cannot move a node the human holds, but can edit its text and move it after release", () => {
    control("pause", "hold");
    expect(() => put("active")).toThrow(/stays paused until the human/);
    expect(state()).toBe("paused");
    expect(() => fx.store.upsertNode({ graphKey: "g", key: "n", title: "Renamed", description: "", state: "paused", tags: [] })).not.toThrow();
    control("resume");
    expect(() => put("pending")).not.toThrow();
    expect(state()).toBe("pending");
  });
  it("reaches the agent: inbox line, pending action with subject and comment, ack once", () => {
    const id = control("block", "waiting on legal");
    const lines = fs.readFileSync(path.join(fx.dir, "inbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.at(-1)).toMatchObject({ id, kind: "node_block", subject: "node:n", comment: "waiting on legal", detail: { from: "active", to: "blocked" } });
    expect(fx.store.pendingHumanActions().find((a) => a.id === id)).toMatchObject({ kind: "node_block", subject: "node:n", comment: "waiting on legal" });
    fx.store.ackHumanAction(id);
    expect(() => fx.store.ackHumanAction(id)).toThrow(/already acknowledged/);
  });
  it("events are append-only", () => {
    control("pause", "hold");
    expect(() => fx.db.exec("UPDATE node_control_event SET comment = 'x'")).toThrow(/append-only/);
    expect(() => fx.db.exec("DELETE FROM node_control_event")).toThrow(/kept for history/);
  });
  it("a human action row must carry the subject its kind names", () => {
    expect(() => fx.db.exec("INSERT INTO human_action (project_id, kind) VALUES (1, 'node_pause')")).toThrow();
  });
});

describe("complete faster", () => {
  it("reaches the agent for a graph and for a node, each with its own subject", () => {
    const g = fx.store.completeFaster({ graphKey: "g" });
    const n = fx.store.completeFaster({ nodeKey: "n" });
    expect([g.already, n.already]).toEqual([false, false]);
    const pending = fx.store.pendingHumanActions();
    expect(pending.find((a) => a.id === g.id)).toMatchObject({ kind: "nudge", subject: "graph:g", comment: "Complete faster" });
    expect(pending.find((a) => a.id === n.id)).toMatchObject({ kind: "nudge", subject: "node:n" });
    const lines = fs.readFileSync(path.join(fx.dir, "inbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.kind === "nudge").map((l) => l.subject)).toEqual(["graph:g", "node:n"]);
  });
  it("does not repeat an unread reminder, and allows a new one once it is read", () => {
    const first = fx.store.completeFaster({ graphKey: "g" });
    const again = fx.store.completeFaster({ graphKey: "g" });
    expect(again).toEqual({ id: first.id, already: true });
    expect(fx.store.pendingHumanActions().filter((a) => a.kind === "nudge")).toHaveLength(1);
    fx.store.ackHumanAction(first.id);
    expect(fx.store.completeFaster({ graphKey: "g" }).already).toBe(false);
  });
  it("refuses a target that is finished, empty or ambiguous", () => {
    fx.store.upsertGraph("empty", "No steps");
    expect(() => fx.store.completeFaster({ graphKey: "empty" })).toThrow(/nothing left/);
    expect(() => fx.store.completeFaster({})).toThrow(/exactly one/);
    expect(() => fx.store.completeFaster({ graphKey: "g", nodeKey: "n" })).toThrow(/exactly one/);
    expect(() => fx.store.completeFaster({ nodeKey: "missing" })).toThrow();
  });
  it("keeps a graph description when an update leaves it out, and replaces it when given", () => {
    const desc = () => (fx.db.prepare("SELECT description FROM work_graph WHERE key = 'g'").get() as { description: string }).description;
    fx.store.upsertGraph("g", "Graph", "first");
    fx.store.upsertGraph("g", "Renamed");
    expect(desc()).toBe("first");
    fx.store.upsertGraph("g", "Renamed", "second");
    expect(desc()).toBe("second");
  });
  it("graph percent is the mean of its node percents and has no NaN for an empty graph", () => {
    fx.store.upsertGraph("empty", "No steps");
    const row = (k: string) => fx.db.prepare("SELECT percent, node_count FROM v_graph_progress WHERE key = ?").get(k);
    expect(row("empty")).toEqual({ percent: 0, node_count: 0 });
    expect(row("g")).toEqual({ percent: 0, node_count: 1 });
  });
});

describe("attempt log", () => {
  const log = (text: string) => fx.store.logAttempt({ nodeKey: "n", text });
  const counts = () => fx.db.prepare("SELECT (SELECT COUNT(*) FROM attempt) AS attempts, (SELECT COUNT(*) FROM attempt_entry) AS entries").get();
  it("appends to the latest attempt instead of opening a new one", () => {
    expect(log("first try")).toMatchObject({ attempt: 1, appended: false, repeated: false });
    expect(log("second try")).toMatchObject({ attempt: 1, appended: true, repeated: false });
    expect(counts()).toEqual({ attempts: 1, entries: 2 });
  });
  it("an identical note in a row adds nothing", () => {
    log("same");
    expect(log("same")).toMatchObject({ attempt: 1, appended: false, repeated: true });
    expect(counts()).toEqual({ attempts: 1, entries: 1 });
  });
  it("opens a new attempt only when the text limit would be passed, boundary included", () => {
    log("a".repeat(1000));
    expect(log("b".repeat(200)).attempt).toBe(1); // exactly 1200 fits
    expect(log("c").attempt).toBe(2); // 1201 does not
    expect(counts()).toEqual({ attempts: 2, entries: 3 });
  });
  it("opens a new attempt when the note count limit is reached", () => {
    for (let i = 0; i < 12; i++) expect(log(`note ${i}`).attempt).toBe(1);
    expect(log("note 12").attempt).toBe(2);
  });
  it("refuses an empty or oversized note and writes nothing", () => {
    expect(() => log("   ")).toThrow(/cannot be empty/);
    expect(() => log("x".repeat(1001))).toThrow(/under 1000/);
    expect(counts()).toEqual({ attempts: 0, entries: 0 });
  });
  it("attempts of one node do not mix with another's", () => {
    fx.store.upsertNode({ graphKey: "g", key: "m", title: "Other", description: "", state: "active", tags: [] });
    log("on n");
    expect(fx.store.logAttempt({ nodeKey: "m", text: "on m" })).toMatchObject({ attempt: 1, appended: false });
    expect(counts()).toEqual({ attempts: 2, entries: 2 });
  });
  it("is append-only", () => {
    log("kept");
    for (const sql of ["UPDATE attempt_entry SET body = 'x'", "DELETE FROM attempt_entry", "UPDATE attempt SET number = 9", "DELETE FROM attempt"]) expect(() => fx.db.exec(sql)).toThrow(/append-only|kept for history/);
  });
});

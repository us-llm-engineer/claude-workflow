import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { freshProject, makeRepo, withTask, type Fixture } from "../test-helpers.js";
import { overview, nodeDetail } from "./read.js";
import { Store } from "./store.js";
import { UserError } from "../util/errors.js";

let fx: Fixture;

const inbox = () => fs.readFileSync(path.join(fx.dir, "inbox.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// Two graphs, two nodes in dispatch, one in billing; plan items pointing at graphs.
function seedBasics(): void {
  const s = fx.store;
  s.upsertTag("storefront", "subsystem");
  s.upsertGraph("dispatch", "Dispatch");
  s.upsertGraph("billing", "Billing");
  s.upsertNode({ graphKey: "dispatch", key: "assign", title: "Assign courier", description: "pick the nearest courier", state: "active", tags: ["storefront"] });
  s.upsertNode({ graphKey: "dispatch", key: "route", title: "Route", description: "", state: "pending", tags: [] });
  s.upsertNode({ graphKey: "billing", key: "invoice", title: "Invoice", description: "", state: "pending", tags: [] });
  s.addEdge("dispatch", "assign", "route");
  s.upsertChecklistItem("assign", "tests", "Tests pass");
  s.upsertChecklistItem("assign", "docs", "Docs written");
  s.upsertPlanItem({ key: "delivery", title: "Deliver pizzas", weight: 60, ordinal: 0, graphKeys: ["dispatch"] });
  s.upsertPlanItem({ key: "money", title: "Take money", weight: 40, ordinal: 1, graphKeys: ["billing"] });
}

beforeEach(() => {
  fx = freshProject("store");
});
afterEach(() => fx.cleanup());

describe("percent is computed from evidence, never stored", () => {
  it("a node is 0% with no evidence and rises as items get passing evidence", () => {
    seedBasics();
    const row = () => (fx.db.prepare("SELECT percent FROM v_node_percent WHERE key = 'assign'").get() as { percent: number }).percent;
    expect(row()).toBe(0);
    fx.store.addEvidence({ nodeKey: "assign", itemKey: "tests", kind: "ci_job", pointer: "job-42", result: "pass", note: "green" });
    expect(row()).toBe(50);
    fx.store.addEvidence({ nodeKey: "assign", itemKey: "docs", kind: "document", pointer: "docs/assign.md", result: "pass", note: "" });
    expect(row()).toBe(100);
  });
  it("a failing evidence row does not count", () => {
    seedBasics();
    fx.store.addEvidence({ nodeKey: "assign", itemKey: "tests", kind: "test", pointer: "test_assign", result: "fail", note: "" });
    expect((fx.db.prepare("SELECT percent FROM v_node_percent WHERE key = 'assign'").get() as { percent: number }).percent).toBe(0);
  });
  it("plan percent is the mean over its graphs and build percent is weighted", () => {
    seedBasics();
    fx.store.addEvidence({ nodeKey: "assign", itemKey: "tests", kind: "ci_job", pointer: "j", result: "pass", note: "" });
    fx.store.addEvidence({ nodeKey: "assign", itemKey: "docs", kind: "ci_job", pointer: "j2", result: "pass", note: "" });
    const plan = fx.db.prepare("SELECT key, percent FROM v_plan_progress ORDER BY key").all() as { key: string; percent: number }[];
    expect(plan).toEqual([{ key: "delivery", percent: 50 }, { key: "money", percent: 0 }]);
    const build = fx.db.prepare("SELECT percent FROM v_build_progress").get() as { percent: number };
    expect(build.percent).toBe(30);
  });
});

describe("node state rules", () => {
  it("refuses done without evidence, with a clear message", () => {
    seedBasics();
    expect(() => fx.store.upsertNode({ graphKey: "dispatch", key: "assign", title: "Assign courier", description: "", state: "done", tags: ["storefront"] }))
      .toThrow(UserError);
    expect(() => fx.store.upsertNode({ graphKey: "dispatch", key: "assign", title: "Assign courier", description: "", state: "done", tags: ["storefront"] }))
      .toThrow(/passing evidence/);
  });
  it("refuses a cycle with a readable message", () => {
    seedBasics();
    expect(() => fx.store.addEdge("dispatch", "route", "assign")).toThrow(/cycle/);
  });
  it("refuses a node key that already belongs to another graph", () => {
    seedBasics();
    expect(() => fx.store.upsertNode({ graphKey: "billing", key: "assign", title: "X", description: "", state: "pending", tags: [] })).toThrow(/another graph/);
  });
});

describe("human decisions: pause, resume, reject reach the inbox after commit", () => {
  beforeEach(() => {
    seedBasics();
    fx.store.makeDecision({ key: "zone-pricing", text: "Price by zone", why: "simple to explain", nodeKeys: ["assign"] });
  });

  it("pause writes one inbox line with an id and the decision key", () => {
    const id = fx.store.decisionAction({ key: "zone-pricing", kind: "pause", comment: "wait for finance" });
    const lines = inbox();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ id, kind: "pause", subject: "decision:zone-pricing", comment: "wait for finance", project: "test-project-00000000" });
    const state = (fx.db.prepare("SELECT state FROM v_decision_state WHERE key = 'zone-pricing'").get() as { state: string }).state;
    expect(state).toBe("paused");
  });

  it("the paused decision marks its scope nodes on the canvas data", () => {
    fx.store.decisionAction({ key: "zone-pricing", kind: "pause", comment: "" });
    const d = overview(fx.db, fx.store.projectId);
    expect(d.nodes.find((n) => n.key === "assign")!.marks).toEqual([{ decision: "zone-pricing", state: "paused" }]);
  });

  it("resume after pause is allowed; pausing twice is refused", () => {
    fx.store.decisionAction({ key: "zone-pricing", kind: "pause", comment: "" });
    expect(() => fx.store.decisionAction({ key: "zone-pricing", kind: "pause", comment: "" })).toThrow(/cannot pause/);
    fx.store.decisionAction({ key: "zone-pricing", kind: "resume", comment: "go" });
    expect(inbox().map((l) => l.kind)).toEqual(["pause", "resume"]);
  });

  it("reject is allowed from active and the agent sees it as pending until acknowledged", () => {
    const id = fx.store.decisionAction({ key: "zone-pricing", kind: "reject", comment: "undo this" });
    const pending = fx.store.pendingHumanActions();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id, kind: "reject", subject: "decision:zone-pricing", comment: "undo this" });
    fx.store.ackHumanAction(id);
    expect(fx.store.pendingHumanActions()).toHaveLength(0);
    expect(() => fx.store.ackHumanAction(id)).toThrow(/already acknowledged/);
  });

  it("an agent change edits the decision in place: one row, its id stays, the reason is logged", () => {
    const before = fx.db.prepare("SELECT id FROM decision WHERE key = 'zone-pricing'").all() as { id: number }[];
    const id = fx.store.changeDecision({ key: "zone-pricing", text: "Price by distance", why: "fairer", reason: "human asked", nodeKeys: ["assign"] });
    expect(id).toBe(before[0]!.id);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM decision WHERE key = 'zone-pricing'").get()).toEqual({ n: 1 });
    expect(fx.db.prepare("SELECT text FROM v_decision_state WHERE key = 'zone-pricing'").all()).toEqual([{ text: "Price by distance" }]);
    const kinds = (fx.db.prepare("SELECT kind FROM decision_event WHERE decision_id = ? ORDER BY id").all(id) as { kind: string }[]).map((e) => e.kind);
    expect(kinds).toEqual(["made", "made"]);
  });

  it("changing again keeps the latest text only", () => {
    fx.store.changeDecision({ key: "zone-pricing", text: "Price by distance", why: "fairer", reason: "first fix" });
    const id = fx.store.changeDecision({ key: "zone-pricing", text: "Price by distance and time", why: "fairer still", reason: "second fix" });
    expect(fx.db.prepare("SELECT id, text, improves_id FROM decision WHERE key = 'zone-pricing'").all()).toEqual([{ id, text: "Price by distance and time", improves_id: null }]);
  });
});

describe("open decisions: a short interview with replies", () => {
  it("has no cap on open questions: a sixth, and a twelfth, are accepted", () => {
    seedBasics();
    for (let i = 1; i <= 12; i++) fx.store.openDecision({ key: `q${i}`, question: `Q${i}?`, options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiSelect: false, allowOther: true });
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM v_open_decision").get() as { n: number }).n).toBe(12);
  });

  it("a reply writes to the inbox with the chosen option and other text", () => {
    fx.store.openDecision({ key: "sms", question: "Which SMS provider?", options: [{ label: "Vendor A", description: "cheap" }, { label: "Vendor B", description: "fast" }], multiSelect: false, allowOther: true, recommendedLabel: "Vendor B" });
    const id = fx.store.replyOpenDecision({ key: "sms", optionLabels: ["Vendor B"], otherText: undefined, comment: "speed first" });
    const line = inbox().find((l) => l.kind === "reply");
    expect(line).toMatchObject({ id, subject: "open_decision:sms", comment: "speed first", detail: { options: ["Vendor B"], other: null } });
    expect(overview(fx.db, fx.store.projectId).openDecisions).toHaveLength(0);
  });

  it("an Other answer is accepted when allowed and refused when not", () => {
    fx.store.openDecision({ key: "cash", question: "Accept cash?", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false, allowOther: false });
    expect(() => fx.store.replyOpenDecision({ key: "cash", optionLabels: [], otherText: "maybe" })).toThrow(/does not accept an Other/);
  });

  it("a single-choice question refuses two options; a multi-choice one accepts them", () => {
    fx.store.openDecision({ key: "pay", question: "Pay how?", options: [{ label: "Card", description: "" }, { label: "Cash", description: "" }], multiSelect: false, allowOther: false });
    expect(() => fx.store.replyOpenDecision({ key: "pay", optionLabels: ["Card", "Cash"] })).toThrow(/one option only/);
    fx.store.openDecision({ key: "channels", question: "Which channels?", options: [{ label: "SMS", description: "" }, { label: "Email", description: "" }], multiSelect: true, allowOther: false });
    expect(() => fx.store.replyOpenDecision({ key: "channels", optionLabels: ["SMS", "Email"] })).not.toThrow();
  });

  it("an already answered question cannot be answered twice", () => {
    fx.store.openDecision({ key: "a", question: "A?", options: [{ label: "X", description: "" }, { label: "Y", description: "" }], multiSelect: false, allowOther: true });
    fx.store.replyOpenDecision({ key: "a", optionLabels: ["X"] });
    expect(() => fx.store.replyOpenDecision({ key: "a", optionLabels: ["Y"] })).toThrow(/already answered/);
  });
});

describe("graph rank is the position on the Linked Graphs chain (priority was dropped, )", () => {
  beforeEach(() => seedBasics());
  const gid = (k: string) => (fx.db.prepare("SELECT id FROM work_graph WHERE key = ?").get(k) as { id: number }).id;
  const link = (a: string, b: string) => fx.db.prepare("INSERT INTO graph_link (project_id, from_graph_id, to_graph_id, note) VALUES (?, ?, ?, '')").run(fx.store.projectId, gid(a), gid(b));
  const ranks = () => Object.fromEntries(overview(fx.db, fx.store.projectId).graphs.map((g) => [g.key, g.rank]));

  it("a graph with no links has no rank, so unlinked graphs tie", () => {
    expect(ranks()).toEqual({ billing: null, dispatch: null });
  });
  it("a graph nothing links into is 1 and the one it links to is 2; an unlinked graph stays without a rank and is listed last", () => {
    fx.store.upsertGraph("tracking", "Tracking");
    link("billing", "dispatch");
    expect(ranks()).toEqual({ billing: 1, dispatch: 2, tracking: null });
    expect(overview(fx.db, fx.store.projectId).graphs.map((g) => g.key)).toEqual(["billing", "dispatch", "tracking"]);
  });
  it("graphs that link into the same graph tie on rank 1", () => {
    fx.store.upsertGraph("tracking", "Tracking");
    link("billing", "tracking"); link("dispatch", "tracking");
    expect(ranks()).toEqual({ billing: 1, dispatch: 1, tracking: 2 });
  });
  it("when two routes reach a graph the longer one decides its rank", () => {
    fx.store.upsertGraph("tracking", "Tracking");
    link("billing", "dispatch"); link("dispatch", "tracking"); link("billing", "tracking");
    expect(ranks()).toEqual({ billing: 1, dispatch: 2, tracking: 3 });
  });
  it("a loop of links does not hang the read: a closed loop has no starting graph so none of it ranks, and a loop reached from a start stays finite", () => {
    fx.store.upsertGraph("tracking", "Tracking");
    link("billing", "dispatch"); link("dispatch", "billing");
    expect(ranks()).toEqual({ billing: null, dispatch: null, tracking: null });
    fx.db.prepare("DELETE FROM graph_link").run();
    link("tracking", "billing"); link("billing", "dispatch"); link("dispatch", "billing");
    const r = ranks();
    expect(r.tracking).toBe(1);
    expect(Number.isFinite(r.billing as number)).toBe(true);
  });
  it("the priority column, its setter and its listing are gone", () => {
    expect((fx.db.prepare("PRAGMA table_info(work_graph)").all() as { name: string }[]).map((c) => c.name)).not.toContain("priority");
    expect((fx.store as unknown as Record<string, unknown>).setGraphPriority).toBeUndefined();
    expect((fx.store as unknown as Record<string, unknown>).setPriorityOrder).toBeUndefined();
    expect((fx.store as unknown as Record<string, unknown>).listPriorities).toBeUndefined();
  });
});

describe("deadlines: point or interval, with near and passed alerts", () => {
  beforeEach(() => seedBasics());

  it("an interval deadline is due its length after it was set, and a human one reaches the inbox", () => {
    fx.store.setDeadline({ nodeKey: "route", intervalMinutes: 90, reason: "before lunch", author: "human" });
    const row = fx.db.prepare("SELECT kind, interval_minutes, set_at, due_at FROM v_deadline_current").get() as { kind: string; interval_minutes: number; set_at: string; due_at: string };
    expect(row.kind).toBe("interval");
    expect(Date.parse(row.due_at) - Date.parse(row.set_at)).toBe(90 * 60_000);
    expect(inbox()).toEqual([expect.objectContaining({ kind: "deadline", subject: "deadline:route" })]);
  });

  it("a later deadline supersedes the earlier one through the improvement link", () => {
    fx.store.setDeadline({ nodeKey: "route", intervalMinutes: 60, reason: "first", author: "agent" });
    const second = fx.store.setDeadline({ nodeKey: "route", intervalMinutes: 120, reason: "moved", author: "agent" });
    const current = fx.db.prepare("SELECT deadline_id AS id FROM v_deadline_current WHERE node_id = (SELECT id FROM work_node WHERE key = 'route')").get() as { id: number };
    expect(current.id).toBe(second);
    const link = fx.db.prepare("SELECT improves_id, improvement_kind FROM deadline WHERE id = ?").get(second) as { improves_id: number; improvement_kind: string };
    expect(link.improves_id).toBeTruthy();
    expect(link.improvement_kind).toBe("supersession");
  });

  it("refuses a point in the past and a deadline that gives neither time nor interval", () => {
    expect(() => fx.store.setDeadline({ nodeKey: "route", dueAt: "2001-01-01T00:00:00Z", reason: "", author: "agent" })).toThrow(/future/);
    expect(() => fx.store.setDeadline({ nodeKey: "route", reason: "", author: "agent" } as never)).toThrow(/due_at or interval/);
  });

  it("near and passed alerts are written once each", () => {
    const due = new Date(Date.now() + 5 * 60_000).toISOString();
    fx.store.setDeadline({ nodeKey: "route", dueAt: due, reason: "soon", author: "agent" });
    expect(fx.store.checkDeadlines(new Date())).toEqual({ near: 1, passed: 0 });
    expect(fx.store.checkDeadlines(new Date())).toEqual({ near: 0, passed: 0 });
    const later = new Date(Date.parse(due) + 1000);
    expect(fx.store.checkDeadlines(later)).toEqual({ near: 0, passed: 1 });
    expect(fx.store.checkDeadlines(later)).toEqual({ near: 0, passed: 0 });
    const kinds = (fx.db.prepare("SELECT kind FROM notification WHERE kind LIKE 'deadline_%' ORDER BY id").all() as { kind: string }[]).map((r) => r.kind);
    expect(kinds).toEqual(["deadline_set", "deadline_near", "deadline_passed"]);
  });
});



describe("search, presence and visits", () => {
  it("search is parameterised: quotes and SQL in the query do not break or leak", () => {
    seedBasics();
    expect(() => fx.store.search(`"; DROP TABLE project; --`)).not.toThrow();
    expect(() => fx.store.search(`' OR 1=1 --`)).not.toThrow();
    const hits = fx.store.search("courier");
    expect(hits.some((h) => h.kind === "node" && h.body.includes("Assign courier"))).toBe(true);
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM project").get() as { n: number }).n).toBe(1);
  });

  it("presence shows the agent after its tool calls and 'changed since last visit' clears on mark seen", () => {
    seedBasics();
    fx.store.heartbeat("agent", "claude-session");
    const before = overview(fx.db, fx.store.projectId);
    expect(before.presence.some((p) => p.role === "agent" && p.label === "claude-session")).toBe(true);
    expect(before.changedSinceVisit).toBeGreaterThan(0);
    fx.store.markSeen();
    expect(overview(fx.db, fx.store.projectId).changedSinceVisit).toBe(0);
  });
});



describe("the activity log can be cleaned", () => {
  beforeEach(() => seedBasics());

  it("clears every non-decision notification and keeps decision ones", () => {
    fx.store.makeDecision({ key: "d1", text: "t", why: "w", nodeKeys: ["assign"] });
    fx.store.upsertNode({ graphKey: "dispatch", key: "route", title: "Route", description: "", state: "pending", tags: [] }); withTask(fx.store, "route"); fx.store.upsertNode({ graphKey: "dispatch", key: "route", title: "Route", description: "", state: "active", tags: [] });
    const before = fx.db.prepare("SELECT kind FROM notification").all() as { kind: string }[];
    expect(before.some((n) => n.kind === "node_state")).toBe(true);
    const cleared = fx.store.clearNonDecisionNotifications();
    expect(cleared).toBeGreaterThan(0);
    const after = (fx.db.prepare("SELECT kind FROM notification").all() as { kind: string }[]).map((n) => n.kind);
    expect(after).toContain("decision_made");
    expect(after.every((k) => (Store.DECISION_KINDS as readonly string[]).includes(k))).toBe(true);
  });

  it("deletes selected notifications only, and decisions stay append-only", () => {
    fx.store.makeDecision({ key: "d2", text: "t", why: "w", nodeKeys: ["assign"] });
    const ids = (fx.db.prepare("SELECT id FROM notification ORDER BY id").all() as { id: number }[]).map((r) => r.id);
    expect(fx.store.deleteNotifications([ids[0]!])).toBe(1);
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM notification").get() as { n: number }).n).toBe(ids.length - 1);
    expect(() => fx.db.prepare("DELETE FROM decision").run()).toThrow(/append-only/);
  });

  it("tells the agent when a decision notice is deleted, and stays quiet for status logs", () => {
    fx.store.upsertNode({ graphKey: "dispatch", key: "route", title: "Route", description: "", state: "pending", tags: [] }); withTask(fx.store, "route"); fx.store.upsertNode({ graphKey: "dispatch", key: "route", title: "Route", description: "", state: "active", tags: [] });
    expect(fx.store.clearNonDecisionNotifications()).toBeGreaterThan(0);
    expect(fx.store.pendingHumanActions().filter((a) => a.kind === "log_deleted")).toHaveLength(0);
    fx.store.makeDecision({ key: "d3", text: "t", why: "w", nodeKeys: ["assign"] });
    const id = (fx.db.prepare("SELECT id FROM notification WHERE kind = 'decision_made'").get() as { id: number }).id;
    expect(fx.store.deleteNotifications([id])).toBe(1);
    const acts = fx.store.pendingHumanActions().filter((a) => a.kind === "log_deleted");
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ subject: "activity:deleted-decision-notices" });
    expect(JSON.stringify(acts[0])).toContain("d3");
    const line = inbox().find((l) => l.kind === "log_deleted");
    expect(line).toMatchObject({ subject: "decision:d3" });
    expect(line.detail.notices[0]).toMatchObject({ kind: "decision_made", decision: "d3" });
    fx.store.ackHumanAction(acts[0]!.id);
    expect(fx.store.pendingHumanActions().filter((a) => a.kind === "log_deleted")).toHaveLength(0);
  });
  it("sends a prompt on Replay, and a deleted prompt goes to the trash without reaching the agent", () => {
    fx.store.upsertPrompt({ key: "p1", title: "One", text: "remind me" });
    const id = fx.store.sendPrompt("p1");
    expect(fx.store.pendingHumanActions().find((a) => a.id === id)).toMatchObject({ kind: "prompt", subject: "prompt:p1", comment: "remind me" });
    fx.store.ackHumanAction(id);
    const before = inbox().length;
    fx.store.setPromptDeleted("p1", true);
    expect(inbox().length).toBe(before);
    expect(fx.store.pendingHumanActions()).toHaveLength(0);
    expect(fx.store.prompts()).toHaveLength(0);
    expect(fx.store.deletedPrompts().map((p) => p.key)).toEqual(["p1"]);
    expect(() => fx.store.sendPrompt("p1")).toThrow();
    fx.store.upsertPrompt({ key: "p1", title: "One", text: "refined" });
    expect(fx.store.prompts()).toHaveLength(0);
    fx.store.setPromptDeleted("p1", false);
    expect(fx.store.prompts()[0]).toMatchObject({ key: "p1", text: "refined" });
  });

  it("saves the human's edit as the prompt text without sending it, and refuses empty, unknown or deleted prompts", () => {
    fx.store.upsertPrompt({ key: "p2", title: "Two", text: "first" });
    const lines = () => (fs.existsSync(path.join(fx.dir, "inbox.jsonl")) ? inbox().length : 0);
    const before = lines();
    fx.store.savePromptText("p2", "  edited by the human  ");
    expect(fx.store.prompts().find((p) => p.key === "p2")).toMatchObject({ text: "edited by the human" });
    expect(lines()).toBe(before);
    expect(fx.store.pendingHumanActions()).toHaveLength(0);
    expect(() => fx.store.savePromptText("p2", "   ")).toThrow(/empty/);
    expect(() => fx.store.savePromptText("nope", "x")).toThrow(/unknown/);
    fx.store.setPromptDeleted("p2", true);
    expect(() => fx.store.savePromptText("p2", "x")).toThrow(/unknown/);
    fx.store.setPromptDeleted("p2", false);
    const id = fx.store.sendPrompt("p2");
    expect(fx.store.pendingHumanActions().find((a) => a.id === id)).toMatchObject({ comment: "edited by the human" });
  });
});

describe("sheets", () => {
  it("a sheet holds its graphs, its percent is the build formula over them, and an empty sheet covers every graph", () => {
    seedBasics();
    const s = fx.store;
    s.addEvidence({ nodeKey: "assign", itemKey: "tests", kind: "test", pointer: "t", result: "pass", note: "" });
    s.addEvidence({ nodeKey: "assign", itemKey: "docs", kind: "document", pointer: "d", result: "pass", note: "" });
    s.upsertSheet({ key: "ship", title: "Ship first", ordinal: 0, addGraphs: ["dispatch"], removeGraphs: [] });
    s.upsertSheet({ key: "all", title: "Everything", ordinal: 1, addGraphs: [], removeGraphs: [] });
    const pct = (k: string) => (fx.db.prepare("SELECT sp.percent FROM v_sheet_progress sp JOIN sheet x ON x.id = sp.sheet_id WHERE x.key = ?").get(k) as { percent: number }).percent;
    const build = overview(fx.db, s.projectId).build;   // empty Plan items never weigh
    expect(pct("ship")).toBe(50); // dispatch: assign 100, route 0
    expect(pct("all")).toBe(build); // no members = the whole build
    expect(build).toBe(10); // dispatch moved to the sheet's default (weight 10, 50%); billing stays in "money" (40, 0%)
    s.upsertSheet({ key: "ship", title: "Ship first", addGraphs: ["billing"], removeGraphs: ["dispatch"] }); // swap the members
    expect(pct("ship")).toBe(0);
    expect(overview(fx.db, s.projectId).sheets.map((x: any) => [x.key, x.graphs])).toEqual([["ship", ["billing"]], ["all", []]]);
    expect(() => s.upsertSheet({ key: "bad", title: "x", addGraphs: ["nope"], removeGraphs: [] })).toThrow(/work graph "nope"/);
  });
  it("an Optional node leaves the build and sheet percent, and counts again when released", () => {
    seedBasics();
    const s = fx.store;
    s.addEvidence({ nodeKey: "assign", itemKey: "tests", kind: "test", pointer: "t", result: "pass", note: "" });
    s.addEvidence({ nodeKey: "assign", itemKey: "docs", kind: "document", pointer: "d", result: "pass", note: "" });
    const build = () => (fx.db.prepare("SELECT percent FROM v_build_progress").get() as { percent: number }).percent;
    expect(build()).toBe(30);
    s.setOptional("route", true, "later");
    s.setOptional("invoice", true, "later");
    expect(build()).toBe(100); // money has no counted node left, so it leaves the weighted sum
    s.setOptional("route", false, "back");
    expect(build()).toBe(50);
  });
});

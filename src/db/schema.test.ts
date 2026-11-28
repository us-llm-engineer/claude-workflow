// Every constraint has a test: one valid row that passes, and one row per key, check and trigger that must be rejected.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rawDb } from "../test-helpers.js";

type Db = import("better-sqlite3").Database;
let ctx: ReturnType<typeof rawDb>;
let db: Db;

// Base rows used by most cases: project 1, repo, tags, a graph with two nodes, a checklist item.
function base(): void {
  db.exec(`
    INSERT INTO project (id, slug, title, uuid) VALUES (1, 'pizza', 'Pizza', '00000000-0000-4000-8000-000000000001');
    INSERT INTO project (id, slug, title, uuid) VALUES (2, 'other', 'Other', '00000000-0000-4000-8000-000000000002');
    UPDATE project SET strict_edges = 0;
    INSERT INTO repo (id, project_id, name, path) VALUES (1, 1, 'app', '/home/u/app');
    INSERT INTO system_tag (id, project_id, name, kind) VALUES (1, 1, 'storefront', 'subsystem');
    INSERT INTO work_graph (id, project_id, key, title) VALUES (1, 1, 'dispatch', 'Dispatch');
    INSERT INTO work_graph (id, project_id, key, title) VALUES (2, 1, 'billing', 'Billing');
    INSERT INTO work_graph (id, project_id, key, title) VALUES (3, 2, 'other-graph', 'Other graph');
    INSERT INTO work_node (id, project_id, graph_id, key, title, state) VALUES (1, 1, 1, 'assign', 'Assign courier', 'active');
    INSERT INTO work_node (id, project_id, graph_id, key, title, state) VALUES (2, 1, 1, 'route', 'Route', 'pending');
    INSERT INTO work_node (id, project_id, graph_id, key, title, state) VALUES (3, 1, 2, 'invoice', 'Invoice', 'pending');
    INSERT INTO work_node (id, project_id, graph_id, key, title, state) VALUES (4, 2, 3, 'foreign', 'Foreign', 'pending');
    INSERT INTO checklist_item (id, project_id, node_id, key, title) VALUES (1, 1, 1, 'tests', 'Tests pass');
    INSERT INTO evidence (id, project_id, checklist_item_id, kind, pointer, result) VALUES (1, 1, 1, 'ci_job', 'job-1', 'pass');
  `);
}

const expectReject = (sql: string) => expect(() => db.exec(sql)).toThrow();
const expectPass = (sql: string) => expect(() => db.exec(sql)).not.toThrow();

beforeEach(() => {
  ctx = rawDb("schema");
  db = ctx.db;
  db.pragma("foreign_keys = ON");
  base();
});
afterEach(() => ctx.cleanup());

describe("migrations", () => {
  it("sets user_version to the latest migration", () => {
    expect(db.pragma("user_version", { simple: true })).toBe(1);
  });
  it("has foreign keys on for this connection", () => {
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  });
});

describe("valid rows pass", () => {
  it("accepts a well-formed node, edge, evidence chain and decision", () => {
    expectPass("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 1, 2)");
    expectPass("INSERT INTO evidence (project_id, checklist_item_id, kind, pointer, result) VALUES (1, 1, 'commit', 'abcdef1', 'pass')");
    expectPass("INSERT INTO decision (project_id, key, text, why) VALUES (1, 'use-distance', 'Use distance', 'It is simpler')");
    expectPass("INSERT INTO decision_scope (decision_id, node_id, project_id) VALUES (1, 1, 1)");
    expectPass("INSERT INTO decision_event (project_id, decision_id, kind, author) VALUES (1, 1, 'made', 'agent')");
  });
});

describe("keys and uniqueness", () => {
  it("rejects a duplicate project slug", () => expectReject("INSERT INTO project (slug, title, uuid) VALUES ('pizza', 'Again', '00000000-0000-4000-8000-000000000001')"));
  it("rejects a bad slug by CHECK", () => expectReject("INSERT INTO project (slug, title, uuid) VALUES ('Bad Slug', 'x', '00000000-0000-4000-8000-000000000008')"));
  it("rejects a duplicate repo name in one project", () => expectReject("INSERT INTO repo (project_id, name, path) VALUES (1, 'app', '/elsewhere')"));
  it("rejects a duplicate repo path in one project", () => expectReject("INSERT INTO repo (project_id, name, path) VALUES (1, 'app2', '/home/u/app')"));
  it("rejects a relative repo path by CHECK", () => expectReject("INSERT INTO repo (project_id, name, path) VALUES (1, 'rel', 'relative/path')"));
  it("rejects a duplicate system tag", () => expectReject("INSERT INTO system_tag (project_id, name, kind) VALUES (1, 'storefront', 'client')"));
  it("rejects a tag kind outside the list", () => expectReject("INSERT INTO system_tag (project_id, name, kind) VALUES (1, 'x', 'vendor')"));
  it("rejects a plan item weight of zero", () => expectReject("INSERT INTO plan_item (project_id, key, title, weight, ordinal) VALUES (1, 'p', 'P', 0, 0)"));
  it("rejects a duplicate plan item key", () => {
    db.exec("INSERT INTO plan_item (project_id, key, title, weight, ordinal) VALUES (1, 'p', 'P', 5, 0)");
    expectReject("INSERT INTO plan_item (project_id, key, title, weight, ordinal) VALUES (1, 'p', 'Q', 5, 1)");
  });
  it("rejects a duplicate graph key in one project", () => expectReject("INSERT INTO work_graph (project_id, key, title) VALUES (1, 'dispatch', 'Again')"));
  it("rejects a duplicate node key in one project", () => expectReject("INSERT INTO work_node (project_id, graph_id, key, title) VALUES (1, 1, 'route', 'Again')"));
  it("rejects a node state outside the enumeration", () => expectReject("INSERT INTO work_node (project_id, graph_id, key, title, state) VALUES (1, 1, 'z', 'Z', 'finished')"));
  it("rejects a duplicate checklist item on one node", () => expectReject("INSERT INTO checklist_item (project_id, node_id, key, title) VALUES (1, 1, 'tests', 'Again')"));
  it("rejects a decision key that repeats at the root of its chain", () => {
    db.exec("INSERT INTO decision (project_id, key, text, why) VALUES (1, 'k', 'T', 'W')");
    expectReject("INSERT INTO decision (project_id, key, text, why) VALUES (1, 'k', 'T2', 'W2')");
  });
  it("rejects a duplicate open decision key", () => {
    db.exec("INSERT INTO open_decision (project_id, key, question) VALUES (1, 'sms', 'Which SMS?')");
    expectReject("INSERT INTO open_decision (project_id, key, question) VALUES (1, 'sms', 'Again?')");
  });
  it("rejects a duplicate option label on one question", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question) VALUES (1, 1, 'sms', 'Which?')");
    db.exec("INSERT INTO open_decision_option (project_id, open_decision_id, ordinal, label) VALUES (1, 1, 1, 'A')");
    expectReject("INSERT INTO open_decision_option (project_id, open_decision_id, ordinal, label) VALUES (1, 1, 2, 'A')");
  });
  it("rejects a second reply to one open question", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question) VALUES (1, 1, 'sms', 'Which?')");
    db.exec("INSERT INTO decision_reply (id, project_id, open_decision_id, other_text) VALUES (1, 1, 1, 'mine')");
    expectReject("INSERT INTO decision_reply (project_id, open_decision_id, other_text) VALUES (1, 1, 'again')");
  });
  it("rejects a duplicate node tag", () => {
    db.exec("INSERT INTO node_tag (node_id, system_tag_id, project_id) VALUES (1, 1, 1)");
    expectReject("INSERT INTO node_tag (node_id, system_tag_id, project_id) VALUES (1, 1, 1)");
  });
  it("rejects a duplicate plan-item-to-graph pair", () => {
    db.exec("INSERT INTO plan_item (id, project_id, key, title, weight, ordinal) VALUES (1, 1, 'p', 'P', 5, 0)");
    db.exec("INSERT INTO plan_item_graph (plan_item_id, work_graph_id, project_id) VALUES (1, 1, 1)");
    expectReject("INSERT INTO plan_item_graph (plan_item_id, work_graph_id, project_id) VALUES (1, 1, 1)");
  });
  it("rejects a second human action for the same decision event", () => {
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    db.exec("INSERT INTO decision_event (id, project_id, decision_id, kind, author) VALUES (1, 1, 1, 'paused', 'human')");
    db.exec("INSERT INTO human_action (project_id, kind, decision_event_id) VALUES (1, 'pause', 1)");
    expectReject("INSERT INTO human_action (project_id, kind, decision_event_id) VALUES (1, 'pause', 1)");
  });
  it("rejects a duplicate presence row", () => {
    db.exec("INSERT INTO presence (project_id, role, label, last_seen_at) VALUES (1, 'agent', 'a', '2026-01-01T00:00:00Z')");
    expectReject("INSERT INTO presence (project_id, role, label, last_seen_at) VALUES (1, 'agent', 'a', '2026-01-01T00:00:00Z')");
  });
  it("rejects a duplicate deadline alert level for one deadline", () => {
    db.exec("INSERT INTO deadline (id, project_id, node_id, kind, due_at, set_at, author) VALUES (1, 1, 1, 'point', '2030-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent')");
    db.exec("INSERT INTO deadline_alert (project_id, deadline_id, level) VALUES (1, 1, 'near')");
    expectReject("INSERT INTO deadline_alert (project_id, deadline_id, level) VALUES (1, 1, 'near')");
  });
});

describe("enumerations and CHECK rules", () => {
  it("rejects an evidence result other than pass or fail", () => expectReject("INSERT INTO evidence (project_id, checklist_item_id, kind, pointer, result) VALUES (1, 1, 'ci_job', 'j', 'maybe')"));
  it("rejects an evidence kind outside the list", () => expectReject("INSERT INTO evidence (project_id, checklist_item_id, kind, pointer, result) VALUES (1, 1, 'vibes', 'j', 'pass')"));
  it("rejects a commit evidence pointer that is not hex", () => expectReject("INSERT INTO evidence (project_id, checklist_item_id, kind, pointer, result) VALUES (1, 1, 'commit', 'XYZ1234', 'pass')"));
  it("rejects a blocker kind outside the list", () => expectReject("INSERT INTO blocker (project_id, node_id, kind, reason) VALUES (1, 1, 'weather', 'rain')"));
  it("rejects a node blocker without a blocking node", () => expectReject("INSERT INTO blocker (project_id, node_id, kind, reason) VALUES (1, 1, 'node', 'waiting')"));
  it("rejects a blocker that blocks itself", () => expectReject("INSERT INTO blocker (project_id, node_id, kind, reason, blocking_node_id) VALUES (1, 1, 'node', 'x', 1)"));
  it("rejects a blocker with an empty reason", () => expectReject("INSERT INTO blocker (project_id, node_id, kind, reason) VALUES (1, 1, 'human', '   ')"));
  it("rejects a decision event kind outside the list", () => {
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    expectReject("INSERT INTO decision_event (project_id, decision_id, kind, author) VALUES (1, 1, 'deleted', 'agent')");
  });
  it("rejects an agent deciding to pause (only humans pause)", () => {
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    expectReject("INSERT INTO decision_event (project_id, decision_id, kind, author) VALUES (1, 1, 'paused', 'agent')");
  });
  it("rejects a human making a decision", () => {
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    expectReject("INSERT INTO decision_event (project_id, decision_id, kind, author) VALUES (1, 1, 'made', 'human')");
  });
  it("rejects a comment with no target", () => expectReject("INSERT INTO comment (project_id, author, body) VALUES (1, 'agent', 'x')"));
  it("rejects a comment with two targets", () => {
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    expectReject("INSERT INTO comment (project_id, node_id, decision_id, author, body) VALUES (1, 1, 1, 'agent', 'x')");
  });
  it("rejects a deadline kind outside the list", () => expectReject("INSERT INTO deadline (project_id, node_id, kind, due_at, set_at, author) VALUES (1, 1, 'soon', '2030-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent')"));
  it("rejects an interval deadline without its length", () => expectReject("INSERT INTO deadline (project_id, node_id, kind, due_at, set_at, author) VALUES (1, 1, 'interval', '2030-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent')"));
  it("rejects a point deadline that is due before it was set", () => expectReject("INSERT INTO deadline (project_id, node_id, kind, due_at, set_at, author) VALUES (1, 1, 'point', '2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent')"));
  it("rejects an interval whose due time does not match its length", () =>
    expectReject("INSERT INTO deadline (project_id, node_id, kind, due_at, interval_minutes, set_at, author) VALUES (1, 1, 'interval', '2026-01-01T06:00:00.000Z', 60, '2026-01-01T00:00:00.000Z', 'agent')"));
  it("accepts an interval whose due time matches its length", () =>
    expectPass("INSERT INTO deadline (project_id, node_id, kind, due_at, interval_minutes, set_at, author) VALUES (1, 1, 'interval', '2026-01-01T01:00:00.000Z', 60, '2026-01-01T00:00:00.000Z', 'agent')"));
  it("rejects a deadline improvement link without its kind", () => {
    db.exec("INSERT INTO deadline (id, project_id, node_id, kind, due_at, set_at, author) VALUES (1, 1, 1, 'point', '2030-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent')");
    expectReject("INSERT INTO deadline (project_id, node_id, kind, due_at, set_at, author, improves_id) VALUES (1, 1, 'point', '2031-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent', 1)");
  });
  it("rejects a Build plan weight above 100", () => expectReject("INSERT INTO plan_item (project_id, key, title, weight, ordinal) VALUES (1, 'big', 'Big', 101, 0)"));
  it("rejects an open decision option ordinal below 1", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question) VALUES (1, 1, 'q', 'Q?')");
    expectReject("INSERT INTO open_decision_option (project_id, open_decision_id, ordinal, label) VALUES (1, 1, 0, 'A')");
  });
  it("rejects a project open-decision limit above 20", () => expectReject("UPDATE project SET open_decision_limit = 21 WHERE id = 1"));
  it("rejects a non-boolean multi-select flag", () => expectReject("INSERT INTO open_decision (project_id, key, question, multi_select) VALUES (1, 'q2', 'Q?', 2)"));
});

describe("composite foreign keys (references that must agree)", () => {
  it("rejects an edge between nodes of two different graphs", () => expectReject("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 1, 3)"));
  it("rejects an edge that names a node of another project", () => expectReject("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (3, 4, 4)"));
  it("rejects a node whose graph belongs to another project", () => expectReject("INSERT INTO work_node (project_id, graph_id, key, title) VALUES (1, 3, 'x', 'X')"));
  it("rejects a checklist item in another project's node", () => expectReject("INSERT INTO checklist_item (project_id, node_id, key, title) VALUES (1, 4, 'y', 'Y')"));
  it("rejects a plan item pointing at a graph of another project", () => {
    db.exec("INSERT INTO plan_item (id, project_id, key, title, weight, ordinal) VALUES (1, 1, 'p', 'P', 5, 0)");
    expectReject("INSERT INTO plan_item_graph (plan_item_id, work_graph_id, project_id) VALUES (1, 3, 1)");
  });
  it("rejects a decision scope that names a node of another project", () => {
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    expectReject("INSERT INTO decision_scope (decision_id, node_id, project_id) VALUES (1, 4, 1)");
  });
  it("rejects a reply option that belongs to another question", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question, multi_select) VALUES (1, 1, 'q1', 'Q1?', 1)");
    db.exec("INSERT INTO open_decision (id, project_id, key, question) VALUES (2, 1, 'q2', 'Q2?')");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (10, 1, 2, 1, 'A')");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (11, 1, 2, 2, 'B')");
    db.exec("INSERT INTO decision_reply (id, project_id, open_decision_id) VALUES (1, 1, 1)");
    expectReject("INSERT INTO decision_reply_option (reply_id, open_decision_id, option_id) VALUES (1, 1, 10)");
  });
  it("rejects a recommended option that belongs to another question", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question) VALUES (1, 1, 'q1', 'Q1?')");
    db.exec("INSERT INTO open_decision (id, project_id, key, question) VALUES (2, 1, 'q2', 'Q2?')");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (10, 1, 2, 1, 'A')");
    expectReject("UPDATE open_decision SET recommended_option_id = 10 WHERE id = 1");
  });
});

describe("triggers: append-only history", () => {
  beforeEach(() => {
    db.exec("INSERT INTO comment (id, project_id, node_id, author, body) VALUES (1, 1, 1, 'agent', 'hello')");
    db.exec("INSERT INTO decision (id, project_id, key, text, why) VALUES (1, 1, 'd', 'T', 'W')");
    db.exec("INSERT INTO decision_event (id, project_id, decision_id, kind, author) VALUES (1, 1, 1, 'made', 'agent')");
    db.exec("INSERT INTO deadline (id, project_id, node_id, kind, due_at, set_at, author) VALUES (1, 1, 1, 'point', '2030-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent')");
    db.exec("INSERT INTO human_action (id, project_id, kind, deadline_id) VALUES (1, 1, 'deadline', 1)");
    db.exec("INSERT INTO notification (id, project_id, kind, message) VALUES (1, 1, 'node_state', 'x')");
    db.exec("INSERT INTO blocker (id, project_id, node_id, kind, reason) VALUES (1, 1, 1, 'human', 'need key')");
  });
  it("evidence cannot be updated", () => expectReject("UPDATE evidence SET result = 'fail' WHERE id = 1"));
  it("comments cannot be updated", () => expectReject("UPDATE comment SET body = 'edited' WHERE id = 1"));
  it("comments cannot be deleted", () => expectReject("DELETE FROM comment WHERE id = 1"));
  it("decision events cannot be updated", () => expectReject("UPDATE decision_event SET comment = 'x' WHERE id = 1"));
  it("decision events cannot be deleted", () => expectReject("DELETE FROM decision_event WHERE id = 1"));
  it("a decision cannot be changed in place", () => expectReject("UPDATE decision SET text = 'changed' WHERE id = 1"));
  it("a decision cannot be deleted", () => expectReject("DELETE FROM decision WHERE id = 1"));
  it("a deadline cannot be changed in place", () => expectReject("UPDATE deadline SET due_at = '2031-01-01T00:00:00.000Z' WHERE id = 1"));
  it("notifications cannot be edited", () => expectReject("UPDATE notification SET message = 'x' WHERE id = 1"));
  it("a blocker cannot be deleted", () => expectReject("DELETE FROM blocker WHERE id = 1"));
  it("a blocker reason cannot be rewritten, only closed once", () => {
    expectReject("UPDATE blocker SET reason = 'changed' WHERE id = 1");
    expectPass("UPDATE blocker SET closed_at = '2099-01-02T00:00:00.000Z' WHERE id = 1");
    expectReject("UPDATE blocker SET closed_at = '2099-01-03T00:00:00.000Z' WHERE id = 1");
  });
  it("a human action can be acknowledged once and nothing else changes", () => {
    expectReject("UPDATE human_action SET kind = 'reject' WHERE id = 1");
    expectPass("UPDATE human_action SET acked_at = '2099-01-02T00:00:00.000Z' WHERE id = 1");
    expectReject("UPDATE human_action SET acked_at = '2099-01-03T00:00:00.000Z' WHERE id = 1");
  });
  it("a human action cannot be deleted", () => expectReject("DELETE FROM human_action WHERE id = 1"));
});

describe("triggers: state and structure rules", () => {
  it("a node cannot become done without passing evidence", () => expectReject("UPDATE work_node SET state = 'done' WHERE id = 2"));
  it("a node can become done when it has evidence and every item is evidenced", () => expectPass("UPDATE work_node SET state = 'done' WHERE id = 1"));
  it("a node with an unevidenced checklist item cannot be done", () => {
    db.exec("INSERT INTO checklist_item (project_id, node_id, key, title) VALUES (1, 1, 'docs', 'Docs written')");
    expectReject("UPDATE work_node SET state = 'done' WHERE id = 1");
  });
  it("a new node may start as done (the born-done rule was dropped by migration 049, )", () => expectPass("INSERT INTO work_node (project_id, graph_id, key, title, state) VALUES (1, 1, 'born-done', 'B', 'done')"));
  it("an edge that closes a cycle is refused", () => {
    db.exec("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 1, 2)");
    expectReject("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 2, 1)");
  });
  it("a longer cycle through three nodes is refused", () => {
    db.exec("INSERT INTO work_node (id, project_id, graph_id, key, title) VALUES (5, 1, 1, 'third', 'Third')");
    db.exec("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 1, 2)");
    db.exec("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 2, 5)");
    expectReject("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 5, 1)");
  });
  it("a self-edge is refused by CHECK", () => expectReject("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (1, 1, 1)"));
  it("there is no cap on open questions: the old per-project limit no longer refuses", () => {
    db.exec("UPDATE project SET open_decision_limit = 1 WHERE id = 1");
    for (let i = 0; i < 8; i++) expectPass(`INSERT INTO open_decision (project_id, key, question) VALUES (1, 'q${i}', 'Q${i}?')`);
  });
  it("a single-choice question takes only one option", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question, multi_select) VALUES (1, 1, 'q', 'Q?', 0)");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (1, 1, 1, 1, 'A')");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (2, 1, 1, 2, 'B')");
    db.exec("INSERT INTO decision_reply (id, project_id, open_decision_id) VALUES (1, 1, 1)");
    db.exec("INSERT INTO decision_reply_option (reply_id, open_decision_id, option_id) VALUES (1, 1, 1)");
    expectReject("INSERT INTO decision_reply_option (reply_id, open_decision_id, option_id) VALUES (1, 1, 2)");
  });
  it("a multi-choice question takes several options", () => {
    db.exec("INSERT INTO open_decision (id, project_id, key, question, multi_select) VALUES (1, 1, 'q', 'Q?', 1)");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (1, 1, 1, 1, 'A')");
    db.exec("INSERT INTO open_decision_option (id, project_id, open_decision_id, ordinal, label) VALUES (2, 1, 1, 2, 'B')");
    db.exec("INSERT INTO decision_reply (id, project_id, open_decision_id) VALUES (1, 1, 1)");
    db.exec("INSERT INTO decision_reply_option (reply_id, open_decision_id, option_id) VALUES (1, 1, 1)");
    expectPass("INSERT INTO decision_reply_option (reply_id, open_decision_id, option_id) VALUES (1, 1, 2)");
  });
  it("a search index entry can be written", () => expectPass("INSERT INTO search_index (kind, ref_id, body) VALUES ('node', '1', 'Assign courier')"));
});

describe("cloud agents in GCP never touch the database", () => {
  it("refuses a session-host session and the VM disk, and nothing about the host machine", async () => {
    const { cloudAgentReason } = await import("./database.js");
    expect(cloudAgentReason("/home/u/p/project.db", { CGCP_AGENTD_PORT: "18021" })).toMatch(/CGCP_AGENTD_PORT/);
    expect(cloudAgentReason("/mnt/cgcp/home/u/p/project.db", {})).toMatch(/VM disk/);
    expect(cloudAgentReason("/home/u/p/project.db", { HOME: "/home/u" })).toBeNull();
  });
  it("deploys anywhere: the database module never reads the machine's hardware identity (a Google Compute Engine VM, or a container on one, is fine)", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("./database.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\/sys\/class\/dmi|product_name|sys_vendor/);
    const { cloudAgentReason } = await import("./database.js");
    expect(cloudAgentReason("/srv/ci/p/project.db", { GOOGLE_CLOUD_PROJECT: "x", HOME: "/home/runner" })).toBeNull();
  });
});

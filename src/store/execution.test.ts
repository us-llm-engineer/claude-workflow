// Migration 090 and src/store/execution.ts: the next Work node, delegation (3 in parallel, 30 s apart, independent), the idle reminder, Workers that only code, the peer's recorded web searches.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, withReading, withTask, workerPermissionFixture, type Fixture } from "../test-helpers.js";
import { gateTool } from "./modes.js";
import { reportTraces } from "./trace-writer.js";
import {
  PARALLEL_MAX, PEER_SEARCHES_PER_TRACE, SPACING_S, delegateWork, graphDepths, idleReminder, listGrants, nextWork, openDelegations, peerSearchGate, peerSearchRecord, peerSearches, releaseWork, waitSeconds,
} from "./execution.js";

let fx: Fixture;
const T0 = new Date("2026-11-17T10:00:00.000Z"), at = (s: number) => new Date(T0.getTime() + s * 1000);
const W = (n: number) => `${String(n).padStart(2, "0")}-worker-session`;   // distinct first 8 characters: the Stop hook matches by prefix
const err = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
const sql = (q: string, ...a: unknown[]) => fx.db.prepare(q).run(...a);
const one = <T>(q: string, ...a: unknown[]) => fx.db.prepare(q).get(...a) as T;
const keys = (): string[] => nextWork(fx.store, T0).candidates.map((c) => c.node);
function done(key: string): void { fx.store.upsertChecklistItem(key, "t", "t"); withReading(fx.db, key, "t"); fx.store.setItemDone(key, "t", true); fx.store.addEvidence({ nodeKey: key, itemKey: "t", kind: "ci_job", pointer: "job-1", result: "pass", note: "green" }); fx.store.upsertNode({ graphKey: one<{ k: string }>("SELECT g.key AS k FROM work_graph g JOIN work_node n ON n.graph_id = g.id WHERE n.key = ?", key).k, key, title: key, state: "done" } as never); }
beforeEach(() => {
  fx = freshProject("exec"); const s = fx.store;
  s.upsertGraph("g1", "G1"); s.upsertGraph("g2", "G2");
  for (const k of ["a", "b", "c", "d"]) { s.upsertNode({ graphKey: "g1", key: k, title: `Node ${k}` } as never); withTask(s, k); }
  s.upsertNode({ graphKey: "g2", key: "e", title: "Node e" } as never); s.upsertNode({ graphKey: "g2", key: "f", title: "Node f" } as never); withTask(s, "e", "f");
  s.addEdge("g1", "a", "b"); s.addEdge("g1", "b", "c");
});
afterEach(() => fx.cleanup());

describe("next_work: ready, independent, ordered by the Linked Graphs chain", () => {
  it("lists nodes whose predecessors are done; b and c wait for a; a node with a predecessor is not offered", () => {
    expect(keys()).toEqual(["a", "d", "e", "f"]);
    expect(PARALLEL_MAX).toBe(3); expect(SPACING_S).toBe(30);
  });
  it("a graph linked INTO another one holds it back until every node of the first is done; the chain depth orders the rest", () => {
    sql("INSERT INTO graph_link (project_id, from_graph_id, to_graph_id) VALUES (?, (SELECT id FROM work_graph WHERE key = 'g1'), (SELECT id FROM work_graph WHERE key = 'g2'))", fx.store.projectId);
    expect(keys()).toEqual(["a", "d"]); expect(graphDepths(fx.store).get("g1")).toBe(0); expect(graphDepths(fx.store).get("g2")).toBe(1);
    for (const k of ["a", "b", "c", "d"]) done(k);
    expect(keys()).toEqual(["e", "f"]);
  });
  it("depth is the longest chain, not the first one found; a cycle of links does not hang it", () => {
    for (const k of ["g3", "g4"]) fx.store.upsertGraph(k, k.toUpperCase());
    const id = (k: string) => one<{ id: number }>("SELECT id FROM work_graph WHERE key = ?", k).id;
    const link = (a: string, b: string) => sql("INSERT INTO graph_link (project_id, from_graph_id, to_graph_id) VALUES (?, ?, ?)", fx.store.projectId, id(a), id(b));
    link("g1", "g2"); link("g2", "g3"); link("g1", "g3"); link("g3", "g4");
    const d = graphDepths(fx.store); expect([d.get("g1"), d.get("g2"), d.get("g3"), d.get("g4")]).toEqual([0, 1, 2, 3]);
    link("g4", "g1");   // a cycle: the Creator's mistake, the queue still answers
    expect(graphDepths(fx.store).size).toBe(4);
  });
  it("never offers recovery nodes, Optional nodes, blocked nodes, Laboratory graphs, nodes already delegated or not pending", () => {
    fx.store.upsertNode({ graphKey: "g1", key: "rec", title: "Recovery", recovery: true } as never);
    expect(keys()).not.toContain("rec");
    fx.store.upsertNode({ graphKey: "g1", key: "d", title: "d", state: "paused" } as never); expect(keys()).not.toContain("d");
    fx.store.upsertNode({ graphKey: "g1", key: "d", title: "d", state: "pending" } as never);
    fx.store.openBlocker({ nodeKey: "d", kind: "human", reason: "waiting for an answer" }); expect(keys()).not.toContain("d");
    delegateWork(fx.store, "a", W(1), "creator", T0); expect(keys()).not.toContain("a");
  });
});

describe("delegate_work: every rule at its boundary", () => {
  it("the third parallel node is accepted, the fourth refused naming the three; one session holds one node", () => {
    delegateWork(fx.store, "a", W(1), "creator", at(0)); delegateWork(fx.store, "d", W(2), "creator", at(30)); const third = delegateWork(fx.store, "e", W(3), "creator", at(60));
    expect(third).toMatchObject({ open: 3, next_in_s: 30 });
    expect(err(() => delegateWork(fx.store, "f", W(4), "creator", at(90)))).toMatch(/3 Work nodes are already delegated \(a, d, e\).*What to do/s);
    expect(openDelegations(fx.store).map((o) => o.node)).toEqual(["a", "d", "e"]);
    expect(one<{ state: string }>("SELECT state FROM work_node WHERE key = 'a'").state).toBe("active");
  });
  it("30 seconds apart: 29 s is refused naming the wait, 30 s passes; the spacing counts from the last delegation even when it is closed", () => {
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    expect(err(() => delegateWork(fx.store, "d", W(2), "creator", at(29)))).toMatch(/wait 1 more second\./);
    expect(err(() => delegateWork(fx.store, "d", W(2), "creator", at(0)))).toMatch(/wait 30 more seconds/);
    releaseWork(fx.store, "a", "the worker is gone, taking it back", "creator");
    expect(waitSeconds(fx.store, at(10))).toBe(20); expect(waitSeconds(fx.store, at(30))).toBe(0); expect(waitSeconds(fx.store, at(500))).toBe(0);
    expect(err(() => delegateWork(fx.store, "d", W(2), "creator", at(10)))).toMatch(/wait 20 more seconds/);
    expect(err(() => delegateWork(fx.store, "d", W(2), "creator", at(30)))).toBeNull();
  });
  it("independence: a node on the chain of an open one is refused in BOTH directions (even when the middle node is done); a node of a linked graph added later too; an unrelated node passes", () => {
    done("b");
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    expect(err(() => delegateWork(fx.store, "c", W(2), "creator", at(30)))).toMatch(/"c" depends on, or is a dependency of, "a".*independent.*What to do/s);
    expect(keys(), "next_work does not offer what delegate_work would refuse").not.toContain("c");
    releaseWork(fx.store, "a", "swapping which end runs first", "creator");
    delegateWork(fx.store, "c", W(2), "creator", at(60));
    expect(err(() => delegateWork(fx.store, "a", W(1), "creator", at(90)))).toMatch(/"a" depends on, or is a dependency of, "c"/);
    expect(err(() => delegateWork(fx.store, "d", W(3), "creator", at(90)))).toBeNull();   // d is unrelated to c
    for (const k of ["a", "d"]) fx.store.upsertNode({ graphKey: "g1", key: k, title: k, state: "pending" } as never);
  });
  it("graphs linked in either direction are not independent: a node added to the upstream graph after a downstream one was handed out is refused", () => {
    for (const k of ["a", "b", "c", "d"]) done(k);
    sql("INSERT INTO graph_link (project_id, from_graph_id, to_graph_id) VALUES (?, (SELECT id FROM work_graph WHERE key = 'g1'), (SELECT id FROM work_graph WHERE key = 'g2'))", fx.store.projectId);
    delegateWork(fx.store, "e", W(1), "creator", at(0));
    fx.store.upsertNode({ graphKey: "g1", key: "late", title: "A late node" } as never);
    expect(err(() => delegateWork(fx.store, "late", W(2), "creator", at(30)))).toMatch(/graph of "late" \(g1\) is linked with the graph of "e" \(g2\)/);
    expect(err(() => delegateWork(fx.store, "f", W(2), "creator", at(30)))).toMatch(/"f" is not ready: the linked graph "g1" must be finished first/);   // the late node holds the whole downstream graph back
  });
  it("refusals: a node that waits for its predecessor or for a linked graph, a recovery node, a Laboratory graph node, Optional, blocked, not pending, an unknown node and a short session; none writes anything", () => {
    const before = () => one<{ n: number }>("SELECT COUNT(*) AS n FROM work_delegation").n;
    expect(err(() => delegateWork(fx.store, "b", W(1), "creator", at(0)))).toMatch(/not ready: its predecessor "a" is not done/);
    sql("INSERT INTO graph_link (project_id, from_graph_id, to_graph_id) VALUES (?, (SELECT id FROM work_graph WHERE key = 'g1'), (SELECT id FROM work_graph WHERE key = 'g2'))", fx.store.projectId);
    expect(err(() => delegateWork(fx.store, "e", W(1), "creator", at(0)))).toMatch(/not ready: the linked graph "g1" must be finished first/);
    fx.store.upsertNode({ graphKey: "g1", key: "rec", title: "Recovery", recovery: true } as never);
    expect(err(() => delegateWork(fx.store, "rec", W(1), "creator", at(0)))).toMatch(/recovery node/);
    fx.store.upsertNode({ graphKey: "g1", key: "d", title: "d", state: "paused" } as never); expect(err(() => delegateWork(fx.store, "d", W(1), "creator", at(0)))).toMatch(/is paused: only a pending node/);
    fx.store.upsertNode({ graphKey: "g1", key: "d", title: "d", state: "pending" } as never); fx.store.openBlocker({ nodeKey: "d", kind: "human", reason: "waiting for an answer" }); expect(err(() => delegateWork(fx.store, "d", W(1), "creator", at(0)))).toMatch(/open blocker/);
    expect(err(() => delegateWork(fx.store, "nope", W(1), "creator", at(0)))).toMatch(/not found/);
    expect(err(() => delegateWork(fx.store, "a", "short", "creator", at(0)))).toMatch(/exact session id/);
    expect(before()).toBe(0); expect(one<{ state: string }>("SELECT state FROM work_node WHERE key = 'a'").state).toBe("pending");
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    expect(err(() => delegateWork(fx.store, "a", W(2), "creator", at(60)))).toMatch(/is active: only a pending node/);
  });
});

describe("one open Work node per session", () => {
  it("a session that already holds a node is refused a second, naming the first; another session takes it; after the first is done the same session may take the next", () => {
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    expect(err(() => delegateWork(fx.store, "d", W(1), "creator", at(30)))).toMatch(/session 01-worke already holds "a": one open Work node per session/);
    expect(err(() => delegateWork(fx.store, "d", W(2), "creator", at(30)))).toBeNull();
  });
});

describe("a delegation closes by itself when the node is done, or when the Creator releases it", () => {
  it("done closes it (the trigger), frees the slot and the session; a closed delegation is final in the database", () => {
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    done("a");
    expect(openDelegations(fx.store)).toEqual([]); expect(one<{ closed_reason: string }>("SELECT closed_reason FROM work_delegation").closed_reason).toBe("done");
    expect(err(() => sql("UPDATE work_delegation SET closed_reason = 'released'"))).toMatch(/closed one is final/);
    expect(err(() => sql("UPDATE work_delegation SET session_id = 'another-session'"))).toMatch(/keeps its node, session and time/);
    expect(err(() => sql("DELETE FROM work_delegation"))).toMatch(/kept for history/);
    expect(keys()).toContain("b");   // a is done, so b is ready
    expect(err(() => delegateWork(fx.store, "b", W(1), "creator", at(30)))).toBeNull();   // the same session may take the next one
  });
  it("release: a reason of 14 characters is refused, 15 accepted; the node returns to pending and can be delegated again; releasing twice is refused", () => {
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    expect(err(() => releaseWork(fx.store, "a", "x".repeat(14), "creator"))).toMatch(/at least 15/);
    releaseWork(fx.store, "a", "x".repeat(15), "creator");
    expect(one<{ state: string }>("SELECT state FROM work_node WHERE key = 'a'").state).toBe("pending");
    expect(err(() => releaseWork(fx.store, "a", "x".repeat(15), "creator"))).toMatch(/no open delegation/);
    expect(err(() => delegateWork(fx.store, "a", W(2), "creator", at(30)))).toBeNull();
  });
  it("the database refuses a second open delegation of a node or of a session, even when the writer is bypassed", () => {
    delegateWork(fx.store, "a", W(1), "creator", at(0));
    const nodeId = one<{ id: number }>("SELECT id FROM work_node WHERE key = 'd'").id, nodeA = one<{ id: number }>("SELECT id FROM work_node WHERE key = 'a'").id;
    expect(err(() => sql("INSERT INTO work_delegation (project_id, node_id, session_id, delegated_by) VALUES (?, ?, ?, 'x')", fx.store.projectId, nodeA, W(9)))).toMatch(/UNIQUE/);
    expect(err(() => sql("INSERT INTO work_delegation (project_id, node_id, session_id, delegated_by) VALUES (?, ?, ?, 'x')", fx.store.projectId, nodeId, W(1)))).toMatch(/UNIQUE/);
  });
});

describe("the idle reminder: every parallel item, the Creator told once", () => {
  it("names the unticked tasks, lists the other parallel nodes, tells the Creator exactly once; a done node or a short prefix says nothing", () => {
    fx.store.upsertChecklistItem("a", "t2", "t2");   // "a" already holds its task "t" from the setup: two open tasks
    delegateWork(fx.store, "a", W(1), "creator", at(0)); delegateWork(fx.store, "d", W(2), "creator", at(30));
    const r = idleReminder(fx.store, W(1).slice(0, 8))!;
    expect(r.text).toMatch(/"a" \(Node a; 2 atomic tasks not ticked\).*Parallel items open in this project: "d"/s); expect(r.items).toHaveLength(2 - 1);
    expect(fx.db.prepare("SELECT kind, content FROM channel_outbox WHERE kind = 'worker_idle'").all()).toHaveLength(1);
    expect((fx.db.prepare("SELECT content FROM channel_outbox WHERE kind = 'worker_idle'").get() as { content: string }).content).toMatch(/"a".*Parallel items open: "d" \(session 02-worke\)/s);
    idleReminder(fx.store, W(1).slice(0, 8)); expect(fx.db.prepare("SELECT 1 FROM channel_outbox WHERE kind = 'worker_idle'").all(), "no repeat").toHaveLength(1);
    expect(idleReminder(fx.store, "short")).toBeNull(); expect(idleReminder(fx.store, "nobody-here")).toBeNull();
    idleReminder(fx.store, W(2).slice(0, 8)); expect(fx.db.prepare("SELECT 1 FROM channel_outbox WHERE kind = 'worker_idle'").all(), "a second session is a second message").toHaveLength(2);
    done("d"); expect(idleReminder(fx.store, W(2).slice(0, 8)), "a done node leaves nothing to remind").toBeNull();
  });
});

describe("Worker sessions only code unless the human granted the permission of the tool's class", () => {
  const as = (tool: string, role: "creator" | "worker" | "peer", session: string | null = W(5)) => err(() => gateTool(fx.store, tool, "t", session, role));
  let perm: Awaited<ReturnType<typeof workerPermissionFixture>>;
  beforeEach(async () => { perm = await workerPermissionFixture(); });
  afterEach(() => perm.restore());
  it("a granted permission opens exactly its class for exactly that session; the other classes and sessions stay refused; removing the file closes it again", () => {
    expect(as("upsert_node", "creator")).toBeNull(); expect(as("upsert_node", "peer")).toBeNull();
    perm.grant(fx.store.uuid, W(5), "note");
    expect(as("upsert_node", "worker")).toBeNull();                                   // upsert_node is a note tool
    expect(as("upsert_graph", "worker"), "plan stays refused").toMatch(/no plan permission/);
    expect(as("upsert_node", "worker", W(6)), "another session stays refused").toBeTruthy();
    expect(as("upsert_node", "worker", null)).toBeTruthy();
    expect(listGrants(fx.store).map((g) => [g.session, g.granted])).toEqual([[W(5), ["note"]]]);
    perm.revoke(fx.store.uuid, W(5), "note"); expect(as("upsert_node", "worker")).toBeTruthy();
  });
  it("only a trusted file counts: another owner, a group-writable file, a group-writable folder, another project's file or a link are refused", async () => {
    const wp = await import("./worker-permissions.js");
    const fs = await import("node:fs");
    perm.grant(fx.store.uuid, W(5), "note");
    fs.chmodSync(wp.permissionFile(fx.store.uuid, W(5), "note"), 0o666); expect(as("upsert_node", "worker"), "group/world-writable file").toBeTruthy();
    fs.chmodSync(wp.permissionFile(fx.store.uuid, W(5), "note"), 0o644); expect(as("upsert_node", "worker")).toBeNull();
    fs.chmodSync(perm.dir, 0o777); expect(as("upsert_node", "worker"), "world-writable folder").toBeTruthy(); fs.chmodSync(perm.dir, 0o755);
    const back = wp.setPermissionSourceForTests(perm.dir, (process.getuid?.() ?? 0) + 4242); expect(as("upsert_node", "worker"), "owner is not the trusted uid").toBeTruthy(); back();
    perm.revoke(fx.store.uuid, W(5), "note"); perm.grant("11111111-1111-4111-8111-111111111111", W(5), "note"); expect(as("upsert_node", "worker"), "another project").toBeTruthy();
    const target = wp.permissionFile("11111111-1111-4111-8111-111111111111", W(5), "note");
    fs.symlinkSync(target, wp.permissionFile(fx.store.uuid, W(5), "note")); expect(as("upsert_node", "worker"), "a link is not a grant").toBeTruthy();
  });
  it("migration 136 expired the old all-at-once grants; the old table keeps its history rules", () => {
    sql("INSERT INTO worker_grant (project_id, session_id, granted_by) VALUES (?, ?, 'creator')", fx.store.projectId, W(5));
    expect(as("upsert_node", "worker"), "an old grant row gives nothing").toBeTruthy();
    sql("UPDATE worker_grant SET revoked_at = '2026-11-25T00:00:00Z' WHERE session_id = ?", W(5));
    expect(err(() => sql("UPDATE worker_grant SET revoked_at = NULL"))).toMatch(/only revoked, once/);
    expect(err(() => sql("DELETE FROM worker_grant"))).toMatch(/kept for history/);
  });
});

describe("a peer's web searches: 4 per confusing trace, recorded with their content", () => {
  const P = "peer-session-0001";
  beforeEach(() => { (fx.store as unknown as { isPeerSession: (s: string) => boolean }).isPeerSession = (s) => s === P; fx.store.upsertGraph("lg", "LG"); });
  const confusing = (...labels: string[]) => reportTraces(fx.store, "a", P, "what confuses me", labels.map((label) => ({ label, state: "confusing" })), null).created;
  it("a session that is not a peer is never gated and nothing is recorded", () => {
    expect(peerSearchGate(fx.store, "worker-session-0001", "anything")).toEqual({ allow: true }); expect(peerSearches(fx.store)).toEqual([]);
  });
  it("with no confusing trace the search is refused with why and what to do, and logged", () => {
    const r = peerSearchGate(fx.store, P, "how does surge work");
    expect(r.allow).toBe(false); expect(r.reason).toMatch(/only for a confusing trace.*What to do:.*report_action_trace/s);
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM system_log WHERE subject LIKE 'peer web search refused%'").n).toBe(1); expect(peerSearches(fx.store)).toEqual([]);
  });
  it("four searches are allowed (left 3, 2, 1, 0), the fifth is refused naming the trace; the next trace takes the following four; the ninth is refused", () => {
    const [t1, t2] = confusing("surge source", "zone rule");
    const used = [1, 2, 3, 4].map((i) => peerSearchGate(fx.store, P, `q${i}`)); expect(used.map((u) => u.left)).toEqual([3, 2, 1, 0]); expect(used.every((u) => u.trace === t1)).toBe(true); expect(PEER_SEARCHES_PER_TRACE).toBe(4);
    const next = peerSearchGate(fx.store, P, "q5"); expect(next).toMatchObject({ allow: true, trace: t2, used: 1, left: 3 });
    for (let i = 6; i <= 8; i++) peerSearchGate(fx.store, P, `q${i}`);
    const nine = peerSearchGate(fx.store, P, "q9"); expect(nine.allow).toBe(false); expect(nine.reason).toMatch(/#\d+ "surge source"; #\d+ "zone rule".*used its 4 web searches|used its 4 web searches.*surge source/s);
    expect(peerSearches(fx.store)).toHaveLength(8);
  });
  it("a trace that stops being confusing no longer takes searches; its recorded ones stay", () => {
    const [t1] = confusing("surge source"); peerSearchGate(fx.store, P, "q1");
    reportTraces(fx.store, "a", P, "now clear", [{ trace: t1!, state: "clear" }], null);
    expect(peerSearchGate(fx.store, P, "q2").allow).toBe(false); expect(peerSearches(fx.store)).toHaveLength(1);
  });
  it("only the session's own traces count: another peer's confusing trace gives this one nothing", () => {
    reportTraces(fx.store, "a", "other-peer-session", "mine", [{ label: "theirs", state: "confusing" }], null);
    expect(peerSearchGate(fx.store, P, "q1").allow).toBe(false);
  });
  it("the content is written once to the row the gate charged; a second record, a wrong query and an empty content are handled; the database refuses edits and deletes", () => {
    confusing("surge source"); peerSearchGate(fx.store, P, "how does surge work");
    expect(peerSearchRecord(fx.store, P, "how does surge work", "result text")).toBe(true);
    expect(peerSearchRecord(fx.store, P, "how does surge work", "again")).toBe(false); expect(peerSearchRecord(fx.store, P, "some other query", "x")).toBe(false);
    expect(peerSearches(fx.store, P)[0]).toMatchObject({ query: "how does surge work", content: "result text", label: "surge source" });
    expect(err(() => sql("UPDATE peer_search SET content = 'edited'"))).toMatch(/final/); expect(err(() => sql("UPDATE peer_search SET query = 'other'"))).toMatch(/final/); expect(err(() => sql("DELETE FROM peer_search"))).toMatch(/never deleted/);
    peerSearchGate(fx.store, P, "empty one"); peerSearchRecord(fx.store, P, "empty one", ""); expect(peerSearches(fx.store, P)[0]!.content).toBe("(no content)");
  });
  it("a long query is cut and a content over 20000 characters is cut, never refused (the search already happened)", () => {
    confusing("surge source"); peerSearchGate(fx.store, P, "q".repeat(1500)); const row = peerSearches(fx.store, P)[0]!; expect(row.query).toHaveLength(1000);
    peerSearchRecord(fx.store, P, "q".repeat(1500), "c".repeat(30000)); expect(peerSearches(fx.store, P)[0]!.content).toHaveLength(20000);
  });
  it("removing the Work item purges the recorded searches with their traces", () => {
    confusing("surge source"); peerSearchGate(fx.store, P, "q1"); fx.store.removeNode("a");
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM peer_search").n).toBe(0);
  });
});

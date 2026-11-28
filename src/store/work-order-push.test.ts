// (interview Round 1): handing a Work order pushes the full order to the Worker's session in the SAME transaction as the delegation.
// Claims: (1) delegate_work queues exactly one work_order message, targeted at that session, with graph, title, description, tasks and what to do; (2) reassign_work queues one for the NEW session and none for the old; (3) a refused delegation or reassignment queues NOTHING; (4) release and the Creator's other alerts queue no work order; (5) the text is the same words get_my_work shows.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, withReading, withTask, type Fixture } from "../test-helpers.js";
import { delegateWork, myWork, reassignWork, releaseWork } from "./execution.js";

let fx: Fixture, duc: string;
const T0 = Date.parse("2026-11-17T10:00:00Z"), A = "worker-aaaa-0001", B = "worker-bbbb-0002", C = "worker-cccc-0003";
const queued = () => fx.db.prepare("SELECT kind, subject, target_session AS t, content, delivered_at FROM channel_outbox WHERE kind = 'work_order' ORDER BY id").all() as { kind: string; subject: string; t: string; content: string; delivered_at: string | null }[];
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
beforeEach(() => {
  fx = freshProject("wopush"); duc = fs.mkdtempSync(path.join(os.tmpdir(), "wop-")); process.env.CW_DUC_DIR = duc;
  fx.store.upsertGraph("g", "G"); for (const k of ["n1", "n2", "n3"]) { fx.store.upsertNode({ graphKey: "g", key: k, title: `Title ${k}`, description: `Change: ${k}. Done when: green.` } as never); withTask(fx.store, k); }
  fx.store.upsertChecklistItem("n1", "t1", "write the code"); withReading(fx.db, "n1", "t1"); withReading(fx.db, "n1", "t"); fx.store.setItemDone("n1", "t1", true); fx.store.upsertChecklistItem("n1", "t2", "write the test");
});
afterEach(() => { fx.cleanup(); fs.rmSync(duc, { recursive: true, force: true }); delete process.env.CW_DUC_DIR; });

describe("delegate_work pushes the order", () => {
  it("queues exactly one message for that session with everything a Worker needs to start", () => {
    const id = delegateWork(fx.store, "n1", A, "creator", new Date(T0)).delegation, q = queued();
    expect(q).toHaveLength(1); expect(q[0]).toMatchObject({ kind: "work_order", subject: `work_delegation:${id}`, t: A, delivered_at: null });
    for (const w of ['a Work order was handed to you', 'Node "n1" in graph "g": Title n1', "Order: Change: n1. Done when: green.", "[x] write the code", "[ ] write the test", "get_my_work", "report_action_trace", "six actions"]) expect(q[0]!.content, w).toContain(w);
  });
  it("one message per delegation, each to its own session", () => {
    delegateWork(fx.store, "n1", A, "creator", new Date(T0)); delegateWork(fx.store, "n2", B, "creator", new Date(T0 + 31_000));
    expect(queued().map((m) => [m.t, m.content.includes('Node "n1"') ? "n1" : "n2"])).toEqual([[A, "n1"], [B, "n2"]]);
  });
  it.each([
    ["a node that does not exist", () => delegateWork(fx.store, "nope", C, "creator", new Date(T0))],
    ["a session id that is too short", () => delegateWork(fx.store, "n3", "short", "creator", new Date(T0))],
    ["a session that already holds a node", () => delegateWork(fx.store, "n3", A, "creator", new Date(T0 + 31_000))],
    ["a delegation too soon after the last", () => delegateWork(fx.store, "n3", C, "creator", new Date(T0 + 5_000))],
  ])("%s is refused and queues nothing", (_n, fn) => {
    delegateWork(fx.store, "n1", A, "creator", new Date(T0)); const before = queued().length, rows = (fx.db.prepare("SELECT COUNT(*) AS n FROM work_delegation").get() as { n: number }).n;
    expect(attempt(fn)).toBeTruthy(); expect(queued()).toHaveLength(before); expect((fx.db.prepare("SELECT COUNT(*) AS n FROM work_delegation").get() as { n: number }).n).toBe(rows);
  });
  it("the pushed text is the same order get_my_work shows (description and tasks)", () => {
    delegateWork(fx.store, "n1", A, "creator", new Date(T0)); const w = myWork(fx.store, A).work[0]!, text = queued()[0]!.content;
    expect(text).toContain(w.description); for (const t of w.tasks) expect(text).toContain(t.title);
  });
});

describe("reassign_work pushes the order to the new holder only", () => {
  beforeEach(() => { delegateWork(fx.store, "n1", A, "creator", new Date(T0)); });
  it("one new message for the new session, worded as moved to you, none for the old session", () => {
    reassignWork(fx.store, "n1", B, "the first worker went quiet for good", "creator", new Date(T0 + 99_000));
    const q = queued(); expect(q).toHaveLength(2); expect(q[1]).toMatchObject({ t: B }); expect(q[1]!.content).toContain("moved to you"); expect(q.filter((m) => m.t === A)).toHaveLength(1);
  });
  it("a refused reassignment and a release queue nothing", () => {
    const n = queued().length;
    expect(attempt(() => reassignWork(fx.store, "n1", A, "it is already the holder of it", "creator"))).toBeTruthy(); expect(attempt(() => reassignWork(fx.store, "n3", B, "nobody holds this one yet", "creator"))).toBeTruthy();
    releaseWork(fx.store, "n1", "the worker left for good now", "creator"); expect(queued()).toHaveLength(n);
  });
});

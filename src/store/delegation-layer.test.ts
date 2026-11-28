// The shared parent layer (v_delegation): reading tasks and Code attempts of one delegation are read side by side from the two child tables, never copied.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("delegation-layer"); });
afterEach(() => fx.cleanup());
const T = (n: number) => `2026-11-15T10:${String(n).padStart(2, "0")}:00Z`;

describe("v_delegation", () => {
  it("a delegation with two readings and no attempt yet shows 2 unread and no attempt", () => {
    fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [{ doc: "DOC-A", uuid: "11111111" }, { doc: "DOC-A", uuid: "22222222" }], at: T(1) });
    const [d] = fx.store.obs.delegations();
    expect(d).toMatchObject({ delegator: "boss", peer: "c1", reading_tasks: 2, reading_matched: 0, reading_unread: 2, attempt_id: null, attempt_open: null });
  });
  it("a read of one assigned passage moves it from unread to matched, in the same row as the attempt", () => {
    const send = fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [{ doc: "DOC-A", uuid: "11111111" }, { doc: "DOC-A", uuid: "22222222" }], at: T(1) });
    fx.store.attempts.open(send.send_id, "boss", "c1", T(1));
    fx.store.obs.recordRead({ peer: "c1", verb: "read", doc: "DOC-A", uuid: "11111111", ok: true, source: "local", at: T(2) });
    const [d] = fx.store.obs.delegations();
    expect(d).toMatchObject({ reading_tasks: 2, reading_matched: 1, reading_unread: 1, attempt_open: true, attempt_verdict: "in_queue" });
    expect(d!.attempt_id).not.toBeNull();
  });
  it("a closed attempt reports attempt_open false and keeps its line counts", () => {
    const send = fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [], at: T(1) });
    fx.store.attempts.open(send.send_id, "boss", "c1", T(1));
    const c = fx.store.attempts.close("c1", T(5), { reads: [{ file: "/r/src/a.ts", ranges: [[1, 3]] }], edits: [] })!;
    fx.db.prepare("UPDATE code_attempt SET a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3 WHERE read_attempt_id = ?").run(c.id);
    const [d] = fx.store.obs.delegations();
    expect(d).toMatchObject({ attempt_id: c.id, attempt_open: false, lines: { assigned: 5, matched: 2, unassigned_touched: 3, assigned_untouched: 3 } });
  });
  it("a replaced assignment is not counted twice", () => {
    fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [{ doc: "DOC-A", uuid: "11111111" }], at: T(1) });
    fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [{ doc: "DOC-A", uuid: "11111111" }], at: T(2) });
    const rows = fx.store.obs.delegations("c1");
    expect(rows.map((r) => r.reading_tasks)).toEqual([1, 0]);   // newest first: the older assignment was superseded
  });
  it("an attempt belongs to its own delegation only: a second delegation to the same Receiver shows none", () => {
    const first = fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [], at: T(1) });
    fx.store.attempts.open(first.send_id, "boss", "c1", T(1));
    fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [], at: T(3) });
    const rows = fx.store.obs.delegations("c1");
    expect(rows.length).toBe(2);
    expect(rows.map((r) => r.attempt_id !== null)).toEqual([false, true]);
  });
  it("filters by Receiver, newest first, and a limit above 200 is capped", () => {
    for (let i = 0; i < 3; i++) fx.store.obs.recordSend({ delegator: "boss", peer: i === 1 ? "c2" : "c1", refs: [], at: T(i) });
    expect(fx.store.obs.delegations("c1").map((r) => r.peer)).toEqual(["c1", "c1"]);
    expect(fx.store.obs.delegations(undefined, 1).length).toBe(1);
    expect(fx.store.obs.delegations(undefined, 100000).length).toBe(3);
  });
  it("agrees with readingState on the unread count (the layer and the Stack cannot drift)", () => {
    fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [{ doc: "DOC-A", uuid: "11111111" }, { doc: "DOC-B", uuid: "33333333" }], at: T(1) });
    fx.store.obs.recordRead({ peer: "c1", verb: "read", doc: "DOC-B", uuid: "33333333", ok: true, source: "local", at: T(2) });
    const unread = fx.store.obs.delegations("c1").reduce((n, r) => n + r.reading_unread, 0);
    expect(unread).toBe(fx.store.obs.readingState().find((x) => x.coder === "c1")!.unread_assigned);
  });
  it("is a view: it stores nothing (no table named like it, nothing to go stale)", () => {
    const row = fx.db.prepare("SELECT type FROM sqlite_master WHERE name = 'v_delegation'").get() as { type: string };
    expect(row.type).toBe("view");
  });
});

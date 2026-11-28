// (interview Rounds 3 and 6): switching to Build-plan craft FREEZES the delegated Work (slots kept, nodes paused) and leaving it resumes the same orders; reassign_work moves one open order to another session.
// Claims: (1) freeze touches only active nodes that hold an open delegation; resume touches only paused nodes that still hold one; a node paused for another reason stays paused; (2) the same delegations (ids, sessions, slots) survive a round trip; (3) reassign closes the old delegation as 'reassigned', opens one for the new session, keeps the node active and the open count unchanged, starts the new session's mark; (4) every refusal leaves ALL state unchanged; (5) a seeded walk keeps: open delegations <= 3, one node per session, an open delegation <=> its node is active or paused.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, withTask, type Fixture } from "../test-helpers.js";
import { delegateWork, firstWorkOrderAt, freezeWork, openDelegations, reassignWork, releaseWork, resumeWork } from "./execution.js";
import { switchMode } from "./modes.js";

let fx: Fixture, duc: string;
const T0 = Date.parse("2026-11-17T10:00:00Z"), S = ["sess-aaaa-0001", "sess-bbbb-0002", "sess-cccc-0003", "sess-dddd-0004"];
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
const stateOf = (k: string) => (fx.db.prepare("SELECT state FROM work_node WHERE key = ?").get(k) as { state: string }).state;
const snapshot = () => JSON.stringify({ d: fx.db.prepare("SELECT id, node_id, session_id, closed_at, closed_reason FROM work_delegation ORDER BY id").all(), n: fx.db.prepare("SELECT key, state FROM work_node ORDER BY key").all() });
beforeEach(() => { fx = freshProject("freeze"); duc = fs.mkdtempSync(path.join(os.tmpdir(), "fr-")); process.env.CW_DUC_DIR = duc; fx.store.upsertGraph("g", "G"); for (const k of ["n1", "n2", "n3", "n4"]) { fx.store.upsertNode({ graphKey: "g", key: k, title: k } as never); withTask(fx.store, k); } });
afterEach(() => { fx.cleanup(); fs.rmSync(duc, { recursive: true, force: true }); delete process.env.CW_DUC_DIR; });
const hand = (k: string, s: string, i: number) => delegateWork(fx.store, k, s, "creator", new Date(T0 + i * 31_000));

describe("freeze and resume with the mode", () => {
  it("Build-plan craft pauses exactly the delegated active nodes; leaving it restores the SAME delegations; a node paused for another reason is never touched", () => {
    hand("n1", S[0]!, 0); hand("n2", S[1]!, 1); fx.store.upsertNode({ graphKey: "g", key: "n3", title: "n3", state: "paused" } as never);
    const before = fx.db.prepare("SELECT id, node_id, session_id FROM work_delegation ORDER BY id").all();
    const to = switchMode(fx.store, "build_plan", "human", "the human wants to craft the plan");
    expect(to.frozen_work).toBe(2); expect([stateOf("n1"), stateOf("n2"), stateOf("n3"), stateOf("n4")]).toEqual(["paused", "paused", "paused", "pending"]);
    expect(openDelegations(fx.store), "slots are kept").toHaveLength(2);
    const back = switchMode(fx.store, "execution", "human", "plan crafted, carry on");
    expect(back.resumed_work, "the third paused node holds no delegation: not resumed").toBe(2); expect([stateOf("n1"), stateOf("n2"), stateOf("n3"), stateOf("n4")]).toEqual(["active", "active", "paused", "pending"]);
    expect(fx.db.prepare("SELECT id, node_id, session_id FROM work_delegation ORDER BY id").all(), "the same orders").toEqual(before);
  });
  it("with nothing delegated both counts are 0; a done node and a pending one are untouched; freezing twice changes nothing", () => {
    expect(switchMode(fx.store, "build_plan", "human", "craft the plan now").frozen_work).toBe(0);
    expect(freezeWork(fx.store)).toBe(0); expect(resumeWork(fx.store)).toBe(0);
    hand("n1", S[0]!, 0); expect(freezeWork(fx.store)).toBe(1); expect(freezeWork(fx.store), "already paused").toBe(0); expect(resumeWork(fx.store)).toBe(1); expect(resumeWork(fx.store)).toBe(0);
  });
  it("a released order is not frozen or resumed: the node falls back to pending and stays there", () => {
    hand("n1", S[0]!, 0); releaseWork(fx.store, "n1", "released before the freeze happens", "creator");
    switchMode(fx.store, "build_plan", "human", "craft the plan now"); switchMode(fx.store, "execution", "human", "carry on now please");
    expect(stateOf("n1")).toBe("pending");
  });
});

describe("reassign_work", () => {
  beforeEach(() => { hand("n1", S[0]!, 0); hand("n2", S[1]!, 1); });
  it("moves the order: the old delegation closes as reassigned, a new one opens for the new session, the node stays active, the count stays, the new mark starts", () => {
    const r = reassignWork(fx.store, "n1", S[2]!, "the first worker went quiet for good", "creator", new Date(T0 + 99_000));
    expect(r).toMatchObject({ node: "n1", from: S[0], to: S[2] }); expect(stateOf("n1")).toBe("active");
    expect(openDelegations(fx.store).map((o) => [o.node, o.session])).toEqual([["n2", S[1]], ["n1", S[2]]]);
    expect(fx.db.prepare("SELECT closed_reason FROM work_delegation WHERE session_id = ? AND node_id = (SELECT id FROM work_node WHERE key = 'n1')").get(S[0])).toEqual({ closed_reason: "reassigned" });
    expect(firstWorkOrderAt(fx.store, S[2]!)).toBe(new Date(T0 + 99_000).toISOString()); expect(JSON.parse(fs.readFileSync(path.join(duc, S[2]!, "first-work-order.json"), "utf8")).node).toBe("n1");
  });
  it.each([
    ["a short reason", () => reassignWork(fx.store, "n1", S[2]!, "too short", "creator"), /say why you reassign it/],
    ["a node with no open delegation", () => reassignWork(fx.store, "n3", S[2]!, "nobody holds this node yet", "creator"), /has no open delegation to move/],
    ["the same session", () => reassignWork(fx.store, "n1", S[0]!, "it is already the holder of it", "creator"), /is already held by session/],
    ["a session that already holds another node", () => reassignWork(fx.store, "n1", S[1]!, "that worker has its own order", "creator"), /already holds "n2": one open Work node per session/],
    ["an id that is too short", () => reassignWork(fx.store, "n1", "short", "the id is not a real session id", "creator"), /8 to 80 characters/],
    ["an unknown node", () => reassignWork(fx.store, "nope", S[2]!, "there is no such node at all", "creator"), /nope/],
  ])("refuses %s with its own words and changes nothing at all", (_n, fn, words) => { const before = snapshot(); expect(attempt(fn)).toMatch(words); expect(snapshot()).toBe(before); });
  it("the reason needs 15 characters: 14 refused, 15 accepted", () => {
    expect(attempt(() => reassignWork(fx.store, "n1", S[2]!, "x".repeat(14), "creator"))).toMatch(/say why you reassign it/);
    expect(attempt(() => reassignWork(fx.store, "n1", S[2]!, " " + "x".repeat(15) + " ", "creator")), "spaces around do not count").toBeNull();
  });
  it("works on a frozen node and keeps it paused (the freeze is about the node, the holder is about the delegation)", () => {
    switchMode(fx.store, "build_plan", "human", "craft the plan now"); reassignWork(fx.store, "n1", S[2]!, "moved while the plan is frozen", "creator");
    expect(stateOf("n1")).toBe("paused"); switchMode(fx.store, "execution", "human", "carry on with the work"); expect(stateOf("n1")).toBe("active"); expect(openDelegations(fx.store).find((o) => o.node === "n1")!.session).toBe(S[2]);
  });
});

describe("a seeded walk keeps the invariants", () => {
  it("over 150 random steps: at most 3 open, one node per session, an open delegation <=> its node is active or paused, a freeze/resume pair never loses an order", () => {
    let seed = 5; const r = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    let t = 0, mode = "execution", moves = 0;
    for (let step = 0; step < 150; step++) {
      const open = openDelegations(fx.store), roll = r(); t += 31_000;
      try {
        if (roll < 0.3) { const k = ["n1", "n2", "n3", "n4"][Math.floor(r() * 4)]!; hand(k, S[Math.floor(r() * 4)]!, t / 31_000); moves++; }
        else if (roll < 0.45 && open.length) { reassignWork(fx.store, open[Math.floor(r() * open.length)]!.node, S[Math.floor(r() * 4)]!, "random reassign in the walk", "creator", new Date(T0 + t)); moves++; }
        else if (roll < 0.6 && open.length) releaseWork(fx.store, open[Math.floor(r() * open.length)]!.node, "random release in the walk", "creator");
        else if (roll < 0.8) { const before = openDelegations(fx.store).map((o) => o.id).join(); switchMode(fx.store, mode === "execution" ? "build_plan" : "execution", "human", "random mode change in the walk"); mode = mode === "execution" ? "build_plan" : "execution"; expect(openDelegations(fx.store).map((o) => o.id).join(), `step ${step}: a mode change loses no order`).toBe(before); }
      } catch { /* a refusal is allowed; the invariants below must hold anyway */ }
      const now = openDelegations(fx.store);
      expect(now.length, `step ${step}`).toBeLessThanOrEqual(3); expect(new Set(now.map((o) => o.session)).size, `step ${step}: one node per session`).toBe(now.length);
      for (const o of now) expect(["active", "paused"], `step ${step}: ${o.node}`).toContain(stateOf(o.node));
      expect(stateOf("n1") === "active" ? now.some((o) => o.node === "n1") : true, `step ${step}: an active node holds a delegation`).toBe(true);
    }
    expect(moves, "the walk delegated and reassigned something").toBeGreaterThan(10);
  });
});

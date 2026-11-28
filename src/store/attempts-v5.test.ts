// Created files, decision log, requeue, rubber-stamp, evidence, corrections, hold mode.
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("att5"); });
afterEach(() => fx.cleanup());

function attempt(peer = "c1", edits: { file: string; ranges?: [number, number][]; snippets?: string[]; created?: boolean }[] = [], reads: { file: string; ranges?: [number, number][] }[] = [], at = "2026-11-13T10:00:00Z"): number {
  const s = fx.store;
  const send = s.obs.recordSend({ delegator: "mgr", peer, refs: [], at });
  s.attempts.open(send.send_id, "mgr", peer, at);
  const end = new Date(Date.parse(at) + 120_000).toISOString();
  return s.attempts.close(peer, end, { reads, edits } as never)!.id;
}
const row = (id: number) => fx.db.prepare("SELECT blind_edit_lines, x_edit_lines, edit_lines, signals FROM code_attempt WHERE read_attempt_id = ?").get(id) as { blind_edit_lines: number; x_edit_lines: number; edit_lines: number; signals: string };
const mismatched = (id: number) => fx.db.prepare("UPDATE code_attempt SET a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3 WHERE read_attempt_id = ?").run(id);

describe("a file the Receiver created is not a blind edit", () => {
  it("a touch marked created counts in neither blind nor outside-assignment edits, and is stored as created", () => {
    const id = attempt("c1", [{ file: "/w/src/new_mod.py", ranges: [[1, 40]], created: true }]);
    expect(row(id).blind_edit_lines).toBe(0); expect(row(id).x_edit_lines).toBe(0); expect(row(id).signals).toContain("created_files");
    expect(fx.db.prepare("SELECT start_line, end_line FROM code_attempt_range WHERE read_attempt_id = ? AND kind = 'created'").get(id)).toEqual({ start_line: 1, end_line: 40 });
  });
  it("a whole-file write (no ranges, no snippets) of a file nobody read or assigned and not found here is created", () => {
    const id = attempt("c1", [{ file: "/cloud/only/here/test_new.py" }]);
    expect(row(id).blind_edit_lines).toBe(0); expect(row(id).signals).toContain("created_files");
    expect(fx.db.prepare("SELECT test_touched FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ test_touched: 1 });
  });
  it("control: an edit with ranges of an unread file is still a blind edit, and a file that was read first is not created", () => {
    const blind = attempt("c2", [{ file: "/w/src/old.py", ranges: [[3, 9]] }]);
    expect(row(blind).blind_edit_lines).toBe(7); expect(row(blind).signals).not.toContain("created_files");
    const read = attempt("c3", [{ file: "/w/src/known.py" }], [{ file: "/w/src/known.py", ranges: [[1, 50]] }]);
    expect(row(read).signals).not.toContain("created_files");
  });
  it("a created file survives a heal pass (the rows are rewritten with the created kind)", () => {
    const id = attempt("c1", [{ file: "/w/src/new_mod.py", ranges: [[1, 40]], created: true }]);
    fx.store.attempts.kinds(id);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt_range WHERE read_attempt_id = ? AND kind = 'created'").get(id)).toEqual({ n: 1 });
  });
});

describe("decision log, requeue and evidence", () => {
  it("every decision appends a row with the counts it was made on; amend adds a row, nothing is overwritten", () => {
    const s = fx.store, id = attempt(); mismatched(id);
    s.attempts.dealWithMismatch(id, "reject", [], { reason: "checked src/a.py lines 1-3, fine", brief_change: "none" });
    s.attempts.dealWithMismatch(id, "amend", [], { reason: "the numbers were stale, see 3f2a9bc", brief_change: "under_assigned" }, { actor: "human" });
    const log = s.attempts.decisionLog(id);
    expect(log.map((d) => `${d.actor}:${d.action}`)).toEqual(["delegator:reject", "human:amend"]);
    expect((log[0]!.evidence as { m_lines: number }).m_lines).toBe(2);
  });
  it("requeue deletes the note, brief_change, the whole decision log and any waiting replay, and says what it deleted; range corrections stay", () => {
    const s = fx.store, id = attempt(); mismatched(id);
    s.attempts.dealWithMismatch(id, "reject", [], { reason: "checked src/a.py lines 1-3, fine", brief_change: "over_assigned" });
    s.attempts.dealWithMismatch(id, "amend", [], { reason: "the numbers were stale, see 3f2a9bc", brief_change: "none" });
    s.attempts.correctRanges(id, "/w/a.py", "edit", [[1, 3]], "tracked the wrong repository file", "d");
    const r = s.attempts.dealWithMismatch(id, "requeue", [], { reason: "human doubts the first decision", brief_change: "none" }, { actor: "human" }) as { result: string; deleted: { note: string; decisions: number } };
    expect(r.result).toContain("clean slate"); expect(r.deleted.decisions).toBe(2); expect(r.deleted.note).toContain("[correction");
    expect(fx.db.prepare("SELECT decision_reason, brief_change, verdict, replay_text FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ decision_reason: null, brief_change: null, verdict: "in_queue", replay_text: null });
    expect(s.attempts.decisionLog(id)).toEqual([]);
    expect(s.attempts.corrections(id)).toHaveLength(1);
  });
  it("requeue needs a reason, is only for verified or resent attempts, and restarts reminders", () => {
    const s = fx.store, id = attempt(); mismatched(id);
    expect(() => s.attempts.dealWithMismatch(id, "requeue", [], { reason: "long enough reason here", brief_change: "none" })).toThrow(/only for verified or resent/);
    s.attempts.dealWithMismatch(id, "reject", [], { reason: "checked src/a.py lines 1-3, fine", brief_change: "none" });
    expect(() => s.attempts.dealWithMismatch(id, "requeue")).toThrow(/needs a reason/);
    s.attempts.dealWithMismatch(id, "requeue", [], { reason: "evidence changed after the heal", brief_change: "none" });
    expect(fx.db.prepare("SELECT last_alert_at FROM code_attempt WHERE read_attempt_id = ?").get(id)).not.toEqual({ last_alert_at: null });
  });
  it("a decision whose counts change later is flagged, and the diagnosis tells the decider to amend", () => {
    const s = fx.store, id = attempt(); mismatched(id);
    s.attempts.dealWithMismatch(id, "reject", [], { reason: "checked src/a.py lines 1-3, fine", brief_change: "none" });
    const ins = fx.db.prepare("INSERT INTO code_attempt_range (read_attempt_id, file, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)");
    ins.run(id, "/w/a.py", "read", 1, 10); ins.run(id, "/w/a.py", "unread", 1, 10);   // stale shape: heal changes the counts
    s.attempts.kinds(id);
    expect(s.attempts.decisionLog(id)[0]!.evidence_changed).toBe(true);
    expect(JSON.stringify(s.attempts.diagnose(id))).toContain("action=amend");
  });
  it("evidence is checked at decision time: an existing file and a missing sha are reported, and stored", () => {
    const s = fx.store, id = attempt(); mismatched(id);
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ev-")), "check.log"); fs.writeFileSync(f, "ok");
    const r = s.attempts.dealWithMismatch(id, "reject", [], { reason: "ran the check script, log attached", brief_change: "none" }, { evidence: [f, "deadbee"], repos: [] }) as { evidence_checked: { ref: string; exists: boolean }[]; evidence_warning?: string };
    expect(r.evidence_checked).toEqual([{ ref: f, exists: true }, { ref: "deadbee", exists: false }]);
    expect(r.evidence_warning).toContain("deadbee");
    expect(s.attempts.decisionLog(id)[0]!.checked).toEqual(r.evidence_checked);
  });
});

describe("the attempt list carries the decision log for the Web UI", () => {
  it("each attempt lists its decisions (action, actor, time, reason), newest six at most", () => {
    const s = fx.store, id = attempt("c7"); mismatched(id);
    for (let i = 0; i < 8; i++) s.attempts.dealWithMismatch(id, i === 0 ? "reject" : "amend", [], { reason: `decision number ${i} with a long enough reason`, brief_change: "none" });
    const l = s.attempts.list("c7") as { attempts: { id: number; decisions: { action: string; actor: string; reason: string }[] }[] };
    const d = l.attempts.find((a) => a.id === id)!.decisions;
    expect(d).toHaveLength(6); expect(d[5]).toMatchObject({ action: "amend", actor: "delegator" }); expect(d[5]!.reason).toContain("number 7");
  });
});

describe("rubber-stamp detector", () => {
  const stamp = (reason: string) => { const s = fx.store, id = attempt(`p${Math.random()}`); mismatched(id); return s.attempts.dealWithMismatch(id, "reject", [], { reason, brief_change: "none" }) as { warning?: string }; };
  it("three reasons in a row that name no artefact raise a warning; reasons naming a file or sha do not", () => {
    expect(stamp("looks fine to me, approving").warning).toBeUndefined();
    expect(stamp("looks fine to me, approving").warning).toBeUndefined();
    expect(stamp("looks fine to me, approving").warning).toContain("Possible bulk approval");
  });
  it("reasons that cite proof stay quiet even when fast... except for speed, which is flagged apart", () => {
    const w = [stamp("diff of src/a.py lines 1-3 checked"), stamp("commit 3f2a9bc matches the brief"), stamp("tests/b.py:12 covers it"), stamp("src/c.py 4-9 is the edit")].map((r) => r.warning);
    expect(w.filter(Boolean).every((t) => !t!.includes("name no artefact"))).toBe(true);
  });
});

describe("recorded corrections of tracked ranges", () => {
  it("are stored beside the original (counts unchanged), shown in details and noted in the diagnosis", () => {
    const s = fx.store, id = attempt("c1", [{ file: "/w/src/mk.py", ranges: [[1, 267]] }]);
    const before = row(id);
    s.attempts.correctRanges(id, "/w/src/mk.py", "edit", [[10, 27]], "real edit was +18 lines in the other repository", "delegator");
    expect(row(id)).toEqual(before);
    const d = s.attempts.details(id, []) as { corrections: { ranges: number[][]; kind: string }[] };
    expect(d.corrections[0]).toMatchObject({ kind: "edit", ranges: [[10, 27]] });
    expect(JSON.stringify(s.attempts.diagnose(id))).toContain("correction");
  });
  it("refuses a short reason, a bad range and an open attempt, changing nothing", () => {
    const s = fx.store, id = attempt();
    expect(() => s.attempts.correctRanges(id, "/w/a.py", "edit", [[5, 2]], "a long enough reason here", "d")).toThrow(/valid line range/);
    expect(() => s.attempts.correctRanges(id, "/w/a.py", "edit", [[1, 2]], "short", "d")).toThrow(/15 characters/);
    expect(() => s.attempts.correctRanges(999, "/w/a.py", "edit", [[1, 2]], "a long enough reason here", "d")).toThrow(/no closed/);
    expect(s.attempts.corrections(id)).toEqual([]);
  });
});

describe("hold mode", () => {
  const silentSetup = () => {
    const s = fx.store;
    s.obs.recordSend({ delegator: "mgr", peer: "slow", refs: [], at: "2026-11-13T08:00:00Z" });
    fx.db.prepare("UPDATE obs_setting SET value = 0 WHERE key = 'silent_floor_s'").run();
  };
  const openSilent = () => (fx.db.prepare("SELECT COUNT(*) AS n FROM obs_alert WHERE rule = 'silent' AND status = 'open'").get() as { n: number }).n;
  it("a project hold stops silent alerts; after the release the clock starts at the release, not at the delegation", () => {
    const s = fx.store; silentSetup();
    s.obs.hold("project", null, "human told reviewers to idle during the sync", "2026-11-13T08:30:00Z");
    s.obs.sweep(["slow"], "2026-11-13T10:00:00Z");
    expect(openSilent()).toBe(0); expect(s.obs.isHeld("slow")).toBe(true); expect(s.obs.openHolds()).toHaveLength(1);
    s.obs.release("project", null, "2026-11-13T10:00:00Z");
    s.obs.sweep(["slow"], "2026-11-13T10:00:30Z");
    expect(openSilent()).toBe(0);   // 30 s after the release: no silence yet
    s.obs.sweep(["slow"], "2026-11-13T10:30:00Z");
    expect(openSilent()).toBe(1);   // genuinely silent for 30 min after the release
  });
  it("a peer hold covers only that session; a second hold on the same scope is not stacked; a short reason is refused", () => {
    const s = fx.store;
    expect(s.obs.hold("peer", "c9", "reviewer idles until the sync is done").already).toBe(false);
    expect(s.obs.hold("peer", "c9", "reviewer idles until the sync is done").already).toBe(true);
    expect(s.obs.isHeld("c9")).toBe(true); expect(s.obs.isHeld("other")).toBe(false);
    expect(() => s.obs.hold("project", null, "short")).toThrow(/15 characters/);
    expect(() => s.obs.hold("peer", null, "a long enough reason here")).toThrow(/session name/);
    expect(s.obs.release("peer", "c9")).toEqual({ released: 1 }); expect(s.obs.isHeld("c9")).toBe(false);
  });
});

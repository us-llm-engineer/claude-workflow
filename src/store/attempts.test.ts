import { execFileSync } from "node:child_process";
import os from "node:os";
// Code attempts: slim tests, one per behaviour. Range algebra, the empty-assignment rule, closing an interval, and the Creator registry field.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import fs from "node:fs";
import path from "node:path";
import { Registry } from "../registry.js";
import { textFromGit, classify, compute, count, intersect, mergeTouches, norm, sameFile, subtract, type Sets } from "./attempts.js";

describe("range algebra", () => {
  it("merges touching ranges and counts inclusive lines", () => { expect(norm([[5, 7], [1, 2], [3, 4]])).toEqual([[1, 7]]); expect(count([[1, 3], [10, 10]])).toBe(4); });
  it("intersect and subtract split exactly at the edges", () => {
    expect(intersect([[1, 10]], [[5, 15]])).toEqual([[5, 10]]);
    expect(subtract([[1, 10]], [[3, 4], [8, 20]])).toEqual([[1, 2], [5, 7]]);
    expect(subtract([[1, 5]], [[1, 5]])).toEqual([]);
  });
});
describe("sets: green matched, red mismatched, yellow unread", () => {
  it("a read that overlaps the assignment: the overlap is green, the unread assigned rest is yellow, the read outside is red", () => {
    const { totals, files } = compute({ "a.ts": { a: [[10, 20]], read: [[15, 30]], edit: [] } });
    expect(totals).toMatchObject({ a_lines: 11, m_lines: 6, x_lines: 10, u_lines: 5 });   // yellow: 10-14 (assigned, not read); red: 21-30 (read, not assigned)
    expect(files[0]!.x).toEqual([[21, 30]]); expect(files[0]!.u).toEqual([[10, 14]]);
  });
  it("a read completely outside the assignment is red, and an assigned section nobody read is yellow", () => {
    const { totals } = compute({ "a.ts": { a: [[10, 12]], read: [[50, 54]], edit: [] }, "b.ts": { a: [[1, 4]], read: [], edit: [] } });
    expect(totals).toMatchObject({ m_lines: 0, x_lines: 5, u_lines: 3 + 4 });
  });
  it("two assigned sub-sections: reading one fully and missing the other entirely is green plus yellow", () => {
    const { totals } = compute({ "a.ts": { a: [[1, 5], [20, 25]], read: [[1, 5]], edit: [] } });
    expect(totals).toMatchObject({ m_lines: 5, x_lines: 0, u_lines: 6 });
  });
  it("an empty assignment makes every read line red (completely outside); edits never colour a line but count as outside edits", () => {
    const { totals } = compute({ "a.ts": { a: [], read: [[1, 4]], edit: [[2, 3]] } });
    expect(totals).toMatchObject({ a_lines: 0, m_lines: 0, x_lines: 4, u_lines: 0, x_edit_lines: 2 });
    expect(compute({ "a.ts": { a: [[1, 4]], read: [], edit: [[1, 4]] } }).totals).toMatchObject({ m_lines: 0, x_lines: 0, u_lines: 4 });   // an edit is not a read
  });
  it("matches a touched path to an assigned file by suffix across machines, and not by a bare file name", () => {
    expect(sameFile("/srv/w/repo/src/a.ts", "/home/u/repo/src/a.ts")).toBe(true);
    expect(sameFile("/x/a.ts", "/y/other/a.ts")).toBe(false);
  });
});

describe("attempt lifecycle", () => {
  let fx: Fixture;
  beforeEach(() => { fx = freshProject("attempts"); });
  afterEach(() => fx.cleanup());
  it("a reply with transcript touches closes the interval; with no references all of it is red; the alert names the numbers", () => {
    const s = fx.store;
    const send = s.obs.recordSend({ delegator: "boss", peer: "coder", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "boss", "coder", "2026-11-12T10:00:00Z");
    const closed = s.attempts.close("coder", "2026-11-12T10:05:00Z", { reads: [{ file: "/r/src/a.ts", ranges: [[1, 10]] }], edits: [{ file: "/r/src/a.ts", ranges: [[5, 6]] }] });
    expect(closed!.summary).toMatchObject({ attempt_no: 1, a_lines: 0, x_lines: 10, u_lines: 0, m_lines: 0, edit_lines: 2, x_edit_lines: 2, blind_edit_lines: 0 });
    const text = s.attempts.alertText("coder", closed!.summary);
    expect(text).toContain("Mismatch (");
    expect(text).toContain(`read_attempt_id: ${closed!.id}`);
  });
  it("an edit of lines never read is blind, and rework counts the previous attempt's edited lines", () => {
    const s = fx.store;
    for (const [i, edits] of [[0, [[1, 4]]], [1, [[3, 6]]]] as const) {
      const at = `2026-11-12T1${i}:00:00Z`;
      const send = s.obs.recordSend({ delegator: "boss", peer: "c", refs: [], at });
      s.attempts.open(send.send_id, "boss", "c", at);
      const r = s.attempts.close("c", `2026-11-12T1${i}:05:00Z`, { reads: [], edits: edits.map((e) => ({ file: "/r/a.ts", ranges: [e as unknown as [number, number]] })).slice(0, 1) });
      if (i === 1) expect(r!.summary).toMatchObject({ edit_lines: 4, blind_edit_lines: 2, rework_lines: 2 });
    }
  });
  it("a reply with no open attempt closes nothing", () => { expect(fx.store.attempts.close("nobody", "2026-11-12T10:00:00Z", undefined)).toBeNull(); });
  it("fetch_diagnosis gives verdicts for a no-reference attempt and names the details tool; an open attempt is refused", () => {
    const s = fx.store;
    const send = s.obs.recordSend({ delegator: "boss", peer: "d", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "boss", "d", "2026-11-12T10:00:00Z");
    expect(() => s.attempts.diagnose(1)).toThrow(/still open/);
    const c = s.attempts.close("d", "2026-11-12T10:05:00Z", { reads: [{ file: "/r/a.ts", ranges: [[1, 5]] }], edits: [{ file: "/r/a.ts", ranges: [[1, 2]] }] })!;
    const d = s.attempts.diagnose(c.id) as { result: string; verdicts: { verdict: string }[]; hint: { tool: string } };
    expect(d.verdicts.map((v) => v.verdict)).toEqual(expect.arrayContaining(["NO_ASSIGNMENT", "EDITED_OUTSIDE_ASSIGNMENT", "NO_TEST_TOUCHED"]));
    expect(d.hint).toMatchObject({ tool: "fetch_read_attempt_details", purpose: expect.stringContaining("Matched") });
    expect(s.attempts.alertText("d", c.summary)).toContain(`read_attempt_id: ${c.id}`);
  });
});

describe("diagnosis thresholds (both sides of each limit)", () => {
  let fx: Fixture;
  beforeEach(() => { fx = freshProject("diag"); });
  afterEach(() => fx.cleanup());
  const closed = (set: string) => {
    const s = fx.store, send = s.obs.recordSend({ delegator: "b", peer: "p", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "b", "p", "2026-11-12T10:00:00Z");
    const c = s.attempts.close("p", "2026-11-12T10:01:00Z", { reads: [{ file: "/r/a.ts", ranges: [[1, 1]] }], edits: [] })!;
    fx.db.prepare(`UPDATE code_attempt SET ${set} WHERE read_attempt_id = ?`).run(c.id);
    return (s.attempts.diagnose(c.id) as { result: string; verdicts?: { verdict: string }[] }).verdicts?.map((v) => v.verdict) ?? ["good"];
  };
  it("coverage 8/10 passes, 7/10 is ASSIGNMENT_NOT_READ", () => {
    expect(closed("a_lines = 10, m_lines = 8, x_lines = 0, x_edit_lines = 0")).toEqual(["good"]);
    expect(closed("a_lines = 10, m_lines = 7, x_lines = 0, x_edit_lines = 0")).toContain("ASSIGNMENT_NOT_READ");
  });
  it("rework 2/4 passes, 3/4 is REWORK", () => {
    expect(closed("a_lines = 0, x_lines = 0, u_lines = 0, edit_lines = 4, rework_lines = 2, test_touched = 1")).toEqual(["good"]);
    expect(closed("a_lines = 0, x_lines = 0, u_lines = 0, edit_lines = 4, rework_lines = 3, test_touched = 1")).toContain("REWORK");
  });
  it("one unassigned edited line is enough for EDITED_OUTSIDE_ASSIGNMENT", () => { expect(closed("a_lines = 1, m_lines = 1, x_edit_lines = 1, edit_lines = 1, test_touched = 1")).toContain("EDITED_OUTSIDE_ASSIGNMENT"); });
});

describe("edit lines come from where the new text sits", () => {
  it("a found snippet gives its exact lines; a missing one is listed as unlocated, not placed", () => {
    const f = path.join(fx0(), "m.ts");
    fs.writeFileSync(f, "a\nb\nneedle1\nneedle2\ne\n");
    const hit = mergeTouches({}, { reads: [], edits: [{ file: f, snippets: ["needle1\nneedle2"] }] }, []);
    expect(hit[f]!.edit).toEqual([[3, 4]]);
    const un: { file: string; lines: number; reason: string }[] = [];
    const miss = mergeTouches({}, { reads: [], edits: [{ file: f, snippets: ["absent"] }] }, [], undefined, { unlocated: un });
    expect(miss[f]!.edit).toEqual([]);   // never placed at line 1 (bug order 2026-11-13)
    expect(un).toEqual([{ file: f, lines: 1, reason: "snippet_not_found" }]);
  });
  it("a non-code file is not a touch", () => { expect(mergeTouches({}, { reads: [{ file: "/x/notes.md" }], edits: [] }, [])).toEqual({}); });
});
function fx0(): string { return fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "att-")); }

describe("the Creator in the registry", () => {
  it("is stored per project, replaced by a new one, and a too-short session id is refused", () => {
    const dir = fx0(), r = new Registry(path.join(dir, "r.json"));
    r.add({ id: "11111111-1111-1111-1111-111111111111", alias: "p", dir, creator: { session_id: "8a7e0abe-1", name: "n", since: "t" } });
    expect(r.creatorOf("p")?.name).toBe("n");
    r.setCreator("p", { session_id: "other-session-id" });
    expect(r.creatorOf("11111111-1111-1111-1111-111111111111")?.session_id).toBe("other-session-id");
    expect(() => r.add({ id: "22222222-2222-2222-2222-222222222222", alias: "q", dir, creator: { session_id: "x", since: "t" } })).toThrow();
  });
});

describe("the alert text", () => {
  let fx: Fixture;
  beforeEach(() => { fx = freshProject("alert"); });
  afterEach(() => fx.cleanup());
  it("a clean attempt alerts Matched with its id and no diagnosis call; a mismatched one points to fetch_diagnosis", () => {
    const s = fx.store, send = s.obs.recordSend({ delegator: "b", peer: "q", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "b", "q", "2026-11-12T10:00:00Z");
    const c = s.attempts.close("q", "2026-11-12T10:01:00Z", { reads: [], edits: [] })!;
    fx.db.prepare("UPDATE code_attempt SET signals = 'qr' WHERE read_attempt_id = ?").run(c.id);
    const clean = s.attempts.alertText("q", c.summary);
    expect(clean).toContain("Matched (good enough)"); expect(clean).toContain(`read_attempt_id: ${c.id}`); expect(clean).not.toContain("fetch_diagnosis");
    fx.db.prepare("UPDATE code_attempt SET x_edit_lines = 1, edit_lines = 1, test_touched = 1 WHERE read_attempt_id = ?").run(c.id);
    expect(s.attempts.alertText("q", c.summary)).toContain("fetch_diagnosis");
  });
});

describe("deal_with_mismatch", () => {
  let fx: Fixture;
  beforeEach(() => { fx = freshProject("deal"); });
  afterEach(() => fx.cleanup());
  const closedAttempt = (cols: string) => {
    const s = fx.store, send = s.obs.recordSend({ delegator: "b", peer: "p", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "b", "p", "2026-11-12T10:00:00Z");
    const c = s.attempts.close("p", "2026-11-12T10:01:00Z", { reads: [{ file: "/r/src/a.ts", ranges: [[1, 3]] }], edits: [] })!;
    fx.db.prepare(`UPDATE code_attempt SET ${cols} WHERE read_attempt_id = ?`).run(c.id);
    return c.id;
  };
  it("an open attempt is refused, a perfect one is a no-op", () => {
    const s = fx.store, send = s.obs.recordSend({ delegator: "b", peer: "q", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "b", "q", "2026-11-12T10:00:00Z");
    expect(() => s.attempts.dealWithMismatch(1, "reject")).toThrow(/still open/);
    const id = closedAttempt("a_lines = 5, m_lines = 5, x_lines = 0, u_lines = 0");
    expect((s.attempts.dealWithMismatch(id, "replay") as { result: string }).result).toMatch(/nothing to do/);
    expect(fx.db.prepare("SELECT replay_text FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ replay_text: null });
  });
  it("reject verifies; the verdict starts in_queue; a second reject says already verified", () => {
    const s = fx.store, id = closedAttempt("a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3");
    expect((s.attempts.get(id)!.summary as { verdict: string }).verdict).toBe("in_queue");
    expect((s.attempts.dealWithMismatch(id, "reject") as { verdict: string }).verdict).toBe("verified");
    expect((s.attempts.dealWithMismatch(id, "reject") as { result: string }).result).toContain("already verified");
  });
  it("reject records the reason and brief_change, and says what the next brief must change", () => {
    const s = fx.store, id = closedAttempt("a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3");
    const r = s.attempts.dealWithMismatch(id, "reject", [], { reason: "diff only touches helper, extra lines unneeded", brief_change: "over_assigned" }) as { next?: string; recorded: unknown };
    expect(r.next).toContain("drop the assigned lines");
    expect(fx.db.prepare("SELECT decision_reason, brief_change FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ decision_reason: "diff only touches helper, extra lines unneeded", brief_change: "over_assigned" });
    const id2 = closedAttempt("a_lines = 5, m_lines = 5, x_lines = 2, u_lines = 0");
    expect((s.attempts.dealWithMismatch(id2, "reject", [], { reason: "checked the diff, fine", brief_change: "none" }) as { next?: string }).next).toBeUndefined();
  });
  it("the alert for a mismatch carries the exact spans and neutral either-side wording", () => {
    const s = fx.store, id = closedAttempt("a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3");
    const t = s.attempts.alertText("coder", s.attempts.get(id)!.summary);
    expect(t).toContain("Spans:"); expect(t).toContain("deal_with_mismatch"); expect(t).toContain("brief assigned lines it did not need");
  });
  it("replay queues only ranges and the original trace ids, no code; it becomes resent only after delivery", () => {
    const s = fx.store, id = closedAttempt("a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3");
    s.attempts.dealWithMismatch(id, "replay");
    const [r] = s.attempts.pendingReplays();
    expect(r!.text).toContain("lines 1-3"); expect(r!.text).toContain("Outside the assignment"); expect(r!.text.length).toBeLessThan(700);
    expect((s.attempts.get(id)!.summary as { verdict: string }).verdict).toBe("in_queue");
    s.attempts.replaySent(id);
    expect((s.attempts.get(id)!.summary as { verdict: string }).verdict).toBe("resent");
    expect(s.attempts.pendingReplays()).toEqual([]);
  });
  it("reminders are due only for undecided mismatches whose last alert is old enough, and each one counts", () => {
    const s = fx.store, id = closedAttempt("a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3");
    s.attempts.countAlert(id, "2026-11-12T10:00:00Z");
    expect(s.attempts.due(600_000, Date.parse("2026-11-12T10:09:59Z"))).toEqual([]);
    expect(s.attempts.due(600_000, Date.parse("2026-11-12T10:10:00Z")).map((d) => d.id)).toEqual([id]);
    s.attempts.dealWithMismatch(id, "reject");
    expect(s.attempts.due(600_000, Date.parse("2026-11-12T11:00:00Z"))).toEqual([]);
  });
});

describe("classify edges and the stored pairs", () => {
  it("touching ranges: a read that only abuts the assignment does not intersect it: the read is red, the assignment yellow", () => {
    expect(classify([[10, 20]], [[21, 25]])).toEqual({ m: [], x: [[21, 25]], u: [[10, 20]] });
  });
  it("a read swallowing the whole assignment: green inside, red on both sides, nothing yellow", () => {
    expect(classify([[10, 12]], [[5, 20]])).toEqual({ m: [[10, 12]], x: [[5, 9], [13, 20]], u: [] });
  });
  it("one-line overlap: the assigned rest is unread, the read rest is mismatched", () => {
    expect(classify([[1, 5]], [[5, 9]])).toEqual({ m: [[5, 5]], x: [[6, 9]], u: [[1, 4]] });
  });
});

describe("persistence as (start,end) pairs only", () => {
  let fx: Fixture;
  beforeEach(() => { fx = freshProject("pairs"); });
  afterEach(() => fx.cleanup());
  it("a closed attempt stores matched/mismatched/unread/read/edit pairs and no JSON; the numbers come back from the pairs", () => {
    const s = fx.store, send = s.obs.recordSend({ delegator: "b", peer: "p", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "b", "p", "2026-11-12T10:00:00Z");
    const c = s.attempts.close("p", "2026-11-12T10:01:00Z", { reads: [{ file: "/r/src/a.ts", ranges: [[3, 9]] }], edits: [{ file: "/r/src/a.ts", ranges: [[4, 5]] }] })!;
    const rows = fx.db.prepare("SELECT kind, start_line, end_line FROM code_attempt_range WHERE read_attempt_id = ? ORDER BY kind").all(c.id);
    expect(rows).toEqual([{ kind: "edit", start_line: 4, end_line: 5 }, { kind: "mismatched", start_line: 3, end_line: 9 }, { kind: "read", start_line: 3, end_line: 9 }]);
    expect(fx.db.prepare("SELECT sets_json FROM code_attempt WHERE read_attempt_id = ?").get(c.id)).toEqual({ sets_json: "{}" });
    const [f] = s.attempts.kinds(c.id);
    expect(f!.xEdit).toEqual([[4, 5]]);
  });
  it("a row from before the range table is converted once with the new definition, then its JSON is cleared", () => {
    const s = fx.store, send = s.obs.recordSend({ delegator: "b", peer: "L", refs: [], at: "2026-11-12T10:00:00Z" });
    s.attempts.open(send.send_id, "b", "L", "2026-11-12T10:00:00Z");
    const id = (fx.db.prepare("SELECT read_attempt_id AS id FROM code_attempt").get() as { id: number }).id;
    fx.db.prepare("UPDATE code_attempt SET ended_at = 'x', sets_json = ? WHERE read_attempt_id = ?").run(JSON.stringify({ "/r/a.ts": { a: [[1, 5]], read: [[3, 8]], edit: [] } }), id);
    const [f] = s.attempts.kinds(id);
    expect(f).toMatchObject({ m: [[3, 5]], x: [[6, 8]], u: [[1, 2]] });
    expect(fx.db.prepare("SELECT sets_json FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ sets_json: "{}" });
    expect(s.attempts.kinds(id)[0]!.x).toEqual([[6, 8]]);
  });
  it("every attempt alert message, closing alert or note, ends with both fetch tools and their purpose; other alerts do not", () => {
    const s = fx.store;
    s.obs.fireAttempt("boss", "p", "closed", "2026-11-12T10:00:00Z");
    s.obs.fireAttempt("boss", "p", "human pressed", "2026-11-12T10:00:01Z", "attempt_note");
    const [m] = s.obs.pendingAlerts();
    expect(m!.text).toContain("fetch_diagnosis returns"); expect(m!.text).toContain("fetch_read_attempt_details shows"); expect(m!.text).toContain("Code attempt update");
    expect(m!.text.split("fetch_diagnosis returns").length).toBe(2);   // once per message, however many items
  });
});

describe("defects found by the Creator (2026-11-12)", () => {
  let fx: Fixture;
  beforeEach(() => { fx = freshProject("defects"); });
  afterEach(() => fx.cleanup());
  it("a file the delegation assigned counts when read, whatever its extension; an unassigned non-code file still does not", () => {
    const sets: Sets = { "/r/ci/compose.ci.yml": { a: [[1, 5]], read: [], edit: [] } };
    mergeTouches(sets, { reads: [{ file: "/r/ci/compose.ci.yml", ranges: [[1, 5]] }, { file: "/r/notes.log", ranges: [[1, 9]] }], edits: [] }, []);
    expect(compute(sets).totals).toMatchObject({ m_lines: 5, x_lines: 0, u_lines: 0 });
    expect(Object.keys(sets)).toEqual(["/r/ci/compose.ci.yml"]);
  });
  it("a second delegation to a Receiver that owes a report joins its open attempt (no new attempt); another Receiver's attempt is separate; one report closes the attempt", () => {
    const s = fx.store, mk = (peer: string, at: string) => { const send = s.obs.recordSend({ delegator: "b", peer, refs: [], at }); s.attempts.open(send.send_id, "b", peer, at); return send.send_id; };
    mk("p", "2026-11-12T10:00:00Z"); mk("q", "2026-11-12T10:00:01Z"); const second = mk("p", "2026-11-12T10:05:00Z");
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt").get()).toEqual({ n: 2 });
    expect(fx.db.prepare("SELECT send_id FROM code_attempt_send WHERE read_attempt_id = 1").all()).toEqual([{ send_id: second }]);
    const c = s.attempts.close("p", "2026-11-12T10:09:00Z", undefined)!;
    expect(c.id).toBe(1);
    const rows = fx.db.prepare("SELECT read_attempt_id AS id, ended_at, superseded_by FROM code_attempt ORDER BY id").all();
    expect(rows).toEqual([{ id: 1, ended_at: "2026-11-12T10:09:00Z", superseded_by: null }, { id: 2, ended_at: null, superseded_by: null }]);
  });
});

describe("code of a file that is in no working tree (Attempt 11 bug: 'not on this machine')", () => {
  it("is read from the registered head ref by the longest path tail, and stays null when no ref has it or no ref is set", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "gitfile-"));
    const git = (...a: string[]) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
    git("init", "-q", "-b", "main"); fs.mkdirSync(path.join(d, "src/x"), { recursive: true }); fs.writeFileSync(path.join(d, "src/x/c.py"), "one\ntwo\n");
    git("add", "."); git("commit", "-qm", "c"); git("branch", "other"); git("rm", "-q", "-r", "src"); git("commit", "-qm", "gone");   // main no longer has it, other does
    expect(textFromGit("/elsewhere/repo/src/x/c.py", [{ path: d, ref: "other" }])).toBe("one\ntwo\n");
    expect(textFromGit("/elsewhere/repo/src/x/c.py", [{ path: d, ref: "main" }])).toBeNull();
    expect(textFromGit("/elsewhere/repo/src/x/c.py", [{ path: d, ref: null }])).toBeNull();
    fs.rmSync(d, { recursive: true, force: true });
  });
});

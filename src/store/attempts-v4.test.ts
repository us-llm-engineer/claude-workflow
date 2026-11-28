// Replay wording, trace links, healing of rows stored by an older build, edit location across repositories.
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { mergeTouches } from "./attempts.js";

function fakeQr(docs: Record<string, { path: string; out: string }>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakeqr4-"));
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(docs));
  const bin = path.join(dir, "qr");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const d = JSON.parse(require("fs").readFileSync(__dirname + "/data.json", "utf8")), [cmd, ref] = process.argv.slice(2);
if (cmd === "doc") { for (const [n, v] of Object.entries(d)) console.log([n, "ok", "1 bytes", "abc", v.path].join("\\t")); }
else { const v = d[ref.slice(0, ref.lastIndexOf("~"))]; if (!v) { console.error("qr: no document"); process.exit(1); }
  if (cmd === "read") process.stdout.write("# " + ref + " (9 chars)\\n" + v.out); else console.log("[]"); }
`, { mode: 0o755 });
  return bin;
}
const saved = process.env.CW_QR;
let fx: Fixture;
beforeEach(() => { fx = freshProject("att4"); });
afterEach(() => { fx.cleanup(); if (saved === undefined) delete process.env.CW_QR; else process.env.CW_QR = saved; });

const block = (from: number, to: number) => `@@ lines ${from}-${to} @@\n` + Array.from({ length: to - from + 1 }, (_, i) => `l${from + i}`).join("\n") + "\n";
const U_A = "11111111", U_B = "22222222";

function twoTraceAttempt(): number {
  process.env.CW_QR = fakeQr({ "DOC-A": { path: "/w/payments/pd.py", out: block(10, 50) }, "DOC-B": { path: "/w/payments/fraud.py", out: block(1, 30) } });
  const s = fx.store;
  const send = s.obs.recordSend({ delegator: "mgr", peer: "c1", refs: [{ doc: "DOC-A", uuid: U_A }, { doc: "DOC-B", uuid: U_B }], at: "2026-11-13T10:00:00Z" });
  s.attempts.open(send.send_id, "mgr", "c1", "2026-11-13T10:00:00Z");
  const c = s.attempts.close("c1", "2026-11-13T10:05:00Z", { reads: [{ file: "/w/payments/pd.py", ranges: [[10, 39]] }, { file: "/w/payments/fraud.py", ranges: [[1, 30]] }, { file: "/w/payments/other.py", ranges: [[5, 9]] }], edits: [] })!;
  return c.id;
}

describe("replay text", () => {
  it("names each unread range with its own trace, and not the trace that was fully read", () => {
    const s = fx.store, id = twoTraceAttempt();
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "unread block carries the invariant", brief_change: "none" });
    const t = s.attempts.pendingReplays()[0]!.text;
    expect(t).toContain("Unread: you did not read these assigned lines"); expect(t).toContain(`DOC-A~${U_A} (w/payments/pd.py): lines 40-50`);
    expect(t).not.toContain(`DOC-B~${U_B}`);
  });
  it("outside-assignment lines are worded as read-but-not-assigned, not as 'differ'", () => {
    const s = fx.store, id = twoTraceAttempt();
    s.attempts.dealWithMismatch(id, "replay");
    const t = s.attempts.pendingReplays()[0]!.text;
    expect(t).toContain("Outside the assignment: you read these lines, which no assigned trace covers");
    expect(t).toContain("payments/other.py: lines 5-9");
    expect(t).not.toContain("differ");
  });
  it("carries the manager's reason (sanitised, cut), and asks only about what is there", () => {
    const s = fx.store, id = twoTraceAttempt();
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "needs `the` invariant <b>read</b> " + "x".repeat(400), brief_change: "none" });
    const t = s.attempts.pendingReplays()[0]!.text;
    const why = t.split("\n").find((l) => l.startsWith("Why this is asked:"))!;
    expect(why).toBeTruthy(); expect(why).not.toMatch(/[`<>]/); expect(why.length).toBeLessThan(230);
    expect(t).toContain("read the lines named above, then say for each outside range why you needed it");
  });
  it("without a reason there is no 'Why' line; a nothing-to-compare attempt asks for the traces, not for 'unread lines'", () => {
    const s = fx.store;
    process.env.CW_QR = fakeQr({ "DOC-A": { path: "/w/payments/pd.py", out: block(10, 50) } });
    const send = s.obs.recordSend({ delegator: "mgr", peer: "c2", refs: [{ doc: "DOC-A", uuid: U_A }], at: "2026-11-13T10:00:00Z" });
    s.attempts.open(send.send_id, "mgr", "c2", "2026-11-13T10:00:00Z");
    const c = s.attempts.close("c2", "2026-11-13T10:02:00Z", { reads: [], edits: [] })!;
    s.attempts.dealWithMismatch(c.id, "replay");
    const t = s.attempts.pendingReplays().find((r) => r.id === c.id)!.text;
    expect(t).not.toContain("Why this is asked");
    expect(t).toContain(`DOC-A~${U_A}`);
    expect(t).not.toContain("Outside the assignment");
  });
});

describe("alert spans", () => {
  it("the unread rest of a partly read trace is unread, and only reads outside every assignment are mismatched", () => {
    const s = fx.store, id = twoTraceAttempt();
    const t = s.attempts.alertText("c1", s.attempts.get(id)!.summary);
    expect(t).toContain("pd.py | unread: 40-50");
    expect(t).toContain("other.py | mismatched (read outside assignment): 5-9");
    expect(t).not.toContain("pd.py | mismatched");
  });
});

describe("rows stored by an older build", () => {
  it("an unread range that overlaps a stored read range is reclassified as matched, and the counts are healed", () => {
    const s = fx.store, id = twoTraceAttempt();
    const file = "/w/payments/pd.py";
    fx.db.prepare("DELETE FROM code_attempt_range WHERE read_attempt_id = ?").run(id);
    const ins = fx.db.prepare("INSERT INTO code_attempt_range (read_attempt_id, file, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)");
    ins.run(id, file, "read", 1, 200); ins.run(id, file, "unread", 1, 200);   // the stale shape late-code-review found
    fx.db.prepare("UPDATE code_attempt SET a_lines = 200, m_lines = 0, x_lines = 0, u_lines = 200 WHERE read_attempt_id = ?").run(id);
    const f = s.attempts.kinds(id).find((k) => k.file === file)!;
    expect(f.u).toEqual([]); expect(f.m).toEqual([[1, 200]]);
    const row = fx.db.prepare("SELECT a_lines, m_lines, u_lines FROM code_attempt WHERE read_attempt_id = ?").get(id);
    expect(row).toEqual({ a_lines: 200, m_lines: 200, u_lines: 0 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt_range WHERE read_attempt_id = ? AND kind = 'unread'").get(id)).toEqual({ n: 0 });
    expect(JSON.stringify(s.attempts.diagnose(id))).not.toContain("ASSIGNMENT_NOT_READ");
  });
  it("a correct attempt is not rewritten (the heal only fires on an overlap)", () => {
    const s = fx.store, id = twoTraceAttempt();
    const before = fx.db.prepare("SELECT file, kind, start_line, end_line FROM code_attempt_range WHERE read_attempt_id = ? ORDER BY 1,2,3").all(id);
    s.attempts.kinds(id);
    expect(fx.db.prepare("SELECT file, kind, start_line, end_line FROM code_attempt_range WHERE read_attempt_id = ? ORDER BY 1,2,3").all(id)).toEqual(before);
  });
  it("a diagnosis never prints an empty file list after 'outside the assignment'", () => {
    const s = fx.store, id = twoTraceAttempt();
    fx.db.prepare("UPDATE code_attempt SET x_edit_lines = 9 WHERE read_attempt_id = ?").run(id);   // count says edits outside, ranges say none
    const text = JSON.stringify(s.attempts.diagnose(id));
    expect(text).toContain("EDITED_OUTSIDE_ASSIGNMENT");
    expect(text).not.toMatch(/outside the assignment: \./);
  });
});

describe("an edit snippet and two repositories with the same file name", () => {
  it("is found in the second repository; a snippet found nowhere is unlocated, never line 1", () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "repoA-")), b = fs.mkdtempSync(path.join(os.tmpdir(), "repoB-"));
    fs.writeFileSync(path.join(a, "Makefile"), Array.from({ length: 267 }, (_, i) => `a${i}`).join("\n") + "\n");
    fs.writeFileSync(path.join(b, "Makefile"), "x\ny\nTARGET1\nTARGET2\nz\n");
    const notes: string[] = [];
    const hit = mergeTouches({}, { reads: [], edits: [{ file: "/elsewhere/Makefile", snippets: ["TARGET1\nTARGET2"] }] }, [a, b], notes);
    const key = Object.keys(hit)[0]!;
    expect(hit[key]!.edit).toEqual([[3, 4]]); expect(notes).toEqual([]);
    const notes2: string[] = [];
    const miss = mergeTouches({}, { reads: [], edits: [{ file: "/elsewhere/Makefile", snippets: ["l1\nl2\nl3"] }] }, [a, b], notes2);
    expect(miss[Object.keys(miss)[0]!]!.edit).toEqual([]); expect(notes2).toEqual(["edit_unlocated"]);
  });
});

function staleAttempt(): number {
  const id = twoTraceAttempt();
  fx.db.prepare("DELETE FROM code_attempt_range WHERE read_attempt_id = ?").run(id);
  const ins = fx.db.prepare("INSERT INTO code_attempt_range (read_attempt_id, file, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)");
  ins.run(id, "/w/payments/pd.py", "read", 1, 200); ins.run(id, "/w/payments/pd.py", "unread", 1, 200);
  fx.db.prepare("UPDATE code_attempt SET a_lines = 200, m_lines = 0, x_lines = 0, u_lines = 200, x_edit_lines = 0, edit_lines = 0 WHERE read_attempt_id = ?").run(id);
  return id;
}

describe("the first diagnosis after a heal uses the healed counts", () => {
  it("fetch_diagnosis on a stale attempt, with no earlier read of its ranges, says good enough", () => {
    const s = fx.store, id = staleAttempt();
    const d = s.attempts.diagnose(id) as { result: string };
    expect(d.result).toBe("good enough");
  });
  it("the alert text and deal_with_mismatch also see the healed numbers", () => {
    const s = fx.store, id = staleAttempt();
    expect(s.attempts.alertText("c1", s.attempts.get(id)!.summary)).toContain("Matched (good enough)");
    const id2 = staleAttempt();
    expect((s.attempts.dealWithMismatch(id2, "reject", [], { reason: "checked the diff, fine", brief_change: "none" }) as { result: string }).result).toMatch(/nothing to do/);
  });
  it("listing the queue heals every stale attempt once, so a count never shows the stale figure", () => {
    const s = fx.store, id = staleAttempt();
    s.attempts.openDecisions();
    expect(fx.db.prepare("SELECT u_lines FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ u_lines: 0 });
  });
});

describe("amending the note of a verified attempt", () => {
  const verified = () => {
    const s = fx.store, id = twoTraceAttempt();
    s.attempts.dealWithMismatch(id, "reject", [], { reason: "no qr read, diff is fine", brief_change: "under_assigned" });
    return id;
  };
  it("appends a time-stamped correction, keeps the old note, and keeps brief_change when none is given", () => {
    const s = fx.store, id = verified();
    const r = s.attempts.dealWithMismatch(id, "amend", [], { reason: "the earlier note rested on stale rows; 90% matched", brief_change: "none" }) as { result: string; recorded: { reason: string; brief_change: string } };
    expect(r.result).toContain("correction appended");
    const row = fx.db.prepare("SELECT decision_reason, brief_change, verdict FROM code_attempt WHERE read_attempt_id = ?").get(id) as { decision_reason: string; brief_change: string; verdict: string };
    expect(row.decision_reason).toContain("no qr read, diff is fine"); expect(row.decision_reason).toMatch(/\[correction \d{4}-\d\d-\d\d \d\d:\d\dZ\] the earlier note rested/);
    expect(row.brief_change).toBe("under_assigned"); expect(row.verdict).toBe("verified");
  });
  it("a new brief_change replaces the old; a second amend appends again", () => {
    const s = fx.store, id = verified();
    s.attempts.dealWithMismatch(id, "amend", [], { reason: "first correction, long enough", brief_change: "over_assigned" });
    s.attempts.dealWithMismatch(id, "amend", [], { reason: "second correction, long enough", brief_change: "none" });
    const row = fx.db.prepare("SELECT decision_reason, brief_change FROM code_attempt WHERE read_attempt_id = ?").get(id) as { decision_reason: string; brief_change: string };
    expect(row.brief_change).toBe("over_assigned"); expect(row.decision_reason.match(/\[correction/g)).toHaveLength(2);
  });
  it("is refused (nothing changes) on an undecided attempt, and without a reason", () => {
    const s = fx.store, id = twoTraceAttempt();
    expect(() => s.attempts.dealWithMismatch(id, "amend", [], { reason: "a reason that is long enough", brief_change: "none" })).toThrow(/no recorded decision/);
    expect(fx.db.prepare("SELECT decision_reason FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ decision_reason: null });
    const v = verified();
    expect(() => s.attempts.dealWithMismatch(v, "amend")).toThrow(/needs a reason/);
  });
  it("reject on a verified attempt now points to amend", () => {
    const s = fx.store, id = verified();
    expect((s.attempts.dealWithMismatch(id, "reject") as { result: string }).result).toContain("action=amend");
  });
});

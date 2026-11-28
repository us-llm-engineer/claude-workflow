// Verification rule, little mismatch alert, replay that re-opens its attempt, replay history, re-queue rules, unread guard.
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

function fakeQr(docs: Record<string, { path: string; out: string }>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakeqr6-"));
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
const block = (from: number, to: number) => `@@ lines ${from}-${to} @@\n` + Array.from({ length: to - from + 1 }, (_, i) => `l${from + i}`).join("\n") + "\n";
const saved = process.env.CW_QR;
let fx: Fixture;
beforeEach(() => { fx = freshProject("att6"); process.env.CW_QR = fakeQr({ "DOC-A": { path: "/w/payments/pd.py", out: block(10, 50) } }); });
afterEach(() => { fx.cleanup(); if (saved === undefined) delete process.env.CW_QR; else process.env.CW_QR = saved; });

type T = { file: string; ranges?: [number, number][]; created?: boolean };
let at0 = Date.parse("2026-11-13T10:00:00Z");
function report(peer: string, reads: T[], edits: T[] = [], assign = true): number {
  const s = fx.store, t = new Date(at0).toISOString();
  const send = s.obs.recordSend({ delegator: "mgr", peer, refs: assign ? [{ doc: "DOC-A", uuid: "11111111" }] : [], at: t });
  s.attempts.open(send.send_id, "mgr", peer, t);
  at0 += 120_000;
  return s.attempts.close(peer, new Date(at0).toISOString(), { reads, edits } as never)!.id;
}
const row = (id: number) => fx.db.prepare("SELECT verdict, a_lines, m_lines, x_lines, u_lines, ended_at, replays FROM code_attempt WHERE read_attempt_id = ?").get(id) as { verdict: string; a_lines: number; m_lines: number; x_lines: number; u_lines: number; ended_at: string | null; replays: number };
const full = [{ file: "/w/payments/pd.py", ranges: [[10, 50]] as [number, number][] }];

describe("automatic verification: no Unread, under 10 Mismatched, no edit problem", () => {
  it("a clean reading is verified; 9 mismatched lines still are, 10 are not", () => {
    expect(row(report("a1", full)).verdict).toBe("verified");
    expect(row(report("a2", [...full, { file: "/w/x.py", ranges: [[1, 9]] }])).verdict).toBe("verified");
    expect(row(report("a3", [...full, { file: "/w/x.py", ranges: [[1, 10]] }])).verdict).toBe("in_queue");
  });
  it("one Unread line is never verified, and the alert is act-now", () => {
    const id = report("b1", [{ file: "/w/payments/pd.py", ranges: [[10, 49]] }]);
    expect(row(id)).toMatchObject({ verdict: "in_queue", u_lines: 1, m_lines: 40 });
    expect(fx.store.attempts.alertSeverity(id)).toBe("act-now");
  });
  it("an edit outside the assignment, a blind edit and rework each block verification; a missing test does not", () => {
    expect(row(report("c1", full, [{ file: "/w/other/fraud.py", ranges: [[12, 12]] }])).verdict).toBe("in_queue");      // edited outside the assignment
    expect(row(report("c2", full, [{ file: "/w/payments/pd.py", ranges: [[20, 21]] }])).verdict).toBe("verified");          // read first, in the assignment, no test touched: only a note
    expect(row(report("c2", full, [{ file: "/w/payments/pd.py", ranges: [[20, 21]] }])).verdict).toBe("in_queue");          // second attempt rewrites the same lines: rework
    const blind = report("c3", [{ file: "/w/payments/pd.py", ranges: [[10, 30]] }, ...[]], [{ file: "/w/payments/pd.py", ranges: [[40, 41]] }]);   // edits lines it never read (and leaves 31-50 unread)
    expect(row(blind).verdict).toBe("in_queue");
  });
});

describe("little mismatch alert", () => {
  it("is not a flag: Matched (good enough), verified automatically, with the count and at most 4 lines of code", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lm-")), "x.py"); fs.writeFileSync(f, Array.from({ length: 9 }, (_, i) => `code line ${i + 1} with \`ticks\``).join("\n"));
    const id = report("d1", [...full, { file: f, ranges: [[1, 9]] }]);
    const t = fx.store.attempts.alertText("d1", fx.store.attempts.get(id)!.summary, { roots: [], repos: [] });
    expect(t).toContain("Matched (good enough)"); expect(t).toContain("Verified automatically");
    expect(t).toContain("9 lines of code have been read but mismatched. Pre-view:");
    const code = t.split("```code\n")[1]!.split("\n```")[0]!.split("\n");
    expect(code).toHaveLength(4); expect(code[0]).toContain("code line 1"); expect(code.join("")).not.toContain("`");
  });
});

describe("replay re-opens its attempt", () => {
  const first = () => report("r1", [{ file: "/w/payments/pd.py", ranges: [[10, 39]] }, { file: "/w/other.py", ranges: [[5, 9]] }]);
  it("delivery re-opens it as resent with the old counts; the duration keeps running until the coder reports", () => {
    const s = fx.store, id = first();
    expect(row(id)).toMatchObject({ verdict: "in_queue", m_lines: 30, u_lines: 11, x_lines: 5 });
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "unread block 40-50 holds the invariant", brief_change: "none" });
    expect(s.attempts.pendingReplays().map((r) => r.id)).toEqual([id]);
    s.attempts.replaySent(id);
    expect(row(id)).toMatchObject({ verdict: "resent", ended_at: null, m_lines: 30, u_lines: 11, x_lines: 5, replays: 1 });
    expect(s.attempts.pendingReplays()).toEqual([]);
  });
  it("a later manager message joins the re-opened attempt; the report recomputes Unread and Mismatched from the replay's reads, keeps Matched", () => {
    const s = fx.store, id = first();
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "unread block 40-50 holds the invariant", brief_change: "none" });
    s.attempts.replaySent(id);
    const t = new Date(at0 + 60_000).toISOString();
    const extra = s.obs.recordSend({ delegator: "mgr", peer: "r1", refs: [], at: t });
    s.attempts.open(extra.send_id, "mgr", "r1", t);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt WHERE peer = 'r1'").get()).toEqual({ n: 1 });
    const c = s.attempts.close("r1", new Date(at0 + 300_000).toISOString(), { reads: [{ file: "/w/payments/pd.py", ranges: [[40, 50]] }], edits: [] })!;
    expect(c.id).toBe(id);
    expect(row(id)).toMatchObject({ m_lines: 41, u_lines: 0, x_lines: 0, verdict: "verified", replays: 1 });   // the old stray read of other.py is forgotten
  });
  it("a replay's new stray reads are the only Mismatched; a section still unread stays Unread and the attempt stays in the queue", () => {
    const s = fx.store, id = first();
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "unread block 40-50 holds the invariant", brief_change: "none" });
    s.attempts.replaySent(id);
    s.attempts.close("r1", new Date(at0 + 300_000).toISOString(), { reads: [{ file: "/w/payments/pd.py", ranges: [[40, 45]] }, { file: "/w/y.py", ranges: [[1, 12]] }], edits: [] });
    expect(row(id)).toMatchObject({ m_lines: 36, u_lines: 5, x_lines: 12, verdict: "in_queue" });
  });
  it("the history holds entry 0 (first report) and entry 1 (after the replay) with the message sent, counts and edit checks", () => {
    const s = fx.store, id = first();
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "unread block 40-50 holds the invariant", brief_change: "none" });
    s.attempts.replaySent(id);
    s.attempts.close("r1", new Date(at0 + 300_000).toISOString(), { reads: [{ file: "/w/payments/pd.py", ranges: [[40, 50]] }], edits: [{ file: "/w/payments/pd.py", ranges: [[41, 42]] }] });
    const h = s.attempts.replayHistory(id);
    expect(h.map((e) => e.no)).toEqual([0, 1]);
    expect(h[0]).toMatchObject({ message: null, lines: { matched: 30, unread: 11, mismatched: 5 } });
    expect(h[1]!.message).toContain("Replay of read attempt"); expect(h[1]!.message).toContain("DOC-A~11111111 (w/payments/pd.py): lines 40-50");
    expect(h[1]).toMatchObject({ reason: "unread block 40-50 holds the invariant", actor: "delegator", lines: { matched: 41, unread: 0, mismatched: 0 } });
    expect(h[1]!.edits).toMatchObject({ edit_lines: 2, blind: 0, outside: 0 });
  });
  it("a replay waits while the coder owes a report (it would join that attempt) and goes out when the coder has none", () => {
    const s = fx.store, id = first();
    s.attempts.dealWithMismatch(id, "replay", [], { reason: "unread block 40-50 holds the invariant", brief_change: "none" });
    const t = new Date(at0 + 1000).toISOString(); const send = s.obs.recordSend({ delegator: "mgr", peer: "r1", refs: [], at: t });
    s.attempts.open(send.send_id, "mgr", "r1", t);   // a new attempt is open
    expect(s.attempts.pendingReplays()).toEqual([]);
    s.attempts.close("r1", new Date(at0 + 5000).toISOString(), { reads: [], edits: [] });
    expect(s.attempts.pendingReplays().map((r) => r.id)).toEqual([id]);
  });
});

describe("re-queue rules and the unread guard", () => {
  it("re-queue clears the replay history; the latest numbers become Replay 0; it is refused unless verified or resent, and on an open attempt", () => {
    const s = fx.store, id = report("q1", full);
    expect(row(id).verdict).toBe("verified");
    s.attempts.dealWithMismatch(id, "requeue", [], { reason: "human doubts the automatic verification", brief_change: "none" }, { actor: "human" });
    expect(row(id).verdict).toBe("in_queue");
    expect(s.attempts.replayHistory(id)).toHaveLength(1); expect(s.attempts.replayHistory(id)[0]).toMatchObject({ no: 0, lines: { matched: 41 } });
    expect(() => s.attempts.dealWithMismatch(id, "requeue", [], { reason: "again for no reason at all", brief_change: "none" })).toThrow(/only for verified or resent/);
  });
  it("a reject of an attempt with Unread lines must name them (the tool refuses a vague reason, a human is exempt)", () => {
    const s = fx.store, id = report("g1", [{ file: "/w/payments/pd.py", ranges: [[10, 30]] }]);
    expect(() => s.attempts.unreadGuard(id, "looks fine to me, approving it")).toThrow(/Unread/);
    expect(() => s.attempts.unreadGuard(id, "lines 31-50 only repeat the docstring, diff does not touch them")).not.toThrow();
    expect(() => s.attempts.unreadGuard(report("g2", full), "looks fine to me, approving it")).not.toThrow();   // nothing unread
  });
});

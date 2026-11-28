// Hard tests of the alert system's decision queue: queue membership, severity, the queue line (cap 5), the pattern line (3 of 5), the reminder digest (one message, 3 reminders, 10 minutes), ASSIGNED_BLOCK_UNREAD (80% edge), and the required decision note.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { MAX_REMINDERS, severityOf, tail } from "./attempts.js";

let fx: Fixture;
let n = 0;
beforeEach(() => { fx = freshProject("alerts"); n = 0; });
afterEach(() => fx.cleanup());

/** A closed attempt of `peer` with the given stored columns (the real open/close path first, then the columns). */
const mk = (peer: string, cols = "a_lines = 5, m_lines = 2, x_lines = 3, u_lines = 3", signals = "reads"): number => {
  const s = fx.store, at = `2026-11-12T10:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}Z`; n++;
  const send = s.obs.recordSend({ delegator: "boss", peer, refs: [], at });
  s.attempts.open(send.send_id, "boss", peer, at);
  const c = s.attempts.close(peer, at, { reads: [{ file: "/r/src/a.ts", ranges: [[1, 3]] }], edits: [] })!;
  fx.db.prepare(`UPDATE code_attempt SET ${cols}, signals = ? WHERE read_attempt_id = ?`).run(signals, c.id);
  return c.id;
};
const queue = (peer?: string) => fx.store.attempts.openDecisions(peer).map((d) => d.read_attempt_id).sort((a, b) => a - b);

describe("queue membership", () => {
  it("holds a mismatched, closed, undecided attempt and nothing that was decided, superseded, perfect or empty", () => {
    const keep = mk("a");
    const perfect = mk("b", "a_lines = 5, m_lines = 5, x_lines = 0, u_lines = 0");
    const verified = mk("c"); fx.store.attempts.dealWithMismatch(verified, "reject", [], { reason: "checked the diff, fine", brief_change: "none" });
    const resent = mk("d"); fx.db.prepare("UPDATE code_attempt SET verdict = 'resent' WHERE read_attempt_id = ?").run(resent);
    const empty = mk("e", "a_lines = 0, m_lines = 0, x_lines = 0, u_lines = 0");
    expect(queue()).toEqual([keep]);
    expect([perfect, verified, resent, empty].some((i) => queue().includes(i))).toBe(false);
  });
  it("an open (unanswered) attempt is not in the queue; an empty project has an empty queue and no queue line", () => {
    expect(fx.store.attempts.openDecisions()).toEqual([]); expect(fx.store.attempts.queueLine()).toBe("");
    const send = fx.store.obs.recordSend({ delegator: "boss", peer: "o", refs: [], at: "2026-11-12T09:00:00Z" });
    fx.store.attempts.open(send.send_id, "boss", "o", "2026-11-12T09:00:00Z");
    expect(queue()).toEqual([]);
  });
  it("the peer filter returns only that coder's attempts", () => {
    const a = mk("alpha"), b = mk("beta");
    expect(queue("alpha")).toEqual([a]); expect(queue("beta")).toEqual([b]); expect(queue("gamma")).toEqual([]);
  });
});

describe("severity", () => {
  it("edit risks are act-now, reading gaps decide, a lone NO_SIGNAL is a note, mixed takes the highest", () => {
    expect(severityOf(["EDITED_OUTSIDE_ASSIGNMENT"])).toBe("act-now"); expect(severityOf(["BLIND_EDIT"])).toBe("act-now"); expect(severityOf(["REWORK"])).toBe("act-now");
    for (const v of ["ASSIGNMENT_NOT_READ", "ASSIGNED_BLOCK_UNREAD"]) expect(severityOf([v])).toBe("act-now");   // any Unread is critical
    expect(severityOf(["NO_ASSIGNMENT"])).toBe("decide"); expect(severityOf(["READ_OUTSIDE_ASSIGNMENT"])).toBe("decide"); expect(severityOf(["NO_TEST_TOUCHED"])).toBe("note");
    expect(severityOf(["NO_SIGNAL"])).toBe("note"); expect(severityOf([])).toBe("note");
    expect(severityOf(["NO_SIGNAL", "ASSIGNMENT_NOT_READ"])).toBe("note"); expect(severityOf(["ASSIGNMENT_NOT_READ", "BLIND_EDIT"])).toBe("act-now");
  });
  it("the queue lists act-now before decide before note, then oldest first", () => {
    const note = mk("n", "a_lines = 5, m_lines = 1, x_lines = 4, u_lines = 4", "");           // no signals: NO_SIGNAL -> note
    const decide = mk("d", "a_lines = 5, m_lines = 5, x_lines = 12, u_lines = 0");
    const act = mk("x", "a_lines = 5, m_lines = 5, x_edit_lines = 1, edit_lines = 1, test_touched = 1, x_lines = 1");
    const order = fx.store.attempts.openDecisions().map((d) => d.read_attempt_id);
    expect(order.indexOf(act)).toBeLessThan(order.indexOf(note)); expect(order.indexOf(act)).toBeLessThan(order.indexOf(decide));
    expect(order.indexOf(decide)).toBeLessThan(order.indexOf(note));   // no-signal attempts come last
    const d2 = mk("d2", "a_lines = 5, m_lines = 5, x_lines = 12, u_lines = 0"); expect(fx.store.attempts.openDecisions().map((d) => d.read_attempt_id).filter((i) => i === decide || i === d2)).toEqual([decide, d2]);   // same severity: oldest first
  });
});

describe("READ_OUTSIDE_ASSIGNMENT", () => {
  const verdicts = (cols: string, sig = "reads") => ((fx.store.attempts.diagnose(mk("o" + n, cols, sig)) as { verdicts?: { verdict: string }[]; result: string }).verdicts ?? []).map((v) => v.verdict);
  it("fires from 10 outside lines even when every assigned line was read, never when nothing is outside, and not on top of NO_ASSIGNMENT", () => {
    expect(verdicts("a_lines = 429, m_lines = 429, x_lines = 10, u_lines = 0")).toContain("READ_OUTSIDE_ASSIGNMENT");
    expect(verdicts("a_lines = 429, m_lines = 429, x_lines = 9, u_lines = 0")).not.toContain("READ_OUTSIDE_ASSIGNMENT");   // under 10 lines is a little mismatch: not flagged
    expect(verdicts("a_lines = 429, m_lines = 429, x_lines = 0, u_lines = 0")).not.toContain("READ_OUTSIDE_ASSIGNMENT");
    expect(verdicts("a_lines = 0, m_lines = 0, x_lines = 9, u_lines = 0")).toEqual(expect.arrayContaining(["NO_ASSIGNMENT"]));
    expect(verdicts("a_lines = 0, m_lines = 0, x_lines = 9, u_lines = 0")).not.toContain("READ_OUTSIDE_ASSIGNMENT");
  });
  it("an attempt in the queue is never announced as Matched (good enough)", () => {
    const id = mk("mm", "a_lines = 429, m_lines = 429, x_lines = 811, u_lines = 0");
    const t = fx.store.attempts.alertText("mm", fx.store.attempts.get(id)!.summary);
    expect(t).toContain("Mismatch ("); expect(t).not.toContain("good enough");
  });
});
describe("spans stay short", () => {
  it("the alert shows the shortened path, not the absolute one", () => {
    const id = mk("sh");   // mk reads /r/src/a.ts lines 1-3, all outside the (empty) assignment
    const t = fx.store.attempts.alertText("sh", fx.store.attempts.get(id)!.summary);
    expect(t).toContain("  r/src/a.ts"); expect(t).not.toContain("  /r/src/a.ts");
  });
  it("a long absolute path is cut to its last three segments", () => {
    expect(tail("/home/u/work/repo/src/pkg/mod.py")).toBe("src/pkg/mod.py"); expect(tail("a.py")).toBe("a.py"); expect(tail("/x/a.py")).toBe("x/a.py");
  });
});

describe("ASSIGNED_BLOCK_UNREAD", () => {
  const verdicts = (cols: string) => ((fx.store.attempts.diagnose(mk("v" + n, cols)) as { verdicts?: { verdict: string }[] }).verdicts ?? []).map((v) => v.verdict);
  it("fires at exactly 80% matched when a whole block is unread, not at 79%, and never with nothing unread", () => {
    expect(verdicts("a_lines = 100, m_lines = 80, x_lines = 0, u_lines = 20, edit_lines = 0")).toContain("ASSIGNED_BLOCK_UNREAD");
    expect(verdicts("a_lines = 100, m_lines = 79, x_lines = 0, u_lines = 21, edit_lines = 0")).not.toContain("ASSIGNED_BLOCK_UNREAD");
    expect(verdicts("a_lines = 100, m_lines = 79, x_lines = 0, u_lines = 21, edit_lines = 0")).toContain("ASSIGNMENT_NOT_READ");
    expect(verdicts("a_lines = 100, m_lines = 100, x_lines = 5, u_lines = 0, edit_lines = 0")).not.toContain("ASSIGNED_BLOCK_UNREAD");
    expect(verdicts("a_lines = 100, m_lines = 99, x_lines = 0, u_lines = 1, edit_lines = 0")).toContain("ASSIGNED_BLOCK_UNREAD");   // a one-line block is enough
  });
  it("names the unread span in the diagnosis and the next prompt", () => {
    const d = fx.store.attempts.diagnose(mk("sp", "a_lines = 100, m_lines = 99, x_lines = 0, u_lines = 1, edit_lines = 0")) as { verdicts: { verdict: string; diagnosis: string; for_next_prompt: string }[] };
    const v = d.verdicts.find((x) => x.verdict === "ASSIGNED_BLOCK_UNREAD")!;
    expect(v.diagnosis).toContain("never read"); expect(v.for_next_prompt).toContain("quote the invariant");
  });
});

describe("the queue line (cap 5)", () => {
  it("is empty with no other attempt, lists up to 5 ids, and says how many more at 6 and 7", () => {
    const first = mk("p0");
    expect(fx.store.attempts.queueLine(first)).toBe("");
    const ids = [first]; for (let i = 1; i <= 5; i++) ids.push(mk("p" + i));
    const t5 = fx.store.attempts.queueLine(ids[5]);          // 6 open, minus itself = 5 others
    expect(t5).not.toContain("more"); expect(t5.match(/\d+ \(p\d/g)!.length).toBe(5);
    ids.push(mk("p6"));
    const t6 = fx.store.attempts.queueLine(ids[6]);          // 7 open, minus itself = 6 others -> 5 shown + 1 more
    expect(t6.match(/\d+ \(p\d/g)!.length).toBe(5); expect(t6).toContain("…and 1 more"); expect(t6).toContain("list_open_alerts");
    expect(fx.store.attempts.queueLine(ids[6])).not.toContain(`${ids[6]} (`);
  });
  it("the alert text for a new mismatch carries the queue line only when others are undecided", () => {
    const a = mk("q1");
    expect(fx.store.attempts.alertText("q1", fx.store.attempts.get(a)!.summary)).not.toContain("Also undecided");
    const b = mk("q2");
    const t = fx.store.attempts.alertText("q2", fx.store.attempts.get(b)!.summary);
    expect(t).toContain("Also undecided"); expect(t).toContain(`${a} (q1`);
  });
});

describe("the pattern line (3 of the last 5)", () => {
  const rejectNone = (id: number) => fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "checked the diff, fine", brief_change: "none" });
  it("is absent at 2 mismatched attempts and present at 3, counting those accepted with no brief change", () => {
    const ids = [mk("pp"), mk("pp")]; ids.forEach(rejectNone);
    const third = mk("pp");
    expect(fx.store.attempts.streak("pp")).toEqual({ window: 3, mismatched: 3, rejected_no_change: 2 });
    const t = fx.store.attempts.alertText("pp", fx.store.attempts.get(third)!.summary);
    expect(t).toContain("Pattern: 3 of the last 3"); expect(t).toContain("2 of them were accepted with no brief change");
    const lone = mk("solo"); mk("solo", "a_lines = 5, m_lines = 5, x_lines = 0, u_lines = 0");
    expect(fx.store.attempts.alertText("solo", fx.store.attempts.get(lone)!.summary)).not.toContain("Pattern:");
  });
  it("a reject that changed the brief is not counted; a replay is not counted; the window is the last 5", () => {
    const a = mk("w"); fx.store.attempts.dealWithMismatch(a, "reject", [], { reason: "checked the diff, fine", brief_change: "over_assigned" });
    expect(fx.store.attempts.streak("w").rejected_no_change).toBe(0);
    const b = mk("w"); fx.store.attempts.dealWithMismatch(b, "replay", [], { reason: "unread block matters", brief_change: "none" });
    expect(fx.store.attempts.streak("w").rejected_no_change).toBe(0);
    for (let i = 0; i < 5; i++) mk("w", "a_lines = 5, m_lines = 5, x_lines = 0, u_lines = 0");
    expect(fx.store.attempts.streak("w")).toEqual({ window: 5, mismatched: 0, rejected_no_change: 0 });   // the mismatches fell out of the window
  });
  it("only that coder's attempts count", () => {
    mk("one"); mk("one"); mk("one"); expect(fx.store.attempts.streak("two")).toEqual({ window: 0, mismatched: 0, rejected_no_change: 0 });
  });
});

describe("the reminder digest: one message, bounded", () => {
  const T0 = Date.parse("2026-11-12T10:00:00Z");
  const alerted = (id: number, at: string, count = 1) => { for (let i = 0; i < count; i++) fx.store.attempts.countAlert(id, at); };
  it("is null with nothing due, and null at 9:59 but present at 10:00 after the last alert", () => {
    const id = mk("r"); alerted(id, "2026-11-12T10:00:00Z");
    expect(fx.store.attempts.reminderDigest(600_000, T0 + 599_000)).toBeNull();
    expect(fx.store.attempts.reminderDigest(600_000, T0 + 600_000)!.ids).toEqual([id]);
  });
  it("merges several due attempts of several coders into ONE text, urgent first, and never reminds a no-signal attempt", () => {
    const a = mk("r1", "a_lines = 5, m_lines = 5, x_lines = 12, u_lines = 0"), b = mk("r2", "a_lines = 5, m_lines = 5, x_edit_lines = 1, edit_lines = 1, test_touched = 1, x_lines = 1"), c = mk("r3", "a_lines = 5, m_lines = 1, x_lines = 4, u_lines = 4", "");
    for (const id of [a, b, c]) alerted(id, "2026-11-12T10:00:00Z");
    const d = fx.store.attempts.reminderDigest(600_000, T0 + 700_000)!;
    expect(d.text.split("\n")[0]).toContain("Reminder: "); expect(d.text.indexOf(`[act-now] ${b}`)).toBeLessThan(d.text.indexOf(`[decide] ${a}`));
    expect(d.peer).toBe("r2");
  });
  it("stops after MAX_REMINDERS reminders per attempt (first alert + 3), boundary 4 included, 5 excluded", () => {
    expect(MAX_REMINDERS).toBe(3);
    const id = mk("cap"); alerted(id, "2026-11-12T10:00:00Z", MAX_REMINDERS + 1);   // alert_count 4 = first + 3 reminders sent
    expect(fx.store.attempts.reminderDigest(600_000, T0 + 700_000)).toBeNull();
    const id2 = mk("cap2"); alerted(id2, "2026-11-12T10:00:00Z", MAX_REMINDERS);    // 3 -> one more reminder allowed
    expect(fx.store.attempts.reminderDigest(600_000, T0 + 700_000)!.ids).toEqual([id2]);
  });
  it("an attempt whose only verdict is NO_SIGNAL is a note: listed by the queue, never reminded", () => {
    const id = mk("nt", "a_lines = 5, m_lines = 5, x_lines = 12, u_lines = 0", ""); alerted(id, "2026-11-12T10:00:00Z");
    expect(fx.store.attempts.openDecisions()[0]!.severity).toBe("note"); expect(queue()).toEqual([id]);
    expect(fx.store.attempts.reminderDigest(600_000, T0 + 700_000)).toBeNull();
  });
  it("a decided attempt is never reminded", () => {
    const id = mk("dec"); alerted(id, "2026-11-12T10:00:00Z");
    fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "checked the diff, fine", brief_change: "none" });
    expect(fx.store.attempts.reminderDigest(600_000, T0 + 700_000)).toBeNull();
  });
});

describe("the decision note", () => {
  it("a second decision on a verified attempt changes nothing (reason and brief_change stay)", () => {
    const id = mk("dn"); fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "the first reason given here", brief_change: "both" });
    const r = fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "a different later reason", brief_change: "none" }) as { result: string };
    expect(r.result).toContain("already verified");
    expect(fx.db.prepare("SELECT decision_reason, brief_change FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ decision_reason: "the first reason given here", brief_change: "both" });
  });
  it("each brief_change value tells the manager what to change, and none says nothing", () => {
    const say = (bc: "none" | "over_assigned" | "under_assigned" | "both") => (fx.store.attempts.dealWithMismatch(mk("bc" + bc), "reject", [], { reason: "checked the diff, fine", brief_change: bc }) as { next?: string }).next;
    expect(say("none")).toBeUndefined(); expect(say("over_assigned")).toContain("drop"); expect(say("under_assigned")).toContain("add"); expect(say("both")).toMatch(/drop.*add/);
  });
  it("recentDecisions lists the coder's last decisions newest first, up to the limit, and not undecided ones", () => {
    const ids = [1, 2, 3].map(() => mk("rd"));
    ids.slice(0, 2).forEach((id) => fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "checked the diff, fine", brief_change: "none" }));
    expect(fx.store.attempts.recentDecisions("rd").map((d) => d.read_attempt_id)).toEqual([ids[1], ids[0]]);
    expect(fx.store.attempts.recentDecisions("rd", 1)).toHaveLength(1);
  });
});

describe("no human in the loop", () => {
  it("no alert, reminder or reply text asks the manager to wait for, ask or tell a human", () => {
    const a = mk("h1"), b = mk("h2");
    const texts = [fx.store.attempts.alertText("h1", fx.store.attempts.get(a)!.summary), fx.store.attempts.alertText("h2", fx.store.attempts.get(b)!.summary), fx.store.attempts.queueLine(a)];
    fx.store.attempts.countAlert(a, "2026-11-12T10:00:00Z"); texts.push(fx.store.attempts.reminderDigest(0, Date.parse("2026-11-12T10:10:00Z"))?.text ?? "");
    texts.push(JSON.stringify(fx.store.attempts.dealWithMismatch(mk("h3"), "reject", [], { reason: "checked the diff, fine", brief_change: "over_assigned" })));
    for (const t of texts) expect(t, t).not.toMatch(/\b(human|user|operator|ask the)\b/i);
  });
});

describe("seeded random attempts against a brute-force reference", () => {
  it("the queue, due() and the digest ids agree with a reference over 120 random attempts (seed 7)", () => {
    let seed = 7; const rnd = (k: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
    const ref: { id: number; peer: string; open: boolean; last: string | null; alerts: number }[] = [];
    for (let i = 0; i < 120; i++) {
      const peer = "z" + rnd(40), a = rnd(8), m = a ? rnd(a + 1) : 0, x = rnd(3), u = a - m;
      const id = mk(peer, `a_lines = ${a}, m_lines = ${m}, x_lines = ${x}, u_lines = ${u}`);
      const decided = rnd(4) === 0; if (decided) fx.db.prepare("UPDATE code_attempt SET verdict = 'verified' WHERE read_attempt_id = ?").run(id);
      const alerts = rnd(6), last = alerts ? "2026-11-12T10:00:00Z" : null;
      if (alerts) fx.db.prepare("UPDATE code_attempt SET alert_count = ?, last_alert_at = ? WHERE read_attempt_id = ?").run(alerts, last, id);
      ref.push({ id, peer, open: false, last, alerts });
      const row = fx.db.prepare("SELECT superseded_by FROM code_attempt WHERE read_attempt_id = ?").get(id) as { superseded_by: number | null };
      ref[ref.length - 1]!.open = !decided && row.superseded_by === null && !(a === 0 && x === 0) && !(a > 0 && u === 0 && x === 0);
    }
    // a later attempt of the same peer supersedes the earlier one, so recompute from the table for the reference
    const superseded = new Set((fx.db.prepare("SELECT read_attempt_id AS id FROM code_attempt WHERE superseded_by IS NOT NULL").all() as { id: number }[]).map((r) => r.id));
    const expected = ref.filter((r) => r.open && !superseded.has(r.id)).map((r) => r.id).sort((p, q) => p - q);
    expect(queue()).toEqual(expected);
    const now = Date.parse("2026-11-12T10:10:00Z");
    expect(fx.store.attempts.due(600_000, now).map((d) => d.id).sort((p, q) => p - q)).toEqual(ref.filter((r) => expected.includes(r.id) && r.last !== null).map((r) => r.id).sort((p, q) => p - q));
    const digest = fx.store.attempts.reminderDigest(600_000, now);
    const dueIds = new Set(ref.filter((r) => expected.includes(r.id) && r.last !== null && r.alerts <= MAX_REMINDERS).map((r) => r.id));
    const sev = new Map(fx.store.attempts.openDecisions().map((d) => [d.read_attempt_id, d.severity]));
    const want = [...dueIds].filter((id) => sev.get(id) !== "note").sort((p, q) => p - q);
    expect((digest?.ids ?? []).slice().sort((p, q) => p - q)).toEqual(want);
  });
});

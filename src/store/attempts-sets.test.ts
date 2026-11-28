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
beforeEach(() => { fx = freshProject("sets"); process.env.CW_QR = fakeQr({ "code:a@1:pd.py": { path: "/w/payments/pd.py", out: block(10, 50) }, "code:b@1:ld.py": { path: "/w/payments/ld.py", out: block(100, 140) }, "code:c@1:x.py": { path: "/w/payments/x.py", out: block(1, 20) }, "code:d@1:y.py": { path: "/w/payments/y.py", out: block(1, 20) }, "paper:one": { path: "/p/one.md", out: block(1, 5) }, "paper:two": { path: "/p/two.md", out: block(1, 5) }, "paper:three": { path: "/p/three.md", out: block(1, 5) }, "paper:four": { path: "/p/four.md", out: block(1, 5) } }); });
afterEach(() => { fx.cleanup(); if (saved === undefined) delete process.env.CW_QR; else process.env.CW_QR = saved; });


const R = (doc: string, desrc = "the contract for this task") => ({ doc, uuid: "11111111", desrc });
const set = (box: number, description: string, docs: string[]) => docs.map((d) => ({ ...R(d), box, box_desc: description }));
const D1 = "Rewrite the PD lifecycle; read the model first", D2 = "Wire the loan ledger to the new lifecycle";
let at0 = Date.parse("2026-11-13T10:00:00Z");
function send(refs: ReturnType<typeof R>[], peer = "c1") {
  const t = new Date(at0).toISOString();
  const r = fx.store.obs.recordSend({ delegator: "mgr", peer, refs, at: t });
  fx.store.attempts.open(r.send_id, "mgr", peer, t, r);
  return r;
}
const close = (peer: string, reads: { file: string; ranges: [number, number][] }[], edits: unknown[] = []) => { at0 += 120_000; return fx.store.attempts.closeAll(peer, new Date(at0).toISOString(), { reads, edits } as never); };

describe("sets of references: validation", () => {
  const bad_ = (refs: ReturnType<typeof R>[], re: RegExp) => expect(() => fx.store.obs.recordSend({ delegator: "mgr", peer: "v2", refs, at: new Date(at0).toISOString() })).toThrow(re);
  const bad = (refs: ReturnType<typeof R>[], re: RegExp) => expect(() => fx.store.obs.recordSend({ delegator: "mgr", peer: "v", refs, at: new Date(at0).toISOString() })).toThrow(re);
  it("a set needs a description of 15 characters, every item a desrc of 5, one kind, and nothing flat beside it", () => {
    bad(set(1, "too short", ["code:a@1:pd.py"]), /at least 15 characters/);
    bad([{ ...R("code:a@1:pd.py", "no"), box: 1, box_desc: D1 }], /desrc of at least 5/);
    bad(set(1, D1, ["code:a@1:pd.py", "paper:one"]), /mixes code sections and research/);
    bad([...set(1, D1, ["code:a@1:pd.py"]), R("paper:one")], /sets or flat/);
    bad([...set(1, D1, ["code:a@1:pd.py"]), { ...R("code:b@1:ld.py"), box: 1, box_desc: D2 }], /two different descriptions/);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM obs_send").get()).toEqual({ n: 0 });   // refused: nothing recorded
  });
  it("a description or desrc made of invisible characters or punctuation is blank too", () => {
    for (const bad of ["\u200B".repeat(20), "\u2060".repeat(20), "\u3164".repeat(20), "-".repeat(20), "...... ...... ......"]) {
      bad_(set(1, bad, ["code:a@1:pd.py"]), /at least 15 characters/);
      bad_([{ ...R("code:a@1:pd.py", bad.slice(0, 8)), box: 1, box_desc: D1 }], /desrc of at least 5/);
    }
    expect(fx.store.obs.recordSend({ delegator: "mgr", peer: "ok2", refs: set(1, "1\u200B2\u200B3\u200B4\u200B5\u200B6\u200B7\u200B8\u200B9\u200B0\u200B1\u200B2\u200B3\u200B4\u200B5", ["code:a@1:pd.py"]), at: new Date(at0).toISOString() }).send_ids).toHaveLength(1);
  });
  it("three Code attempts and three Research Readings are the most; the fourth of a kind is refused (both sides of the limit)", () => {
    const ok = [...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"]), ...set(3, D1 + " again", ["code:c@1:x.py"]), ...set(4, "Read the paper on the model", ["paper:one"]), ...set(5, "Read the second paper too", ["paper:two"]), ...set(6, "Read the third paper as well", ["paper:three"])];
    expect(fx.store.obs.recordSend({ delegator: "mgr", peer: "ok", refs: ok, at: new Date(at0).toISOString() }).send_ids).toHaveLength(6);
    bad([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"]), ...set(3, "Third code set here", ["code:c@1:x.py"]), ...set(4, "Fourth code set here", ["code:d@1:y.py"])], /at most 3 Code attempts/);
    bad([...set(1, "Paper set one is here", ["paper:one"]), ...set(2, "Paper set two is here", ["paper:two"]), ...set(3, "Paper set three is here", ["paper:three"]), ...set(4, "Paper set four is here", ["paper:four"])], /at most 3 Research Readings/);
  });
});

describe("sets of references: attempts and boxes", () => {
  it("one Code attempt per code set, none for a research set; each knows its set and message", () => {
    const r = send([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"]), ...set(3, "Read the paper on the model", ["paper:one"])]);
    expect(r.send_ids).toHaveLength(3); expect(r.code_send_ids).toEqual(r.send_ids.slice(0, 2));
    const rows = fx.db.prepare("SELECT attempt_no, send_id FROM code_attempt WHERE peer = 'c1' ORDER BY read_attempt_id").all();
    expect(rows).toHaveLength(2);
    const l = fx.store.attempts.list("c1") as { attempts: { box_no: number; box_desc: string; group_id: number }[] };
    expect(l.attempts.map((a) => [a.box_no, a.box_desc, a.group_id])).toEqual([[1, D1, r.send_id], [2, D2, r.send_id]]);
  });
  it("a message with no code set (or no sets) still opens one attempt, as before", () => {
    send(set(1, "Read the paper on the model", ["paper:one"]), "r1");
    send([R("code:a@1:pd.py")], "f1");
    expect(fx.db.prepare("SELECT peer, COUNT(*) AS n FROM code_attempt GROUP BY peer ORDER BY peer").all()).toEqual([{ peer: "f1", n: 1 }, { peer: "r1", n: 1 }]);
    const l = fx.store.attempts.list("f1") as { attempts: { box_no: number | null }[] };
    expect(l.attempts[0]!.box_no).toBeNull();
  });
  it("one report closes both attempts; reading set 2 is not a mismatch of set 1; each is judged against its own set", () => {
    send([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"])]);
    const done = close("c1", [{ file: "/w/payments/pd.py", ranges: [[10, 50]] }, { file: "/w/payments/ld.py", ranges: [[100, 140]] }]);
    expect(done).toHaveLength(2);
    const rows = fx.db.prepare("SELECT attempt_no, a_lines, m_lines, x_lines, u_lines, verdict FROM code_attempt WHERE peer = 'c1' ORDER BY read_attempt_id").all();
    expect(rows).toEqual([{ attempt_no: 1, a_lines: 41, m_lines: 41, x_lines: 0, u_lines: 0, verdict: "verified" }, { attempt_no: 2, a_lines: 41, m_lines: 41, x_lines: 0, u_lines: 0, verdict: "verified" }]);
  });
  it("a set not read stays Unread in its own attempt only (red control)", () => {
    send([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"])]);
    close("c1", [{ file: "/w/payments/pd.py", ranges: [[10, 50]] }]);
    const rows = fx.db.prepare("SELECT attempt_no, m_lines, u_lines, x_lines, verdict FROM code_attempt WHERE peer = 'c1' ORDER BY read_attempt_id").all();
    expect(rows).toEqual([{ attempt_no: 1, m_lines: 41, u_lines: 0, x_lines: 0, verdict: "verified" }, { attempt_no: 2, m_lines: 0, u_lines: 41, x_lines: 0, verdict: "in_queue" }]);
  });
  it("a line outside every set is still a mismatch of every attempt", () => {
    send([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"])]);
    close("c1", [{ file: "/w/payments/pd.py", ranges: [[10, 50]] }, { file: "/w/payments/ld.py", ranges: [[100, 140]] }, { file: "/w/payments/other.py", ranges: [[1, 30]] }]);
    expect(fx.db.prepare("SELECT x_lines FROM code_attempt WHERE peer = 'c1' ORDER BY read_attempt_id").all()).toEqual([{ x_lines: 30 }, { x_lines: 30 }]);
  });
  it("a message sent while the coder still owes a report attaches to the open attempts (no new ones)", () => {
    send([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, D2, ["code:b@1:ld.py"])]);
    send(set(1, "Another code set meanwhile", ["code:c@1:x.py"]));
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt WHERE peer = 'c1'").get()).toEqual({ n: 2 });
  });
  it("the Reading trace gets boxes: description, kind and the desrc of each reference", () => {
    send([...set(1, D1, ["code:a@1:pd.py"]), ...set(2, "Read the paper on the model", ["paper:one"])]);
    const d = (fx.store.obs.readingData("c1", []) as { detail: unknown }).detail as { sends: { box_no: number; box_desc: string; kind: string; refs: { desrc: string }[] }[] };
    expect(d.sends.map((x) => [x.box_no, x.kind, x.box_desc]).sort()).toEqual([[1, "code", D1], [2, "research", "Read the paper on the model"]]);
    expect(d.sends.every((x) => x.refs[0]!.desrc === "the contract for this task")).toBe(true);
  });
});

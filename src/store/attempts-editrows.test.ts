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
function report(peer: string, reads: T[], edits: T[] = []): number {
  const s = fx.store, t = new Date(at0).toISOString();
  const send = s.obs.recordSend({ delegator: "mgr", peer, refs: [{ doc: "DOC-A", uuid: "11111111" }], at: t });
  s.attempts.open(send.send_id, "mgr", peer, t);
  at0 += 120_000;
  return s.attempts.close(peer, new Date(at0).toISOString(), { reads, edits } as never)!.id;
}
const F = "/w/payments/pd.py";
const counts = (id: number) => fx.db.prepare("SELECT x_edit_lines AS o, blind_edit_lines AS b, rework_lines AS r FROM code_attempt WHERE read_attempt_id = ?").get(id) as { o: number; b: number; r: number };

describe("edit rows: the lines behind the Edit check chips", () => {
  it("outside: exactly the edited lines the brief did not assign, count equals the chip", () => {
    const id = report("e1", [{ file: F, ranges: [[10, 50]] }], [{ file: F, ranges: [[45, 55]] }]);   // 51-55 lie outside 10-50
    const r = fx.store.attempts.editRows(id, "outside", [])!;
    expect(r.total).toBe(counts(id).o);
    expect(r.files[0]!.ranges).toEqual([[51, 55]]);
    expect(r.files[0]!.missing).toBe(true);   // the file is not on this machine: ranges still named
  });
  it("blind: edited lines never read; reading them first removes them", () => {
    const id = report("e2", [{ file: F, ranges: [[10, 30]] }], [{ file: F, ranges: [[28, 33]] }]);   // 31-33 never read
    const r = fx.store.attempts.editRows(id, "blind", [])!;
    expect(r.total).toBe(counts(id).b);
    expect(r.files[0]!.ranges).toEqual([[31, 33]]);
    const ok = report("e3", [{ file: F, ranges: [[10, 50]] }], [{ file: F, ranges: [[28, 33]] }]);
    expect(fx.store.attempts.editRows(ok, "blind", [])!.files).toEqual([]);
  });
  it("rework: lines the previous attempt edited too", () => {
    report("e4", [{ file: F, ranges: [[10, 50]] }], [{ file: F, ranges: [[20, 29]] }]);
    const id = report("e4", [{ file: F, ranges: [[10, 50]] }], [{ file: F, ranges: [[25, 34]] }]);
    const r = fx.store.attempts.editRows(id, "rework", [])!;
    expect(r.total).toBe(counts(id).r);
    expect(r.files[0]!.ranges).toEqual([[25, 29]]);
  });
  it("shows the code of the edited lines when the file is on this machine, and refuses an unknown attempt", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edrows-")); const f = path.join(dir, "m.py");
    fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n"));
    const id = report("e5", [{ file: f, ranges: [[1, 2]] }], [{ file: f, ranges: [[5, 6]] }]);
    const r = fx.store.attempts.editRows(id, "blind", [dir])!;
    expect(r.files[0]!.rows).toEqual([{ no: 5, text: "line5" }, { no: 6, text: "line6" }]);
    expect(r.files[0]!.missing).toBe(false);
    expect(fx.store.attempts.editRows(999999, "blind", [])).toBeNull();
  });

  it("edit ids: the diagnosis names edits by id only, fetch_edits_diagnosis shows their details, ids match the stored edit_no", () => {
    const id = report("e6", [{ file: F, ranges: [[10, 30]] }], [{ file: F, ranges: [[28, 33]] }, { file: F, ranges: [[60, 61]] }]);
    const d = fx.store.attempts.diagnose(id) as { verdicts: { verdict: string; diagnosis: string }[] };
    const blind = d.verdicts.find((v) => v.verdict === "BLIND_EDIT")!;
    expect(blind.diagnosis).toMatch(/ED-\d+-1.*ED-\d+-2|ED-\d+-1/);
    expect(blind.diagnosis).not.toMatch(/pd\.py:\d/);   // no file:range spans for edits any more
    const all = fx.store.attempts.editsDiagnosis(id, undefined, []) as { edits: { edit_id: string; range: string; flags: string[] }[] };
    expect(all.edits.map((e) => e.edit_id)).toEqual([`ED-${id}-1`, `ED-${id}-2`]);
    expect(all.edits[0]!.range).toBe("28-33");
    expect(all.edits[0]!.flags.join(" ")).toMatch(/blind: never read \(3 lines\)/);
    const one = fx.store.attempts.editsDiagnosis(id, [`ED-${id}-2`], []) as { edits: { range: string }[] };
    expect(one.edits).toHaveLength(1); expect(one.edits[0]!.range).toBe("60-61");
    expect(() => fx.store.attempts.editsDiagnosis(id, ["ED-1-99"], [])).toThrow(/unknown edit id/);
    const rows = fx.db.prepare("SELECT edit_no FROM code_attempt_range WHERE read_attempt_id = ? AND kind = 'edit' ORDER BY edit_no").all(id) as { edit_no: number }[];
    expect(rows.map((r) => r.edit_no)).toEqual([1, 2]);
    const det = fx.store.attempts.details(id, [], []) as { files: { edit_ids?: string[] }[] };
    expect(det.files[0]!.edit_ids).toEqual([`ED-${id}-1`, `ED-${id}-2`]);
  });
});

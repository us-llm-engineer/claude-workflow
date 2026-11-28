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

import { localCandidates, mergeTouches, repoOf, repoOrder, sameFile } from "./attempts.js";
type T = { file: string; ranges?: [number, number][]; created?: boolean; snippets?: string[]; bash?: boolean };
let at0 = Date.parse("2026-11-13T10:00:00Z");
function report(peer: string, reads: T[], edits: T[] = [], roots: string[] = []): number {
  const s = fx.store, t = new Date(at0).toISOString();
  const send = s.obs.recordSend({ delegator: "mgr", peer, refs: [{ doc: "DOC-A", uuid: "11111111" }], at: t });
  s.attempts.open(send.send_id, "mgr", peer, t);
  at0 += 120_000;
  return s.attempts.close(peer, new Date(at0).toISOString(), { reads, edits } as never, roots)!.id;
}
const F = "/w/payments/pd.py";
const mk = (parent: string, name: string, rel: string, text: string): string => { const d = path.join(parent, name); fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), text); return d; };

describe("B1: a path from another machine names its repository", () => {
  it("an exact folder name wins; with no name in the path every root is searched in order (old behaviour)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "b1b-"));
    const a = mk(base, "alpha", "x/m.py", "a\n"), b = mk(base, "beta", "x/m.py", "b\n");
    expect(localCandidates("/q/beta/x/m.py", [a, b], [])[0]).toBe(path.join(b, "x/m.py"));
    expect(localCandidates("/q/other/x/m.py", [a, b], [])[0]).toBe(path.join(a, "x/m.py"));
  });
  it("a named repository without the file falls back to the other roots", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "b1c-"));
    const a = mk(base, "alpha", "x/m.py", "a\n"), b = mk(base, "beta", "y/other.py", "b\n");
    expect(localCandidates("/q/beta/x/m.py", [a, b], [])).toEqual([path.join(a, "x/m.py")]);
  });
  describe("'s cases against roots like the real ones", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "b1d-"));
    const names = ["finance-app", "data-platform", "payments-app", "finance-app-wt-recovered"];
    const roots = names.map((n) => path.join(base, n));
    for (const n of names) for (const rel of ["tests/payments/conftest.py", "src/fin/payments/credit/pd_lifecycle.py", "ci/mutants.py", "src/x.py", "src/fin/common/audit.py"]) mk(base, n, rel, `${n}\n`);
    const short = (x: string[]) => x.map((r) => path.basename(r));
    it("1 cloud acme path: acme first", () => expect(short(repoOrder("/mnt/cgcp/h/interviews/data-platform/ci/mutants.py", roots))[0]).toBe("data-platform"));
    it("2 fin worktree name picks finance-app", () => expect(short(repoOrder("/mnt/cgcp/h/interviews/finance-app-ac4-wt-min/src/fin/common/audit.py", roots))[0]).toBe("finance-app"));
    it("3 relative tests/payments/conftest.py: no root is named, the client root is searched and found first", () => {
      expect(short(repoOrder("tests/payments/conftest.py", roots))).toEqual(names);
      expect(path.basename(path.dirname(path.dirname(path.dirname(localCandidates("tests/payments/conftest.py", roots, [])[0]!))))).toBe("finance-app");
    });
    it("4 relative src/fin/payments/... keeps finance-app first", () => expect(short(repoOrder("src/fin/payments/credit/pd_lifecycle.py", roots))[0]).toBe("finance-app"));
    it("5 tie: the longer, more specific root first", () => expect(short(repoOrder("/mnt/cgcp/h/interviews/finance-app-wt-recovered-2/src/x.py", roots))[0]).toBe("finance-app-wt-recovered"));
    it("6 exact segment beats prefix (red control)", () => expect(short(repoOrder("/h/interviews/finance-app-wt-recovered/src/x.py", roots))[0]).toBe("finance-app-wt-recovered"));
    it("7 nothing is dropped: every root stays in the list", () => expect(short(repoOrder("/h/data-platform/ci/mutants.py", roots)).sort()).toEqual([...names].sort()));
  });
});

describe("B2: unlocated edits are never placed at line 1 and never counted", () => {
  it("through a closed attempt: no edit range, no blind or outside lines, a listed ED-<id>-U<n>", () => {
    const id = report("u1", [{ file: F, ranges: [[10, 50]] }], [{ file: F, snippets: ["text that exists nowhere\nsecond line"] }]);
    const r = fx.db.prepare("SELECT edit_lines, blind_edit_lines, x_edit_lines FROM code_attempt WHERE read_attempt_id = ?").get(id) as Record<string, number>;
    expect(r).toEqual({ edit_lines: 0, blind_edit_lines: 0, x_edit_lines: 0 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt_range WHERE read_attempt_id = ? AND kind = 'edit'").get(id)).toEqual({ n: 0 });
    const d = fx.store.attempts.editsDiagnosis(id, undefined, []) as { edits: unknown[]; unlocated: { edit_id: string; lines: number; reason: string }[] };
    expect(d.edits).toEqual([]);
    expect(d.unlocated).toMatchObject([{ edit_id: `ED-${id}-U1`, lines: 2 }]);
    expect(JSON.stringify(fx.store.attempts.diagnose(id))).toContain("could not be located");
  });
  it("a whole-file read of a file that is gone covers what was assigned of it, not a fake line 1", () => {
    const id = report("u2", [{ file: F }]);   // no ranges, the file is not on this machine
    const r = fx.db.prepare("SELECT m_lines, u_lines FROM code_attempt WHERE read_attempt_id = ?").get(id) as { m_lines: number; u_lines: number };
    expect(r).toEqual({ m_lines: 41, u_lines: 0 });   // assigned 10-50
  });
  it("a read of a missing file that nothing assigned stores no range at all", () => {
    const sets = mergeTouches({}, { reads: [{ file: "/gone/tree/mod.py" }], edits: [] }, []);
    expect(Object.values(sets).every((x) => x.read.length === 0 && x.edit.length === 0)).toBe(true);
  });
  it("a whole-file write of a missing file nobody read is a created file, not an unlocated edit", () => {
    const id = report("u3", [{ file: F, ranges: [[10, 50]] }], [{ file: "/gone/ac3-wt/new_mod.py" }]);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM code_attempt_unlocated WHERE read_attempt_id = ?").get(id)).toEqual({ n: 0 });
    expect(String((fx.db.prepare("SELECT signals FROM code_attempt WHERE read_attempt_id = ?").get(id) as { signals: string }).signals)).toContain("created_files");
  });
  it("a Bash edit with no text is unlocated (bash_edit), with its text it is located", () => {
    const id = report("u4", [{ file: F, ranges: [[10, 50]] }], [{ file: F, bash: true }]);
    const d = fx.store.attempts.editsDiagnosis(id, undefined, []) as { unlocated: { reason: string }[] };
    expect(d.unlocated[0]!.reason).toMatch(/Bash/);
    expect(fx.db.prepare("SELECT edit_lines FROM code_attempt WHERE read_attempt_id = ?").get(id)).toEqual({ edit_lines: 0 });
  });
});

describe("B4: a perfect attempt that stayed in the queue is verified", () => {
  it("closed with a blind edit (in_queue), reclassified to perfect, ends verified after one deal_with_mismatch and leaves the open alerts", () => {
    const id = report("p1", [{ file: F, ranges: [[10, 50]] }], [{ file: F, ranges: [[60, 61]] }]);
    expect((fx.db.prepare("SELECT verdict FROM code_attempt WHERE read_attempt_id = ?").get(id) as { verdict: string }).verdict).toBe("in_queue");
    fx.db.prepare("UPDATE code_attempt SET blind_edit_lines = 0, x_edit_lines = 0 WHERE read_attempt_id = ?").run(id);   // the counts change after a reclassification
    const out = fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "fully matched after reclassification", brief_change: "none" }) as { verdict: string };
    expect(out.verdict).toBe("verified");
    expect((fx.db.prepare("SELECT verdict FROM code_attempt WHERE read_attempt_id = ?").get(id) as { verdict: string }).verdict).toBe("verified");
    expect(fx.store.attempts.openDecisions().map((o) => o.read_attempt_id)).not.toContain(id);
    expect(fx.db.prepare("SELECT actor FROM attempt_decision WHERE read_attempt_id = ?").all(id)).toEqual([{ actor: "system" }]);
  });
  it("an imperfect attempt stays in_queue (the red control)", () => {
    const id = report("p2", [{ file: F, ranges: [[10, 30]] }]);   // 31-50 unread
    fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "unread 31-50 are not needed here", brief_change: "none" });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM attempt_decision WHERE read_attempt_id = ? AND actor = 'system'").get(id)).toEqual({ n: 0 });
  });
});

describe("B5: repositories are different files, worktrees of one repository are the same logical file's corrected rule)", () => {
  const roots = ["/h/interviews/finance-app", "/h/interviews/data-platform", "/h/interviews/payments-app", "/h/interviews/finance-app-wt-recovered"];
  const pin = "/mnt/cgcp/h/interviews/finance-app-wt-qrpin-954461c/deploy/slo/terraform/modules/cloud_run_slo/main.tf";
  const mine = "/mnt/cgcp/h/interviews/finance-app-ac6-wt-trace-isolation/deploy/slo/terraform/modules/cloud_run_slo/main.tf";
  const logs = (dir: string) => `/mnt/cgcp/h/interviews/${dir}/src/fin/common/logs.py`;
  it(" the pinned worktree of the same repository", () => {
    expect(sameFile(logs("finance-app-ac6-wt-trace-isolation"), logs("finance-app-wt-qrpin-d2a615c"), roots)).toBe(true);
    expect(sameFile(pin, mine, roots)).toBe(true);
  });
  it("tree of it", () => {
    expect(sameFile(logs("finance-app-ac6-wt-trace-isolation"), logs("finance-app"), roots)).toBe(true);
    expect(sameFile(logs("finance-app-wt-recovered-2"), logs("finance-app"), roots)).toBe(true);   // a worktree of the registered worktree is still the client repository
  });
  it("different repositories stay different files, also with one path tail", () => {
    expect(sameFile("/h/interviews/data-platform/ci/x/mutants.py", "/h/interviews/finance-app/ci/x/mutants.py", roots)).toBe(false);
    expect(sameFile(logs("payments-app"), logs("finance-app-ac6-wt-x"), roots)).toBe(false);
    expect(sameFile("/h/interviews/data-platform-wt-a/ci/x/mutants.py", "/h/interviews/finance-app/ci/x/mutants.py", roots)).toBe(false);
  });
  it("the same file seen from another machine still matches; without roots the old suffix rule stays", () => {
    expect(sameFile("/mnt/cgcp/h/interviews/finance-app/src/fin/a/b.py", "/home/u/interviews/finance-app/src/fin/a/b.py", roots)).toBe(true);
    expect(sameFile("/x/a/b/c.py", "/y/a/b/c.py")).toBe(true);
  });
  it("a short relative path does not match another repository's file; a longer relative path still does", () => {
    expect(sameFile("terraform/main.tf", "/h/interviews/data-platform/terraform/main.tf", roots)).toBe(false);
    expect(sameFile("src/fin/common/audit.py", "/h/interviews/finance-app/src/fin/common/audit.py", roots)).toBe(true);
  });
  it("reads in the coder's own worktree count against the pinned assignment (no false Unread / Mismatched)", () => {
    const sets = { [pin]: { a: [[135, 200]] as [number, number][], read: [], edit: [] } };
    mergeTouches(sets, { reads: [{ file: mine, ranges: [[135, 200]] }], edits: [] }, roots);
    expect(Object.keys(sets)).toEqual([pin]);
    expect(sets[pin]!.read).toEqual([[135, 200]]);
  });
  it("an edit made in the coder's worktree is located in the coder's revision and counted against the assignment", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "b5wt-"));
    const root = path.join(base, "finance-app"), wt = path.join(base, "finance-app-ac6-wt-x");
    for (const [d, text] of [[root, "a\nb\nc\n"], [wt, "a\nNEW1\nNEW2\nb\nc\n"]] as const) { fs.mkdirSync(path.join(d, "src/fin/common"), { recursive: true }); fs.writeFileSync(path.join(d, "src/fin/common/m.py"), text); }
    const assigned = "/mnt/cgcp/h/interviews/finance-app-wt-qrpin-1/src/fin/common/m.py", touched = "/mnt/cgcp/h/interviews/finance-app-ac6-wt-x/src/fin/common/m.py";
    const sets = { [assigned]: { a: [[1, 5]] as [number, number][], read: [], edit: [] } };
    mergeTouches(sets, { reads: [], edits: [{ file: touched, snippets: ["NEW1\nNEW2"] }] }, [root]);
    expect(sets[assigned]!.edit).toEqual([[2, 3]]);   // found in the coder's copy; the pin/main copy does not hold the new text
  });
  it("repoOf: shortest matching root wins, a relative path has no repository", () => {
    expect(repoOf("/q/finance-app-wt-recovered-2/src/x.py", roots)).toBe("finance-app");
    expect(repoOf("/q/data-platform/ci/x.py", roots)).toBe("data-platform");
    expect(repoOf("src/fin/x.py", roots)).toBeNull();
  });
});

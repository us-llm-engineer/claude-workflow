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

type T = { file: string; ranges?: [number, number][] };
let at0 = Date.parse("2026-11-13T10:00:00Z");
function report(peer: string, reads: T[], edits: T[] = []): number {
  const s = fx.store, t = new Date(at0).toISOString();
  const send = s.obs.recordSend({ delegator: "mgr", peer, refs: [{ doc: "DOC-A", uuid: "11111111" }], at: t });
  s.attempts.open(send.send_id, "mgr", peer, t);
  at0 += 120_000;
  return s.attempts.close(peer, new Date(at0).toISOString(), { reads, edits } as never)!.id;
}
const kinds = (id: number) => (fx.store.attempts.events(100).filter((e) => e.read_attempt_id === id).reverse().map((e) => `${e.kind}:${e.actor}`));
const full = [{ file: "/w/payments/pd.py", ranges: [[10, 50]] as [number, number][] }];

describe("Code statistics events: what landed and what was decided", () => {
  it("a coder's reply lands a new Code attempt; a perfect one is also verified by the system", () => {
    const ok = report("e1", full);
    expect(kinds(ok)).toEqual(["landed:system", "verified:system"]);
    const e = fx.store.attempts.events(5).find((x) => x.kind === "landed")!;
    expect(e.message).toMatch(/^New Code attempt e1 attempt 1 landed after e1's reply: 41 matched, 0 mismatched, 0 unread, verified by the system$/);
    const bad = report("e2", [{ file: "/w/payments/pd.py", ranges: [[10, 30]] }]);
    expect(kinds(bad)).toEqual(["landed:system"]);   // 20 unread: waits for a decision
    expect(fx.store.attempts.events(5).find((x) => x.read_attempt_id === bad)!.message).toMatch(/20 unread, waiting for review$/);
  });
  it("each decision is announced with who took it; amend is not", () => {
    const id = report("e3", [{ file: "/w/payments/pd.py", ranges: [[10, 30]] }]);
    fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "unread 31-50 are not needed here", brief_change: "none" }, { actor: "human" });
    expect(kinds(id)).toEqual(["landed:system", "verified:human"]);
    fx.store.attempts.dealWithMismatch(id, "amend", [], { reason: "the note missed a detail", brief_change: "none" }, { actor: "delegator" });
    expect(kinds(id)).toEqual(["landed:system", "verified:human"]);   // a correction of the note is not news
    fx.store.attempts.dealWithMismatch(id, "requeue", [], { reason: "I doubt the earlier decision", brief_change: "none" }, { actor: "delegator" });
    expect(kinds(id)).toEqual(["landed:system", "verified:human", "requeued:delegator"]);
  });
  it("a replay is announced, and the report after it lands again with its replay number", () => {
    const id = report("e4", [{ file: "/w/payments/pd.py", ranges: [[10, 30]] }]);
    fx.store.attempts.dealWithMismatch(id, "replay", [], { reason: "read 31-50 and report again", brief_change: "none" }, { actor: "delegator" });
    expect(kinds(id)).toEqual(["landed:system", "replayed:delegator"]);
    fx.store.attempts.replaySent(id);   // the replay reached the coder: the attempt is open again until it reports
    at0 += 60_000;
    fx.store.attempts.close("e4", new Date(at0).toISOString(), { reads: [{ file: "/w/payments/pd.py", ranges: [[31, 50]] }], edits: [] } as never);
    expect(kinds(id)).toEqual(["landed:system", "replayed:delegator", "landed:system", "verified:system"]);   // the second report was complete: verified by the system
    expect(fx.store.attempts.events(10).find((e) => e.kind === "landed")!.message).toMatch(/report after replay 1/);
  });
  it("a perfect attempt verified later by the heal is announced once (system)", () => {
    const id = report("e5", [{ file: "/w/payments/pd.py", ranges: [[10, 50]] }], [{ file: "/w/payments/pd.py", ranges: [[60, 61]] }]);   // blind edit: in queue
    fx.db.prepare("UPDATE code_attempt SET blind_edit_lines = 0, x_edit_lines = 0 WHERE read_attempt_id = ?").run(id);
    fx.store.attempts.autoVerify(id); fx.store.attempts.autoVerify(id);
    expect(kinds(id)).toEqual(["landed:system", "verified:system"]);
  });
  it("events are per project and newest first, and a deleted attempt takes its events along", () => {
    const a = report("e6", full), b = report("e7", full);
    const ids = fx.store.attempts.events(100).map((e) => e.read_attempt_id);
    expect(ids.indexOf(b)).toBeLessThan(ids.indexOf(a));
    fx.db.prepare("DELETE FROM code_attempt WHERE read_attempt_id = ?").run(a);
    expect(fx.store.attempts.events(100).some((e) => e.read_attempt_id === a)).toBe(false);
  });
});

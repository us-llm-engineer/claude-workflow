// A Reading reference must name an extraction qr knows. The real checker runs here against a stub `qr` (a shell script that answers `extract status` like the real one:
// exit 0 "exact"/"legacy", exit 1 for an extraction it does not know) found through a hand-made global index, so the whole path (index lookup, spawn, exit code) is the production one.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { freshProject, type Fixture } from "../test-helpers.js";
import { LabLevels } from "./lab-levels.js";
import { assertConfirmed, realChecker, setQrChecker, splitRef } from "./qr-confirm.js";

const U_OK = "aaaaaaaa-0000-4000-8000-000000000001", U_PENDING = "bbbbbbbb-0000-4000-8000-000000000002", U_DROPPED = "cccccccc-0000-4000-8000-000000000003", U_LEGACY = "dddddddd-0000-4000-8000-000000000004";
let root: string, saved: string | undefined;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cw-qrconfirm-")); saved = process.env.QR_SUBSCRIPTIONS; process.env.QR_SUBSCRIPTIONS = path.join(root, "subs"); fs.mkdirSync(process.env.QR_SUBSCRIPTIONS);
  const bin = path.join(root, "qr");
  fs.writeFileSync(bin, `#!/usr/bin/env bash
# stub: qr extract status DOC --uuid U
[ "$1 $2" = "extract status" ] || exit 9
case "$5" in
  ${U_OK}) echo "exact $3~$5"; exit 0;; ${U_LEGACY}) echo "legacy $3~$5"; exit 0;;
esac
echo "qr: no extraction $5" >&2; exit 1
`, { mode: 0o755 });
  const db = new Database(path.join(process.env.QR_SUBSCRIPTIONS, "systems.sqlite"));
  db.exec(`CREATE TABLE system(key TEXT PRIMARY KEY, qr_dir TEXT NOT NULL UNIQUE, qr_bin TEXT NOT NULL, registered_at TEXT NOT NULL, synced_at TEXT);
    CREATE TABLE system_ref(doc TEXT NOT NULL, uuid TEXT NOT NULL, system_key TEXT NOT NULL, PRIMARY KEY(doc, uuid)) WITHOUT ROWID;
    CREATE TABLE system_ref_conflict(doc TEXT NOT NULL, uuid TEXT NOT NULL, system_key TEXT NOT NULL, noted_at TEXT NOT NULL, PRIMARY KEY(doc, uuid, system_key)) WITHOUT ROWID;`);
  db.prepare("INSERT INTO system VALUES ('0123456789abcdef', ?, ?, 'now', NULL)").run(root, bin);
  process.env.CW_QR_SCRIPT = bin;   // the stub is the one script
  for (const u of [U_OK, U_PENDING, U_DROPPED, U_LEGACY]) db.prepare("INSERT INTO system_ref VALUES ('web:doc', ?, '0123456789abcdef')").run(u);
  db.close();
});
afterAll(() => { delete process.env.CW_QR_SCRIPT; if (saved === undefined) delete process.env.QR_SUBSCRIPTIONS; else process.env.QR_SUBSCRIPTIONS = saved; fs.rmSync(root, { recursive: true, force: true }); setQrChecker(() => ({ ok: true })); });
beforeEach(() => setQrChecker(realChecker));

describe("splitRef", () => {
  it("splits on the LAST ~ (a document name may hold colons), and refuses a missing side", () => {
    expect(splitRef("web:doc~abc")).toEqual({ doc: "web:doc", uuid: "abc" });
    expect(splitRef("~abc")).toBeNull(); expect(splitRef("doc~")).toBeNull(); expect(splitRef("nodash")).toBeNull();
  });
});

describe("the real checker", () => {
  it("passes an exact-text or legacy extraction and refuses one the index lists but qr no longer has", () => {
    expect(realChecker("web:doc", U_OK)).toEqual({ ok: true }); expect(realChecker("web:doc", U_LEGACY)).toEqual({ ok: true });
    for (const u of [U_PENDING, U_DROPPED]) { const r = realChecker("web:doc", u); expect(r.ok).toBe(false); expect(r.ok === false && r.why).toMatch(/qr does not know/); }
  });
  it("a reference no system holds, and a qr that knows nothing of it, are refused", () => {
    const none = realChecker("web:doc", "eeeeeeee-0000-4000-8000-000000000005"); expect(none.ok === false && none.why).toMatch(/no system of references holds/);
    const db = new Database(path.join(process.env.QR_SUBSCRIPTIONS!, "systems.sqlite")); db.prepare("INSERT INTO system_ref VALUES ('web:doc', 'ffffffff-0000-4000-8000-000000000006', '0123456789abcdef')").run(); db.close();
    const unknown = realChecker("web:doc", "ffffffff-0000-4000-8000-000000000006"); expect(unknown.ok).toBe(false);
  });
  it("only a qr: address is checked", () => { expect(() => assertConfirmed("url:https://x.example/a")).not.toThrow(); expect(() => assertConfirmed("node:00000000-0000-4000-8000-000000000000")).not.toThrow(); });
});

describe("add_reading and tick_reading commit only an extraction qr knows", () => {
  let fx: Fixture, lab: LabLevels;
  beforeEach(() => { fx = freshProject("qrconfirm"); lab = new LabLevels(fx.store); fx.store.upsertGraph("bp", "bp"); lab.setBuildPlan("bp", 1); fx.store.upsertNode({ graphKey: "bp", key: "n", title: "n", description: "", state: "pending", tags: [] }); fx.store.upsertChecklistItem("n", "t", "the one atomic task"); });
  const add = (uuid: string) => lab.addReading("n", "t", `qr:web:doc~${uuid}`, "a claim", "test");
  const rows = () => (fx.db.prepare("SELECT COUNT(*) AS c FROM lab_reading").get() as { c: number }).c;
  it("an exact-text or legacy extraction is committed", () => { expect(add(U_OK)).toBeGreaterThan(0); expect(add(U_LEGACY)).toBeGreaterThan(0); expect(rows()).toBe(2); });
  it("an address qr does not know is refused and NOTHING is stored", () => {
    for (const u of [U_PENDING, U_DROPPED]) { expect(() => add(u)).toThrow(/refused: /); }
    expect(rows()).toBe(0);
  });
  it("tick_reading re-checks: a reference whose extraction qr no longer knows cannot be ticked, and stays unread", () => {
    const id = add(U_OK);
    setQrChecker((_d, u) => (u === U_OK ? { ok: false, why: "qr does not know web:doc~x" } : { ok: true }));
    expect(() => lab.tickReading(id, "peer")).toThrow(/refused/);
    expect((fx.db.prepare("SELECT read_at FROM lab_reading WHERE id = ?").get(id) as { read_at: string | null }).read_at).toBeNull();
    setQrChecker(realChecker); lab.markReadByAddress(`qr:web:doc~${U_OK}`, "peer"); expect(lab.tickReading(id, "peer").id).toBe(id);   // a tick needs a real read
  });
});

// The Creator reads first: delegate_work is refused, with the list of unread Reading references and nothing created, until every Reading reference of the node has been read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { LabLevels } from "./lab-levels.js";
import { delegateWork } from "./execution.js";

let fx: Fixture, duc: string;
const W = "worker-aaaa-0001", A1 = "qr:web:doc-a~aaaaaaaa-1111-4222-8333-444455556666", A2 = "qr:web:doc-b~bbbbbbbb-1111-4222-8333-444455556666";
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
const rows = (sql: string) => (fx.db.prepare(sql).get() as { n: number }).n;
const addUnread = (node: string, address: string, title: string) => {   // raw rows: the store would also check the address against a real qr
  const pid = (fx.db.prepare("SELECT id FROM project LIMIT 1").get() as { id: number }).id, nid = (fx.db.prepare("SELECT id FROM work_node WHERE key = ?").get(node) as { id: number }).id, item = (fx.db.prepare("SELECT id FROM checklist_item WHERE node_id = ? LIMIT 1").get(nid) as { id: number }).id;
  fx.db.prepare("INSERT INTO lab_reading (project_id, checklist_item_id, node_id, address, title, added_by) VALUES (?, ?, ?, ?, ?, 'creator')").run(pid, item, nid, address, title);
};
beforeEach(() => {
  fx = freshProject("creator-read"); duc = fs.mkdtempSync(path.join(os.tmpdir(), "crg-")); process.env.CW_DUC_DIR = duc;
  fx.store.upsertGraph("g", "G");
  // Since 2026-11-19 a reading counts as read only for the node's CURRENT holder (src/store/reading-attempts.ts): with no Worker open that is the project's Creator session. The test's reader "boss" is that Creator.
  fx.db.prepare("INSERT OR REPLACE INTO agent_session (project_id, session_id) VALUES ((SELECT id FROM project LIMIT 1), 'boss')").run();
  for (const k of ["n", "other"]) { fx.store.upsertNode({ graphKey: "g", key: k, title: `T ${k}`, description: `Change: ${k}. Done when: green.`, state: "pending", tags: [] }); fx.store.upsertChecklistItem(k, "t", "the one task"); }
});
afterEach(() => { fx.cleanup(); fs.rmSync(duc, { recursive: true, force: true }); delete process.env.CW_DUC_DIR; });

describe("delegate_work and unread Reading references", () => {
  it("refuses while any reference is unread: lists each one with its command and its title, and creates nothing", () => {
    addUnread("n", A1, "claim one"); addUnread("n", A2, "claim two");
    const m = attempt(() => delegateWork(fx.store, "n", W, "creator", new Date()))!;
    expect(m).toContain("2 Reading references of \"n\" are unread"); expect(m).toContain("qr read web:doc-a~aaaaaaaa"); expect(m).toContain("(claim one)"); expect(m).toContain("qr read web:doc-b~bbbbbbbb"); expect(m).toContain("(claim two)"); expect(m).toContain("Nothing was created");
    expect(rows("SELECT COUNT(*) AS n FROM work_delegation")).toBe(0); expect(rows("SELECT COUNT(*) AS n FROM channel_outbox WHERE kind = 'work_order'")).toBe(0);
    expect((fx.db.prepare("SELECT state FROM work_node WHERE key = 'n'").get() as { state: string }).state).toBe("pending");
  });
  it("one unread among read ones: only that one is listed (singular wording), and the same call succeeds once it is read", () => {
    addUnread("n", A1, "claim one"); addUnread("n", A2, "claim two"); const lv = new LabLevels(fx.store);
    expect(lv.markReadByAddress(A1, "boss")).toBe(1);
    const m = attempt(() => delegateWork(fx.store, "n", W, "creator", new Date()))!; expect(m).toContain("1 Reading reference of \"n\" is unread"); expect(m).toContain("doc-b"); expect(m).not.toContain("doc-a");
    lv.markReadByAddress(A2, "boss"); expect(attempt(() => delegateWork(fx.store, "n", W, "creator", new Date()))).toBeNull();
    expect(rows("SELECT COUNT(*) AS n FROM work_delegation")).toBe(1);
  });
  it("a node with no Reading reference is not blocked by this gate, and another node's unread reference does not block it", () => {
    addUnread("other", A1, "someone else's claim");
    expect(attempt(() => delegateWork(fx.store, "n", W, "creator", new Date()))).toBeNull();
  });
});

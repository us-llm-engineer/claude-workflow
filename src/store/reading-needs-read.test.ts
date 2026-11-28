// "I wonder if you can tick_reading immediately without `read` first. If so, that's wrong. Constrain that too." A quick-read reference is ticked only
// when the page holds a live read of THAT reference by the caller. Each case below is a way somebody could try to get the tick without having read.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, withReading, type Fixture } from "../test-helpers.js";
import { LabLevels } from "./lab-levels.js";
import { markObsolete } from "./reading-attempts.js";
import { setQrChecker } from "./qr-confirm.js";

let fx: Fixture, lv: LabLevels;
const REF = "qr:doc~11111111-0000-4000-8000-000000000001", OTHER = "qr:doc~22222222-0000-4000-8000-000000000002";
const readAt = (id: number) => (fx.db.prepare("SELECT read_at AS r FROM lab_reading WHERE id = ?").get(id) as { r: string | null }).r;
const pid = () => (fx.db.prepare("SELECT id FROM project LIMIT 1").get() as { id: number }).id;
const tick = (id: number, who = "me") => lv.tickReading(id, "agent-label", [who, "agent-label"]);

beforeEach(() => {
  fx = freshProject("needs-read"); lv = new LabLevels(fx.store); setQrChecker(() => ({ ok: true }));
  fx.store.upsertGraph("bp", "bp"); lv.setBuildPlan("bp", 1);
  fx.store.upsertNode({ graphKey: "bp", key: "n", title: "n", description: "", state: "pending", tags: [] });
  fx.store.upsertChecklistItem("n", "t1", "first task"); fx.store.upsertChecklistItem("n", "t2", "second task");
});
afterEach(() => { setQrChecker(() => ({ ok: true })); fx.cleanup(); });

describe("a quick-read reference is ticked only after a real read", () => {
  it("is refused with no read at all, stays unread, and the task cannot be ticked", () => {
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    expect(() => tick(r)).toThrow(/you have not read this Reading reference/);
    expect(readAt(r)).toBeNull();
    expect(() => fx.store.setItemDone("n", "t1", true)).toThrow(/not read yet/);
  });
  it("another session's read does not count", () => {
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    lv.markReadByAddress(REF, "someone-else");
    expect(() => tick(r)).toThrow(/you have not read/);
  });
  it("reading a different reference does not count", () => {
    const r = lv.addReading("n", "t1", REF, "A", "creator"); lv.addReading("n", "t2", OTHER, "B", "creator");
    lv.markReadByAddress(OTHER, "me");
    expect(() => tick(r)).toThrow(/you have not read/);
  });
  it("a read made before the reference was added does not count", () => {
    lv.markReadByAddress(REF, "me");
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    expect(() => tick(r)).toThrow(/you have not read/);
  });
  it("a read from before a compaction does not count", () => {
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    lv.markReadByAddress(REF, "me"); markObsolete(fx.db, pid(), "me");
    expect(() => tick(r)).toThrow(/you have not read/);
  });
  it("an empty caller name never matches", () => {
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    expect(() => lv.tickReading(r, "x", ["", ""])).toThrow(/you have not read/);
    expect(() => lv.tickReading(r, "x", [])).toThrow(/you have not read/);
  });
  it("after the caller's own read the tick works and the task can be ticked", () => {
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    lv.markReadByAddress(REF, "me");
    expect(tick(r).id).toBe(r);
    expect(readAt(r)).not.toBeNull();
    withReading(fx.db, "n", "t2");
    expect(fx.store.setItemDone("n", "t1", true)).toBe(true);
  });
  it("a reader who does not hold the task records the read but does not mark it read for the holder", () => {
    fx.db.prepare("INSERT INTO agent_session (project_id, session_id) VALUES (?, 'holder') ON CONFLICT (project_id) DO UPDATE SET session_id = 'holder'").run(pid());
    const r = lv.addReading("n", "t1", REF, "A", "creator");
    lv.markReadByAddress(REF, "me");
    expect(tick(r).reminder).toMatch(/held by another session/);
    expect(readAt(r)).toBeNull();
    lv.markReadByAddress(REF, "holder");
    expect(readAt(r)).not.toBeNull();
  });
  it("an address kind with no read event (url:) is ticked on the caller's word, as before", () => {
    const r = lv.addReading("n", "t1", "url:https://example.org/a", "A", "creator");
    expect(tick(r).id).toBe(r);
    expect(readAt(r)).not.toBeNull();
  });
});

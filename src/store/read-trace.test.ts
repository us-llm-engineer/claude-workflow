// The hover log of a Reading reference: its last 10 reads and verifies, newest first, with who, which verb and whether it passed. A reference that is not a qr passage has none.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { LabLevels } from "./lab-levels.js";
import { overview, readTrace } from "./read.js";

let fx: Fixture, pid: number;
const DOC = "web:doc-t", UUID = "eeeeeeee-1111-4222-8333-444455556666", ADDR = `qr:${DOC}~${UUID}`;
const touch = (n: number, verb = "read", ok = true, peer: string | null = "coder-l", uuid = UUID) => fx.store.obs.recordRead({ peer, verb, doc: DOC, uuid, ok, source: "cloud", at: `2026-11-18T10:00:${String(n).padStart(2, "0")}.000Z` });
beforeEach(() => {
  fx = freshProject("read-trace"); pid = (fx.db.prepare("SELECT id FROM project LIMIT 1").get() as { id: number }).id;
  const lv = new LabLevels(fx.store); fx.store.upsertGraph("bp", "bp"); lv.setBuildPlan("bp", 1);
  fx.store.upsertNode({ graphKey: "bp", key: "n", title: "n", description: "", state: "pending", tags: [] }); fx.store.upsertChecklistItem("n", "t", "task");
  lv.addReading("n", "t", ADDR, "a claim", "creator"); lv.addReading("n", "t", "url:https://example.org/page", "a page", "creator");
});
afterEach(() => fx.cleanup());
const trace = (address: string) => (overview(fx.db, pid).steps as { readings: { address: string; trace: unknown[] }[] }[]).flatMap((s) => s.readings).find((r) => r.address === address)!.trace;

describe("readTrace", () => {
  it("is empty before anyone touched the passage, and for an address that is not a qr passage", () => { expect(trace(ADDR)).toEqual([]); expect(trace("url:https://example.org/page")).toEqual([]); expect(readTrace(fx.db, pid, "node:whatever")).toEqual([]); });
  it("lists each touch newest first with time, who, verb and result (a verify and a failed read included)", () => {
    touch(1); touch(2, "verify"); touch(3, "read", false, null);
    expect(trace(ADDR)).toEqual([{ at: "2026-11-18T10:00:03.000Z", peer: null, verb: "read", ok: false }, { at: "2026-11-18T10:00:02.000Z", peer: "coder-l", verb: "verify", ok: true }, { at: "2026-11-18T10:00:01.000Z", peer: "coder-l", verb: "read", ok: true }]);
  });
  it("keeps only the last 10 (11 touches: the oldest is gone), and another passage's touches never appear", () => {
    for (let i = 1; i <= 11; i++) touch(i); touch(20, "read", true, "coder-l", "ffffffff-1111-4222-8333-444455556666");
    const t = trace(ADDR) as { at: string }[]; expect(t).toHaveLength(10); expect(t[0]!.at).toBe("2026-11-18T10:00:11.000Z"); expect(t[9]!.at).toBe("2026-11-18T10:00:02.000Z");
  });
});

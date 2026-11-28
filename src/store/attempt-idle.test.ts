// The Code attempt card shows the idle-fault state of its delegation.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("attempt-idle"); });
afterEach(() => fx.cleanup());
const T0 = Date.parse("2026-11-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const refs = [{ doc: "code:r@abc:src/a.ts", uuid: "aaaaaaaa-1111-4222-8333-444455556666" }];
const delegate = (s: number, by = "boss") => { const r = fx.store.obs.recordSend({ delegator: by, peer: "c1", refs: [], at: at(s) }); fx.store.attempts.open(r.send_id, by, "c1", at(s), { send_ids: r.send_ids, code_send_ids: r.code_send_ids }); };
const idle = (s: number) => fx.store.obs.sweep([], at(s), [{ peer: "c1", since: at(s) }]);
const latest = () => ((fx.store.attempts.list("c1") as any).attempts as any[]).map((a) => a.idle);

describe("attempt card: idle state of the delegation", () => {
  it("nothing shown before any idle alert", () => { delegate(0); expect(latest()).toEqual([null]); });
  it("shows the tracker out of two after each idle fault, and 'closed by the system' after the failed second alert", () => {
    delegate(0); idle(10); expect(latest()).toEqual([{ alerts: 1, max: 2, closed_by_system: false }]);
    idle(20); expect(latest()).toEqual([{ alerts: 2, max: 2, closed_by_system: false }]);
    idle(30); expect(latest()).toEqual([{ alerts: 0, max: 2, closed_by_system: true }]);
  });
  it("only the latest attempt of that Authority and coder carries it", () => {
    delegate(0); delegate(100); idle(110);
    const l = latest(); expect(l.filter((x) => x !== null)).toHaveLength(1); expect(l[l.length - 1]).toMatchObject({ alerts: 1 });
  });
});

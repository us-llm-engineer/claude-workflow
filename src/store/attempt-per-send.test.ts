// (Web UI, attempt-per-send-rule): a message sent while the coder still owes its report attaches to the open Code attempt; once the coder has answered,
// the next message opens a new one. Empty references open an attempt too.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("attempt-per-send"); });
afterEach(() => fx.cleanup());
const T0 = Date.parse("2026-11-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const send = (s: number, peer = "c1") => { const r = fx.store.obs.recordSend({ delegator: "boss", peer, refs: [], at: at(s) }); fx.store.attempts.open(r.send_id, "boss", peer, at(s), { send_ids: r.send_ids, code_send_ids: r.code_send_ids }); };
const attempts = (peer = "c1") => fx.db.prepare("SELECT read_attempt_id AS id, ended_at FROM code_attempt WHERE peer = ? ORDER BY read_attempt_id").all(peer) as { id: number; ended_at: string | null }[];
const sends = (id: number) => fx.db.prepare("SELECT count(*) AS n FROM code_attempt_send WHERE read_attempt_id = ?").get(id) as { n: number };

describe("one Code attempt per unanswered delegation", () => {
  it("a message with empty references opens an attempt", () => { send(0); expect(attempts()).toHaveLength(1); });
  it("a second and a third message before any reply attach to the same attempt (one attempt, all their sends)", () => {
    send(0); send(60); send(120);
    expect(attempts()).toHaveLength(1); expect(sends(attempts()[0]!.id).n).toBe(2);
  });
  it("after the coder's reply closes the attempt, the next message opens a new one", () => {
    send(0); fx.store.obs.recordReply({ from: "c1", to: "boss", at: at(30) }); fx.store.attempts.closeAll("c1", at(30), undefined);
    send(100);
    const a = attempts(); expect(a).toHaveLength(2); expect(a[0]!.ended_at).not.toBeNull(); expect(a[1]!.ended_at).toBeNull();
  });
  it("coders are independent: c2's message never joins c1's attempt", () => { send(0, "c1"); send(10, "c2"); expect(attempts("c1")).toHaveLength(1); expect(attempts("c2")).toHaveLength(1); });
});

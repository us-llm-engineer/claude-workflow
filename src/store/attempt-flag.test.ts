// The Code attempts list carries requires_no_commits.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("attempt-flag"); });
afterEach(() => fx.cleanup());
const T0 = Date.parse("2026-11-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const send = (s: number, flag?: boolean, peer = "c1") => { const r = fx.store.obs.recordSend({ delegator: "boss", peer, refs: [], at: at(s), ...(flag === undefined ? {} : { requires_no_commits: flag }) }); fx.store.attempts.open(r.send_id, "boss", peer, at(s), { send_ids: r.send_ids, code_send_ids: r.code_send_ids }); };
const flags = (peer = "c1") => ((fx.store.attempts.list(peer) as { attempts: { requires_no_commits: number; attempt_no: number }[] }).attempts).map((a) => a.requires_no_commits);

describe("attempt rows carry requires_no_commits", () => {
  it("default 1 (no commit needed), 0 when the delegation requires a commit", () => {
    send(0); fx.store.obs.recordReply({ from: "c1", to: "boss", at: at(10) }); fx.store.attempts.closeAll("c1", at(10), undefined);
    send(100, false);
    expect(flags()).toEqual([1, 0]);
  });
  it("a later message attached to the open attempt decides: the latest flag wins (as the final-report check does)", () => {
    send(0, false); send(30, true);
    expect(flags()).toEqual([1]);
    send(60, false);
    expect(flags()).toEqual([0]);
  });
  it("coders are independent", () => { send(0, false, "c1"); send(5, true, "c2"); expect(flags("c1")).toEqual([0]); expect(flags("c2")).toEqual([1]); });
});

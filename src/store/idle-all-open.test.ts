// Idle faults over every open delegation: one counting tracker per open delegation, all of them move by one on each idle fault, one message states each fault
// on its own, the coder keeps being alerted while any tracker is still running, and a tracker at its end escalates to the Creator and closes its channel.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("idle-all-open"); });
afterEach(() => fx.cleanup());
const T0 = Date.parse("2026-11-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const obs = () => fx.store.obs;
const delegate = (s: number, by: string, peer = "c1", requires_no_commits?: boolean) => obs().recordSend({ delegator: by, peer, refs: [], at: at(s), ...(requires_no_commits === undefined ? {} : { requires_no_commits }) } as never);
const close = (s: number, to: string, peer = "c1") => obs().recordReply({ from: peer, to, at: at(s), closed: true } as never);
/** An idle fault: the coder went idle at second s (the sweep runs at that moment). */
const idle = (s: number, peer = "c1") => obs().sweep([], at(s), [{ peer, since: at(s) }]);
const blocks = (t: string) => [...t.matchAll(/^(\d)\. .*?CODE:(\w+).*?delegation=(\w+).*?alerts=(\d)\/2/gm)].map((m) => `${m[3]}:${m[2]}:${m[4]}`);
const commit = (peer: string, s: number) => { fx.db.pragma("foreign_keys = OFF"); fx.db.prepare("INSERT INTO code_commit (uuid, project_id, repo_id, sha, subject, author_session, committed_at, merged_into, container_id) VALUES (?, ?, 1, ?, 'x', ?, ?, 'main', 1)").run(`u${s}${peer}`, fx.store.projectId, Math.abs(s * 7919 + 13).toString(16).padStart(8, "0").repeat(5), peer, at(s)); fx.db.pragma("foreign_keys = ON"); };
const rows = (rule: string) => fx.db.prepare("SELECT status FROM obs_alert WHERE rule = ? ORDER BY id").all(rule) as { status: string }[];
const trackers = () => fx.db.prepare("SELECT delegator, alerts FROM obs_idle_tracker ORDER BY delegator").all() as { delegator: string; alerts: number }[];

describe("one tracker per open delegation", () => {
  it("two open delegations: ONE message, a numbered block per delegation, oldest first, each at 1/2", () => {
    delegate(0, "alpha"); delegate(10, "boss");
    const r = idle(80); expect(r).toHaveLength(1);
    expect(r[0]!.text).toMatch(/^ACT NOW.*2 open delegations/); expect(blocks(r[0]!.text)).toEqual(["alpha:NO_FINAL_REPORT:1", "boss:NO_FINAL_REPORT:1"]);
  });
  it("every tracker moves by one at once on each idle fault", () => {
    delegate(0, "alpha"); delegate(10, "boss");
    idle(80); expect(trackers()).toEqual([{ delegator: "alpha", alerts: 1 }, { delegator: "boss", alerts: 1 }]);
    const r = idle(90); expect(blocks(r[0]!.text)).toEqual(["alpha:NO_FINAL_REPORT:2", "boss:NO_FINAL_REPORT:2"]); expect(trackers()).toEqual([{ delegator: "alpha", alerts: 2 }, { delegator: "boss", alerts: 2 }]);
  });
  it("both at their end: the next idle fault escalates BOTH (two Creator rows, both channels closed), and the coder gets no message", () => {
    delegate(0, "alpha"); delegate(10, "boss"); idle(80); idle(90);
    expect(idle(100)).toEqual([]);
    expect(rows("delegation_force_closed")).toHaveLength(2);   // one row per Authority whose delegation was closed
    expect(obs().openDelegation("c1", "alpha")).toBeNull(); expect(obs().openDelegation("c1", "boss")).toBeNull(); expect(trackers()).toEqual([]);
  });
  it("the alert persists while ANY tracker is still running: the older one ends and is escalated, the younger one keeps getting alerts with its own count", () => {
    delegate(0, "alpha"); idle(20);                    // alpha 1/2
    delegate(30, "boss"); idle(40);                    // alpha 2/2, boss 1/2
    const r3 = idle(50);                               // alpha is at its end: escalated and closed; boss 2/2 (its last alert)
    expect(blocks(r3[0]!.text)).toEqual(["boss:NO_FINAL_REPORT:2"]); expect(r3[0]!.text).toMatch(/LAST ALERT/);
    expect(obs().openDelegation("c1", "alpha")).toBeNull(); expect(obs().openDelegation("c1", "boss")).not.toBeNull(); expect(rows("delegation_force_closed")).toHaveLength(1);
    expect(idle(60)).toEqual([]);                      // boss is at its end now: escalated too, nothing left to tell the coder
    expect(obs().openDelegation("c1", "boss")).toBeNull();
  });
  it("faults are written separately in the one message: each delegation states its own fault, one of them needing a commit", () => {
    delegate(0, "alpha"); commit("c1", 20); delegate(30, "boss", "c1", false);
    const r = idle(80); expect(r).toHaveLength(1);
    expect(blocks(r[0]!.text)).toEqual(["alpha:NO_FINAL_REPORT:1", "boss:NO_FINAL_REPORT:1"]);
    expect(r[0]!.text).toMatch(/Fault: no send_message\(closed=true\)[^\n]*alpha/); expect(r[0]!.text).toMatch(/Fault: no send_message\(closed=true\)[^\n]*requires a commit[^\n]*boss/);
    expect(r[0]!.text).not.toMatch(/WRONG_END/);
  });
  it("closing one delegation drops its block; the other continues with its own count", () => {
    delegate(0, "alpha"); delegate(10, "boss"); idle(80);
    close(100, "alpha");
    const r = idle(110); expect(blocks(r[0]!.text)).toEqual(["boss:NO_FINAL_REPORT:2"]);
  });
  it("a delegation that opens later starts at 1/2 while the older one is already at 2/2", () => {
    delegate(0, "alpha"); idle(10); idle(20);
    delegate(30, "beta"); const r = idle(40);
    expect(blocks(r[0]!.text)).toEqual(["beta:NO_FINAL_REPORT:1"]); expect(obs().openDelegation("c1", "alpha")).toBeNull();   // alpha was escalated by this fault
  });
  it("a second message inside the same open delegation does not reset its tracker", () => {
    delegate(0, "alpha"); idle(10); delegate(15, "alpha");
    const r = idle(20); expect(blocks(r[0]!.text)).toEqual(["alpha:NO_FINAL_REPORT:2"]);
  });
  it("coders are independent: another coder's single delegation is counted on its own", () => {
    delegate(0, "alpha", "c1"); delegate(10, "boss", "c1"); delegate(5, "boss", "c2");
    idle(80, "c1"); const r = idle(80, "c2"); expect(blocks(r[0]!.text)).toEqual(["boss:NO_FINAL_REPORT:1"]);
  });
  it("a coder idle for more than 30 minutes is not woken, however many delegations are open", () => {
    delegate(0, "alpha"); delegate(10, "boss");
    expect(obs().sweep([], at(2000), [{ peer: "c1", since: at(20) }])).toEqual([]);
  });
  it("all closed: nothing is owed", () => {
    delegate(0, "alpha"); delegate(10, "boss"); close(20, "alpha"); close(25, "boss"); expect(idle(100)).toEqual([]);
  });
  it("the same idle instant is answered once even with several delegations (the periodic tick repeats it)", () => {
    delegate(0, "alpha"); delegate(10, "boss");
    expect(idle(80)).toHaveLength(1); expect(obs().sweep([], at(100), [{ peer: "c1", since: at(80) }])).toEqual([]); expect(trackers()).toEqual([{ delegator: "alpha", alerts: 1 }, { delegator: "boss", alerts: 1 }]);
  });
});

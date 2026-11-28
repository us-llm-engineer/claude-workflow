// send_message(closed=false by default) keeps a delegation open; only the Receiver's send_message(closed=true) closes it.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("closed-flag"); });
afterEach(() => fx.cleanup());
const T0 = Date.parse("2026-11-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const obs = () => fx.store.obs;
const delegate = (s: number, peer = "c1", by = "boss", flag?: boolean) => obs().recordSend({ delegator: by, peer, refs: [], at: at(s), ...(flag === undefined ? {} : { requires_no_commits: flag }) } as never);
const reply = (s: number, closed?: boolean, peer = "c1", to = "boss") => obs().recordReply({ from: peer, to, at: at(s), ...(closed === undefined ? {} : { closed }) } as never);
const sweep = (s: number, peer = "c1") => obs().sweep([], at(s), [{ peer, since: at(s) }]);   // the idle event happens at the instant of the sweep
const rows = (rule: string) => fx.db.prepare("SELECT status, code FROM obs_alert WHERE rule = ? ORDER BY id").all(rule) as { status: string; code: string }[];

describe("openDelegation: the channel between an Authority and a Receiver", () => {
  it("none before any message; open after the first Authority message, naming it and when it began", () => {
    expect(obs().openDelegation("c1")).toBeNull();
    delegate(0); expect(obs().openDelegation("c1")).toEqual({ delegator: "boss", since: at(0) });
  });
  it("a second Authority message attaches: still one delegation, the first start", () => { delegate(0); delegate(30); expect(obs().openDelegation("c1")).toEqual({ delegator: "boss", since: at(0) }); });
  it("a reply with closed=false leaves it open; closed=true (and the default) closes it", () => {
    delegate(0); reply(10, false); expect(obs().openDelegation("c1")).not.toBeNull();
    reply(20, true); expect(obs().openDelegation("c1")).toBeNull();
    delegate(100); reply(110); expect(obs().openDelegation("c1")).toBeNull();
  });
  it("a new message after the close opens a new delegation", () => { delegate(0); reply(10, true); delegate(100); expect(obs().openDelegation("c1")).toEqual({ delegator: "boss", since: at(100) }); });
  it("coders and Authorities are independent", () => { delegate(0, "c1"); delegate(5, "c2", "alpha"); expect(obs().openDelegation("c1")!.delegator).toBe("boss"); expect(obs().openDelegation("c2")!.delegator).toBe("alpha"); reply(10, true, "c2", "alpha"); expect(obs().openDelegation("c2")).toBeNull(); expect(obs().openDelegation("c1")).not.toBeNull(); });
  it("a reply to someone who is not the delegator is not recorded and closes nothing", () => { delegate(0); expect(reply(10, true, "c1", "someone")).toBe(false); expect(obs().openDelegation("c1")).not.toBeNull(); });
});

describe("the idle check follows the channel, not any message", () => {
  it("an idle coder that only sent closed=false messages still has an open delegation: NO_FINAL_REPORT, counted 1/2 then 2/2; the closing message stops it", () => {
    delegate(0); reply(10, false);
    const r = sweep(60); expect(r).toHaveLength(1); expect(r[0]!.text).toMatch(/NO_FINAL_REPORT.*alerts=1\/2/s); expect(rows("no_final_report")).toEqual([]);
    reply(70, false); expect(obs().openDelegation("c1")).not.toBeNull();
    expect(sweep(80)[0]!.text).toMatch(/alerts=2\/2/);
    reply(90, true); expect(obs().openDelegation("c1")).toBeNull(); expect(sweep(100)).toEqual([]);
  });
  it("the closing message alone ends it: no alert for a coder that closed", () => { delegate(0); reply(10, true); expect(sweep(60)).toEqual([]); });
  it("requires commits: a non-closing reply keeps the delegation open (NO_FINAL_REPORT); once the closing reply lands with no commit, nothing is owed and no coder alert is sent", () => {
    delegate(0, "c1", "boss", false); reply(10, false);
    expect(sweep(60)[0]!.text).toMatch(/NO_FINAL_REPORT/);
    reply(70, true);
    expect(sweep(400)).toEqual([]);
  });
  it("the window of an Authority that is not the Creator works the same: the alert names that Authority", () => {
    delegate(0, "c1", "alpha"); const r = sweep(60); expect(r[0]!.text).toMatch(/final report to alpha/);
  });
});

describe("storage", () => {
  it("obs_message keeps closed per reply: 1 by default and when true, 0 when false", () => {
    delegate(0); reply(10); reply(20, false); reply(30, true);
    expect(fx.db.prepare("SELECT closed FROM obs_message WHERE role = 'C' ORDER BY id").all()).toEqual([{ closed: 1 }, { closed: 0 }, { closed: 1 }]);
  });
});

describe("one channel per Authority and Obeyer pair (live finding 2026-11-14: a Creator message attached to another Authority's open delegation and the coder's reply to the Creator was refused)", () => {
  it("openDelegation(peer, delegator) answers per pair: alpha's open delegation does not make boss's open, and boss's own first message opens its own", () => {
    delegate(0, "c1", "alpha");
    expect(obs().openDelegation("c1", "alpha")).toEqual({ delegator: "alpha", since: at(0) }); expect(obs().openDelegation("c1", "boss")).toBeNull();
    delegate(30, "c1", "boss"); expect(obs().openDelegation("c1", "boss")).toEqual({ delegator: "boss", since: at(30) }); expect(obs().openDelegation("c1", "alpha")).toEqual({ delegator: "alpha", since: at(0) });
  });
  it("a closing reply to boss closes only boss's channel; alpha's stays open; and a reply to the EARLIER delegator is recorded though it is not the latest", () => {
    delegate(0, "c1", "alpha"); delegate(30, "c1", "boss");
    expect(reply(40, true, "c1", "alpha")).toBe(true); expect(obs().openDelegation("c1", "alpha")).toBeNull(); expect(obs().openDelegation("c1", "boss")).not.toBeNull();
    expect(reply(50, true, "c1", "boss")).toBe(true); expect(obs().openDelegation("c1", "boss")).toBeNull();
  });
  it("a closing reply to alpha does not close boss's window for the idle check: the coder is still alerted for boss's open delegation, and the alert names boss", () => {
    delegate(0, "c1", "alpha"); delegate(10, "c1", "boss"); reply(20, true, "c1", "alpha");
    const r = sweep(80); expect(r).toHaveLength(1); expect(r[0]!.text).toMatch(/final report to boss/);
  });
  it("with two open delegations the idle alert names the older one first (and the newer one in the same message)", () => {
    delegate(0, "c1", "alpha"); delegate(10, "c1", "boss");
    expect(sweep(80)[0]!.text).toMatch(/final report to alpha/);
  });
  it("without a delegator argument the answer is the oldest open delegation (kept for older callers)", () => { delegate(0, "c1", "alpha"); delegate(10, "c1", "boss"); expect(obs().openDelegation("c1")).toEqual({ delegator: "alpha", since: at(0) }); });
});

//: a closing report that was QUEUED is recorded when the queue delivers it, which can be after the Authority's next delegation. The reply belongs
// where it was SENT, not where it was inserted: it closes the delegation it answered and never the next one.
describe("a reply is placed by its send time, not by insertion order", () => {
  it("send 00:00, send 00:20, the report sent at 00:10 recorded last: the second delegation stays open, since 00:20", () => {
    delegate(0, "c1", "boss"); delegate(20, "c1", "boss"); reply(10, true, "c1", "boss");
    expect(obs().openDelegation("c1", "boss")).toEqual({ delegator: "boss", since: at(20) });
  });
  it("the idle check still alerts for the second delegation (not suppressed by the late reply)", () => {
    delegate(0, "c1", "boss"); delegate(20, "c1", "boss"); reply(10, true, "c1", "boss");
    const r = sweep(60); expect(r).toHaveLength(1); expect(r[0]!.text).toMatch(/NO_FINAL_REPORT/);
  });
  it("then the coder's real report for the second delegation is accepted and closes it", () => {
    delegate(0, "c1", "boss"); delegate(20, "c1", "boss"); reply(10, true, "c1", "boss"); reply(30, true, "c1", "boss");
    expect(obs().openDelegation("c1", "boss")).toBeNull();
  });
  it("a reply at the very instant of a delegation, recorded after it, counts as after it (ties by insertion)", () => {
    delegate(0, "c1", "boss"); reply(0, true, "c1", "boss"); expect(obs().openDelegation("c1", "boss")).toBeNull();
  });
  it("the same holds per pair: a late report to alpha never closes boss's delegation", () => {
    delegate(0, "c1", "alpha"); delegate(5, "c1", "boss"); delegate(20, "c1", "alpha"); reply(10, true, "c1", "alpha");
    expect(obs().openDelegation("c1", "alpha")).toEqual({ delegator: "alpha", since: at(20) }); expect(obs().openDelegation("c1", "boss")).toEqual({ delegator: "boss", since: at(5) });
  });
  it("a late-recorded reply writes no negative interval: its timing is not meaningful once the order differs", () => {
    delegate(0, "c1", "boss"); delegate(20, "c1", "boss"); reply(10, true, "c1", "boss");
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM obs_interval WHERE seconds < 0").get()).toEqual({ n: 0 });
  });
  it("in-order replies behave as before (control)", () => { delegate(0, "c1", "boss"); reply(10, true, "c1", "boss"); delegate(20, "c1", "boss"); expect(obs().openDelegation("c1", "boss")).toEqual({ delegator: "boss", since: at(20) }); });
  it("a late closing report does not close a Code attempt that began after the report was sent", () => {
    const open = (s: number) => { const r = obs().recordSend({ delegator: "boss", peer: "c1", refs: [], at: at(s) }); fx.store.attempts.open(r.send_id, "boss", "c1", at(s), { send_ids: r.send_ids, code_send_ids: r.code_send_ids }); };
    open(0); expect(fx.store.attempts.closeAll("c1", at(5), undefined)).toHaveLength(1);   // the first attempt ends normally
    open(20);                                                                                // the next delegation began
    expect(fx.store.attempts.closeAll("c1", at(10), undefined)).toEqual([]);               // a report sent at 10 (recorded late) cannot close it
    expect((fx.db.prepare("SELECT started_at FROM code_attempt WHERE peer = 'c1' AND ended_at IS NULL").all() as { started_at: string }[]).map((r) => r.started_at)).toEqual([at(20)]);
    expect(fx.store.attempts.closeAll("c1", at(30), undefined)).toHaveLength(1);           // its own report closes it
  });
});

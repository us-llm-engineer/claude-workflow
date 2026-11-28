// The automatic stop-assigning rule (migration 096): counters, the stop, what it releases, who lifts it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { freshProject, withReading, type Fixture, workerPermissionFixture } from "../test-helpers.js";
import { delegateWork, idleReminder, openDelegations, reassignWork } from "./execution.js";
import { gateTool } from "./modes.js";
import { STRIKE_LIMIT, isStopped, liftStop, listStops, recordStrike } from "./worker-strikes.js";

let fx: Fixture, duc: string;
const T0 = Date.parse("2026-11-17T10:00:00Z"), S = ["sess-aaaa-0001", "sess-bbbb-0002", "sess-cccc-0003"];
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
const stateOf = (k: string) => (fx.db.prepare("SELECT state FROM work_node WHERE key = ?").get(k) as { state: string }).state;
const strikes = (kind?: string) => (fx.db.prepare("SELECT COUNT(*) AS n FROM worker_strike" + (kind ? " WHERE kind = ?" : "")).get(...(kind ? [kind] : [])) as { n: number }).n;
const hand = (k: string, s: string, i: number) => delegateWork(fx.store, k, s, "creator", new Date(T0 + i * 31_000));
beforeEach(() => {
  fx = freshProject("strikes"); duc = fs.mkdtempSync(path.join(os.tmpdir(), "st-")); process.env.CW_DUC_DIR = duc;
  fx.store.upsertGraph("g", "G"); for (const k of ["n1", "n2", "n3"]) { fx.store.upsertNode({ graphKey: "g", key: k, title: k } as never); fx.store.upsertChecklistItem(k, "t", "a task"); }
});
afterEach(() => { fx.cleanup(); fs.rmSync(duc, { recursive: true, force: true }); delete process.env.CW_DUC_DIR; });

describe("counters: the limit is exact, per kind, per session", () => {
  for (const kind of ["refused_call", "no_report", "idle_ignored"] as const) it(`${kind}: ${STRIKE_LIMIT[kind] - 1} strikes do not stop, strike ${STRIKE_LIMIT[kind]} does, and only once`, () => {
    for (let i = 1; i < STRIKE_LIMIT[kind]; i++) expect(recordStrike(fx.store, S[0]!, kind, "x")).toEqual({ strikes: i, stopped: false });
    expect(isStopped(fx.store, S[0]!)).toBe(false);
    expect(recordStrike(fx.store, S[0]!, kind, "x")).toMatchObject({ stopped: true }); expect(isStopped(fx.store, S[0]!)).toBe(true);
    expect(recordStrike(fx.store, S[0]!, kind, "x").stopped, "already stopped: no second stop").toBe(false);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM worker_stop").get()).toEqual({ n: 1 });
  });
  it("kinds do not add up and sessions do not share strikes", () => {
    recordStrike(fx.store, S[0]!, "refused_call", "x"); recordStrike(fx.store, S[0]!, "refused_call", "x"); recordStrike(fx.store, S[0]!, "no_report", "x"); recordStrike(fx.store, S[1]!, "refused_call", "x");
    expect(isStopped(fx.store, S[0]!)).toBe(false); expect(isStopped(fx.store, S[1]!)).toBe(false);
  });
  it("a short session id counts nothing", () => { expect(recordStrike(fx.store, "short", "no_report", "x")).toEqual({ strikes: 0, stopped: false }); expect(strikes()).toBe(0); });
});

describe("the stop", () => {
  it("releases the session's open orders (nodes back to pending), refuses new Work for it, alerts the Creator once, and leaves others alone", () => {
    hand("n1", S[0]!, 0); hand("n2", S[1]!, 1);
    recordStrike(fx.store, S[0]!, "no_report", "x"); recordStrike(fx.store, S[0]!, "no_report", "x");
    expect(stateOf("n1")).toBe("pending"); expect(stateOf("n2")).toBe("active");
    expect(openDelegations(fx.store).map((o) => o.session)).toEqual([S[1]]);
    expect(fx.db.prepare("SELECT closed_reason FROM work_delegation WHERE session_id = ?").get(S[0])).toEqual({ closed_reason: "released" });
    expect(attempt(() => hand("n3", S[0]!, 2))).toMatch(/is stopped: it reached 2 no report strike\(s\).*Only the human lifts/);
    expect(attempt(() => reassignWork(fx.store, "n2", S[0]!, "moving it to a session that was stopped", "creator", new Date(T0 + 90_000)))).toMatch(/is stopped/);
    expect(stateOf("n3")).toBe("pending");
    expect(fx.db.prepare("SELECT content FROM channel_outbox WHERE kind = 'worker_stopped'").all()).toHaveLength(1);   // one alert to the Creator, saying what to do
  });
  it("lifting is the human's: strikes count afresh, the session can get Work again, a second lift is refused", () => {
    recordStrike(fx.store, S[0]!, "idle_ignored", "x"); recordStrike(fx.store, S[0]!, "idle_ignored", "x");
    liftStop(fx.store, S[0]!); expect(isStopped(fx.store, S[0]!)).toBe(false);
    expect(attempt(() => liftStop(fx.store, S[0]!))).toMatch(/is not stopped/);
    expect(listStops(fx.store)).toMatchObject([{ session: S[0], kind: "idle_ignored", strikes: 2, lifted: true }]);
    expect(recordStrike(fx.store, S[0]!, "idle_ignored", "x")).toEqual({ strikes: 1, stopped: false });   // afresh
    expect(attempt(() => hand("n1", S[0]!, 0))).toBeNull();
  });
  it("the database refuses to edit or delete a strike or a stop", () => {
    recordStrike(fx.store, S[0]!, "no_report", "x"); recordStrike(fx.store, S[0]!, "no_report", "x");
    expect(attempt(() => fx.db.prepare("UPDATE worker_strike SET detail = 'y'").run())).toMatch(/never edited/);
    expect(attempt(() => fx.db.prepare("DELETE FROM worker_strike").run())).toMatch(/kept for history/);
    expect(attempt(() => fx.db.prepare("UPDATE worker_stop SET strikes = 9").run())).toMatch(/only lifted/);
    expect(attempt(() => fx.db.prepare("UPDATE worker_stop SET lifted_at = 'now', lifted_by = 'creator'").run())).toBeTruthy();
  });
});

describe("where the strikes come from", () => {
  it("a Worker calling page tools it was not allowed is a refused_call strike each time; the third stops it; a Creator's refusals count nothing", () => {
    for (let i = 0; i < 3; i++) expect(attempt(() => gateTool(fx.store, "upsert_node", "worker x", S[0]!, "worker"))).toMatch(/Worker session/);
    expect(strikes("refused_call")).toBe(3); expect(isStopped(fx.store, S[0]!)).toBe(true);
    expect(attempt(() => gateTool(fx.store, "get_my_work", "worker x", S[1]!, "worker"))).toBeNull(); expect(strikes()).toBe(3);   // an allowed call is no strike
  });
  it("the Stop hook: the first idle alerts, an idle with no new task ticked is a strike, progress is not; two strikes stop the session", () => {
    hand("n1", S[0]!, 0);
    idleReminder(fx.store, S[0]!.slice(0, 8)); expect(strikes()).toBe(0);                   // first idle: the alert
    idleReminder(fx.store, S[0]!.slice(0, 8)); expect(strikes("idle_ignored")).toBe(1);      // again, nothing ticked
    fx.store.upsertChecklistItem("n1", "t1", "t1"); fx.store.upsertChecklistItem("n1", "t2", "t2");   // two tasks appear: still open, no progress
    idleReminder(fx.store, S[0]!.slice(0, 8)); expect(isStopped(fx.store, S[0]!)).toBe(true);
  });
  it("progress between idles is no strike", () => {
    fx.store.upsertChecklistItem("n1", "t1", "t1"); fx.store.upsertChecklistItem("n1", "t2", "t2"); hand("n1", S[0]!, 0);
    idleReminder(fx.store, S[0]!.slice(0, 8));
    withReading(fx.db, "n1", "t1"); withReading(fx.db, "n1", "t"); fx.store.setItemDone("n1", "t1", true);
    idleReminder(fx.store, S[0]!.slice(0, 8)); idleReminder(fx.store, S[0]!.slice(0, 8));
    expect(strikes()).toBe(1);   // the first repeat after progress only re-bases; the second has no progress since
  });
});

describe("worker-side lease check", () => {
  it("a Worker with an open order and no valid lease is refused page tools it is allowed to use; reads and report tools pass; a valid lease or no order lets it through", async () => {
    const { leaseRenew } = await import("./lease.js");
    const perm = await workerPermissionFixture(); onTestFinished(() => perm.restore());
    perm.grant(fx.store.uuid, S[0]!, "note");   // upsert_node is a note tool: the human granted that permission in the desktop app
    expect(attempt(() => gateTool(fx.store, "upsert_node", "w", S[0]!, "worker")), "no order yet: not asked").toBeNull();
    hand("n1", S[0]!, 0);
    expect(attempt(() => gateTool(fx.store, "upsert_node", "w", S[0]!, "worker"))).toMatch(/needs a valid lease.*none \(none\)/);
    expect(attempt(() => gateTool(fx.store, "get_my_work", "w", S[0]!, "worker")), "reads pass").toBeNull();
    leaseRenew(fx.store, S[0]!, null);
    expect(attempt(() => gateTool(fx.store, "upsert_node", "w", S[0]!, "worker"))).toBeNull();
  });
});

// (interview Round 2, decision gate-never-reported-session): the six-action count starts at the first Work-order message of a session, so a session that never reports is limited too; the mark is stored in the database and, where the session runs, under ~/.claude/duc-workflow/<session id>/. Plus get_my_work: a Worker reads only the Work order it holds.
// Claims: (1) delegate_work writes the mark once (database + local folder), never overwritten, never outside the folder for an odd id; (2) a session with a work order is limited from the mark: 5 pass, 6 refuse, 7 refuse, actions BEFORE the mark do not count, a report resets; (3) a session with no work order and no report stays unlimited; (4) get_my_work shows this session's open orders only; (5) a seeded walk agrees with a reference count.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, withReading, withTask, type Fixture } from "../test-helpers.js";
import { ACTION_LIMIT, gateTool } from "./modes.js";
import { delegateWork, firstWorkOrderAt, myWork, releaseWork, writeLocalMark, WORKER_TOOLS } from "./execution.js";
import { TOOL_CLASS } from "./modes.js";

let fx: Fixture, projDir: string, ducDir: string;
const S1 = "worker-aaaa-1111", S2 = "worker-bbbb-2222", T0 = Date.parse("2026-11-17T10:00:00Z");
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
type Ev = { tool: string; atMs: number };
const write = (session: string, evs: Ev[]) => { fs.mkdirSync(path.join(projDir, "proj"), { recursive: true }); fs.writeFileSync(path.join(projDir, "proj", `${session}.jsonl`), evs.map((e) => JSON.stringify({ type: "assistant", timestamp: new Date(e.atMs).toISOString(), message: { content: [{ type: "tool_use", name: e.tool }] } })).join("\n") + "\n"); };
const calls = (k: number, from: number, tool = "Bash"): Ev[] => Array.from({ length: k }, (_, i) => ({ tool, atMs: from + i * 1000 }));
const gate = (session = S1, tool = "add_comment") => attempt(() => gateTool(fx.store, tool, "agent", session, "creator"));
beforeEach(() => {
  fx = freshProject("womark"); projDir = fs.mkdtempSync(path.join(os.tmpdir(), "wom-p-")); ducDir = fs.mkdtempSync(path.join(os.tmpdir(), "wom-d-"));
  process.env.CW_CLAUDE_PROJECTS = projDir; process.env.CW_DUC_DIR = ducDir;
  fx.store.upsertGraph("g", "G"); for (const k of ["n1", "n2", "n3"]) { fx.store.upsertNode({ graphKey: "g", key: k, title: `Node ${k}`, description: `Change: ${k}. Done when: green.` } as never); withTask(fx.store, k); }
});
afterEach(() => { fx.cleanup(); for (const d of [projDir, ducDir]) fs.rmSync(d, { recursive: true, force: true }); delete process.env.CW_CLAUDE_PROJECTS; delete process.env.CW_DUC_DIR; });

describe("the first-work-order mark", () => {
  it("is written once to the database and to ~/.claude/duc-workflow/<session>/ and a second order for the same session does not move it", () => {
    expect(firstWorkOrderAt(fx.store, S1)).toBeNull(); expect(fs.existsSync(path.join(ducDir, S1))).toBe(false);
    delegateWork(fx.store, "n1", S1, "creator", new Date(T0));
    expect(firstWorkOrderAt(fx.store, S1)).toBe(new Date(T0).toISOString());
    const f = path.join(ducDir, S1, "first-work-order.json"), j = JSON.parse(fs.readFileSync(f, "utf8"));
    expect(j).toEqual({ session: S1, first_work_order_at: new Date(T0).toISOString(), node: "n1" });
    delegateWork(fx.store, "n2", S2, "creator", new Date(T0 + 31_000));       // another session: its own folder
    expect(JSON.parse(fs.readFileSync(path.join(ducDir, S2, "first-work-order.json"), "utf8")).node).toBe("n2");
    releaseWork(fx.store, "n1", "re-delegate for the test of the mark", "creator");
    delegateWork(fx.store, "n3", S1, "creator", new Date(T0 + 70_000));
    expect(firstWorkOrderAt(fx.store, S1), "the mark stays the FIRST order").toBe(new Date(T0).toISOString());
    expect(JSON.parse(fs.readFileSync(f, "utf8")).node, "the folder keeps its first mark too").toBe("n1");
  });
  it.each([["../escape-me-0001"], ["a/b/c-session-1"], ["short"], ["x".repeat(81)], ["spaces in id 123"]])("an id like %j never creates a folder outside the duc directory", (bad) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "wom-esc-")), duc = path.join(parent, "duc"); fs.mkdirSync(duc);   // a private parent: whatever escapes the duc folder lands HERE and is seen
    try { writeLocalMark(bad, new Date(T0).toISOString(), "n1", duc); expect(fs.readdirSync(duc), "nothing inside").toEqual([]); expect(fs.readdirSync(parent), "nothing beside it").toEqual(["duc"]); } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });
  it("an unwritable folder never breaks delegation: the database still holds the mark", () => {
    process.env.CW_DUC_DIR = path.join(ducDir, "file-not-dir"); fs.writeFileSync(path.join(ducDir, "file-not-dir"), "x");
    expect(attempt(() => delegateWork(fx.store, "n1", S1, "creator", new Date(T0)))).toBeNull(); expect(firstWorkOrderAt(fx.store, S1)).not.toBeNull();
  });
});

describe("the six-action gate counts from the first work order", () => {
  beforeEach(() => { delegateWork(fx.store, "n1", S1, "creator", new Date(T0)); });
  it("below, at and above the limit: 5 actions pass, 6 and 7 are refused with why and what to do, although the session never reported", () => {
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM action_trace_log WHERE session_id = ?").get(S1) as { n: number }).n, "it never reported").toBe(0);
    write(S1, calls(ACTION_LIMIT - 1, T0 + 5000)); expect(gate()).toBeNull();
    write(S1, calls(ACTION_LIMIT, T0 + 5000)); expect(gate()).toMatch(/6 actions since your last action-trace report \(the limit is 6\).*What to do: call report_action_trace now/s);
    write(S1, calls(ACTION_LIMIT + 1, T0 + 5000)); expect(gate()).toMatch(/7 actions since/);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM system_log WHERE kind = 'refusal'").get()).toEqual({ n: 2 });
  });
  it("actions made BEFORE the first work order do not count; a report after the mark resets; reads of the traces always pass", () => {
    write(S1, [...calls(20, T0 - 100_000), ...calls(5, T0 + 5000)]); expect(gate(), "20 old actions + 5 since the order").toBeNull();
    write(S1, [...calls(20, T0 - 100_000), ...calls(6, T0 + 5000)]); expect(gate()).toMatch(/6 actions/);
    write(S1, [...calls(6, T0 + 5000), { tool: "mcp__x__report_action_trace", atMs: T0 + 20_000 }, ...calls(5, T0 + 21_000)]); expect(gate()).toBeNull();
    write(S1, [...calls(6, T0 + 5000), { tool: "mcp__x__report_action_trace", atMs: T0 + 20_000 }, ...calls(6, T0 + 21_000)]); expect(gate()).toMatch(/6 actions/);
    write(S1, calls(30, T0 + 5000)); for (const t of ["report_action_trace", "get_action_traces", "get_mode"]) expect(gate(S1, t), t).toBeNull();
  });
  it("a session with no work order and no report stays unlimited, another session's order does not limit it, and a released order keeps the mark", () => {
    write(S2, calls(25, T0 + 5000)); expect(gate(S2)).toBeNull();
    releaseWork(fx.store, "n1", "the worker left, release it", "creator"); write(S1, calls(9, T0 + 5000)); expect(gate(), "the mark is the first order, even after the release").toMatch(/9 actions/);
  });
  it("a transcript that cannot be read never blocks (fail open on the file, as before)", () => { expect(gate()).toBeNull(); });
});

describe("get_my_work", () => {
  it("shows only the open orders of the calling session, with description and tasks; none for another session, none after the release", () => {
    fx.store.upsertChecklistItem("n1", "t1", "first task"); withReading(fx.db, "n1", "t1"); withReading(fx.db, "n1", "t"); fx.store.setItemDone("n1", "t1", true); fx.store.upsertChecklistItem("n1", "t2", "second task");
    delegateWork(fx.store, "n1", S1, "creator", new Date(T0)); delegateWork(fx.store, "n2", S2, "creator", new Date(T0 + 31_000));
    const mine = myWork(fx.store, S1);
    expect(mine.work.map((w) => w.node)).toEqual(["n1"]); expect(mine.work[0]!.description).toContain("Done when"); expect(mine.work[0]!.tasks).toEqual([{ name: "t", title: "the one atomic task", done: false }, { name: "t1", title: "first task", done: true }, { name: "t2", title: "second task", done: false }]);   // "t" is the setup task every Work item needs (migration 099)
    expect(mine.first_work_order_at).toBe(new Date(T0).toISOString());
    expect(myWork(fx.store, S2).work.map((w) => w.node)).toEqual(["n2"]); expect(myWork(fx.store, "nobody-0000-0000").work).toEqual([]); expect(myWork(fx.store, null)).toEqual({ work: [], first_work_order_at: null });
    releaseWork(fx.store, "n1", "released to check it disappears", "creator"); expect(myWork(fx.store, S1).work).toEqual([]);
  });
  it("is a read tool a Worker may call", () => { expect(WORKER_TOOLS.has("get_my_work")).toBe(true); expect(TOOL_CLASS["get_my_work"]).toBe("read"); });
});

describe("a seeded walk agrees with a reference count", () => {
  it("for 200 random transcripts the gate refuses exactly when the actions since the later of the mark and the last report reach the limit", () => {
    delegateWork(fx.store, "n1", S1, "creator", new Date(T0));
    let seed = 99; const r = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    let refused = 0, passed = 0;
    for (let i = 0; i < 200; i++) {
      const evs: Ev[] = []; let t = T0 - 50_000;
      for (let k = 0, len = Math.floor(r() * 14); k < len; k++) { t += 1000 + Math.floor(r() * 20_000); evs.push({ tool: r() < 0.12 ? "mcp__x__report_action_trace" : "Bash", atMs: t }); }
      let want = 0; for (const e of evs) { if (e.atMs < T0) continue; if (/report_action_trace$/.test(e.tool)) want = 0; else want += 1; }
      write(S1, evs); const msg = gate(); const refuse = want >= ACTION_LIMIT;
      expect(msg === null, `step ${i}: want ${want} -> ${refuse ? "refuse" : "pass"}, got ${msg}`).toBe(!refuse); refuse ? refused++ : passed++;
    }
    expect(refused, "both outcomes were exercised").toBeGreaterThan(5); expect(passed).toBeGreaterThan(5);
  });
});

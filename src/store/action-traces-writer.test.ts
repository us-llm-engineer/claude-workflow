// Migration 088: action-trace rules in the schema, the writer, the stuck store, the transcript counter and the six-action gate.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { reportTraces, listTraces, allowedNext, stuckOnIdle, STUCK_AFTER } from "./trace-writer.js";
import { gateTool, ACTION_LIMIT } from "./modes.js";
import { actionsBeforeCall, actionsSinceReport, findTranscript } from "./transcript.js";

let fx: Fixture, dir: string;
const SESSION = "session-aaaa-1111";
const attempt = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return (e as Error).message; } };
const rep = (items: Parameters<typeof reportTraces>[4], node = "n1", session: string | null = SESSION, counted: number | null = null) => reportTraces(fx.store, node, session, "working", items, counted);
const stateOf = (id: number) => (fx.db.prepare("SELECT state FROM action_trace WHERE id = ?").get(id) as { state: string }).state;
beforeEach(() => { fx = freshProject("atw"); dir = fs.mkdtempSync(path.join(os.tmpdir(), "atw-")); process.env.CW_CLAUDE_PROJECTS = dir; fx.store.upsertGraph("g", "G"); fx.store.upsertNode({ graphKey: "g", key: "n1", title: "N1" } as never); fx.store.upsertNode({ graphKey: "g", key: "n2", title: "N2" } as never); });
afterEach(() => { fx.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); delete process.env.CW_CLAUDE_PROJECTS; });

describe("the transition rules (schema)", () => {
  it("the table holds exactly the allowed moves; confusing to pursuit and doing to pursuit are NOT in it", () => {
    expect(allowedNext(fx.store, "confusing")).toEqual(expect.arrayContaining(["clear", "doing", "done", "discarded"])); expect(allowedNext(fx.store, "confusing")).not.toContain("pursuit");
    expect(allowedNext(fx.store, "doing")).not.toContain("pursuit"); expect(allowedNext(fx.store, "clear")).toContain("pursuit"); expect(allowedNext(fx.store, "pursuit")).toEqual(expect.arrayContaining(["doing", "done", "discarded"]));
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM action_trace_transition").get() as { n: number }).n).toBe(15);
  });
  it("the rules cannot be edited and the database refuses a forbidden move even when the writer is bypassed", () => {
    expect(attempt(() => fx.db.prepare("INSERT INTO action_trace_transition (from_state, to_state) VALUES ('confusing', 'pursuit')").run())).toMatch(/rules are fixed/);
    expect(attempt(() => fx.db.prepare("DELETE FROM action_trace_transition").run())).toMatch(/rules are fixed/);
    const id = rep([{ label: "tie-break on equal distance", state: "confusing" }]).created[0]!;
    expect(attempt(() => fx.db.prepare("UPDATE action_trace SET state = 'pursuit' WHERE id = ?").run(id))).toMatch(/transition is not allowed/);
    fx.db.prepare("UPDATE action_trace SET state = 'done' WHERE id = ?").run(id);
    expect(attempt(() => fx.db.prepare("UPDATE action_trace SET state = 'doing' WHERE id = ?").run(id))).toMatch(/final/);
    expect(attempt(() => fx.db.prepare("UPDATE action_trace SET label = 'renamed' WHERE id = ?").run(rep([{ label: "another line", state: "doing" }]).created[0]!))).toMatch(/keeps its Work item and its label/);
  });
});

describe("the writer", () => {
  it("a new trace starts confusing, clear or doing; the report is a log with every live trace's state", () => {
    const r = rep([{ label: "which courier is nearest", state: "confusing" }, { label: "read the haversine notes", state: "doing" }]);
    expect(r.created).toHaveLength(2); expect(r.log).toBe(1); expect(r.traces.map((t) => t.state)).toEqual(["confusing", "doing"]);
    expect(fx.db.prepare("SELECT session_id FROM action_trace_log").get()).toEqual({ session_id: SESSION });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM action_trace_log_entry").get()).toEqual({ n: 2 });
    expect(attempt(() => rep([{ label: "already pursuing", state: "pursuit" }]))).toMatch(/starts as confusing, clear, doing, not pursuit/);
    expect(attempt(() => rep([{ label: "ab", state: "doing" }]))).toMatch(/label of 3 to 500/);
  });
  it("the refusals name the trace, where it is and where it may go; confusing to pursuit says it must be clear first; nothing of a refused report is stored", () => {
    const id = rep([{ label: "which courier is nearest", state: "confusing" }]).created[0]!; const logs = () => (fx.db.prepare("SELECT COUNT(*) AS n FROM action_trace_log").get() as { n: number }).n;
    const m = attempt(() => rep([{ label: "a fine new one", state: "doing" }, { trace: id, state: "pursuit" }]))!;
    expect(m).toMatch(/cannot go from confusing to pursuit.*it can go to: clear, doing, done, discarded.*must be clear before you pursue it/); expect(logs()).toBe(1); expect(fx.db.prepare("SELECT COUNT(*) AS n FROM action_trace").get()).toEqual({ n: 1 });
    expect(attempt(() => rep([{ trace: 9999, state: "clear" }]))).toMatch(/not a trace of "n1"/);
    expect(attempt(() => rep([{ trace: id, state: "clear" }], "n2"))).toMatch(/not a trace of "n2"/);
  });
  it("clear then pursuit then done works; a discard needs a reason of 15 characters; done and discarded are final and are reopened by a NEW trace that points at them", () => {
    const id = rep([{ label: "which courier is nearest", state: "confusing" }]).created[0]!;
    rep([{ trace: id, state: "clear" }]); rep([{ trace: id, state: "pursuit" }]); expect(stateOf(id)).toBe("pursuit");
    expect(attempt(() => rep([{ trace: id, state: "discarded", reason: "too short" }]))).toMatch(/reason of at least 15 characters/); expect(stateOf(id)).toBe("pursuit");
    rep([{ trace: id, state: "discarded", reason: "the haversine rule already settled it" }]); expect(stateOf(id)).toBe("discarded");
    expect(attempt(() => rep([{ trace: id, state: "clear" }]))).toMatch(/is discarded, which is final: reopen it by reporting a NEW trace with reopens=/);
    const again = rep([{ label: "which courier is nearest, again", state: "confusing", reopens: id }]).created[0]!;
    expect(fx.db.prepare("SELECT reopens_id FROM action_trace WHERE id = ?").get(again)).toEqual({ reopens_id: id });
    expect(attempt(() => rep([{ label: "reopen a live one", state: "doing", reopens: again }]))).toMatch(/only a final trace is reopened/);
  });
});

describe("three confusing reports in a row: the Stuck store", () => {
  it("the third report with the trace still confusing writes one stuck row and a reminder; every later report repeats the reminder; it resolves when the trace leaves confusing", () => {
    const id = rep([{ label: "why is the webhook retried", state: "confusing" }]).created[0]!;
    expect(rep([{ trace: id, state: "confusing" }]).stuck).toEqual([]);                                 // second report: not yet
    const third = rep([{ trace: id, state: "confusing" }]); expect(STUCK_AFTER).toBe(3);
    expect(third.stuck).toEqual([{ trace: id, label: "why is the webhook retried" }]); expect(third.reminder).toMatch(/stayed confusing for 3 reports in a row.*switch to Research/s);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM stuck_trace").get()).toEqual({ n: 1 });
    expect(rep([{ trace: id, state: "confusing" }]).reminder).toBeTruthy(); expect(fx.db.prepare("SELECT COUNT(*) AS n FROM stuck_trace").get()).toEqual({ n: 1 });   // still one row
    expect(listTraces(fx.store, "n1").reminder).toBeTruthy();
    const fixed = rep([{ trace: id, state: "clear" }]); expect(fixed.stuck).toEqual([]); expect(fixed.reminder).toBeUndefined();
    expect((fx.db.prepare("SELECT resolved_at FROM stuck_trace").get() as { resolved_at: string }).resolved_at).toBeTruthy();
  });
  it("two reports confusing then one clear is not stuck; the count is per trace, not per report", () => {
    const a = rep([{ label: "first confusing thing", state: "confusing" }]).created[0]!; rep([{ trace: a, state: "confusing" }]);
    const r = rep([{ trace: a, state: "clear" }, { label: "a second confusing thing", state: "confusing" }]); expect(r.stuck).toEqual([]);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM stuck_trace").get()).toEqual({ n: 0 });
  });
});

describe("counting actions from the transcript", () => {
  const write = (session: string, lines: unknown[]) => { fs.mkdirSync(path.join(dir, "proj"), { recursive: true }); fs.writeFileSync(path.join(dir, "proj", `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n"); };
  const call = (name: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", name }] } });
  const text = { type: "assistant", message: { content: [{ type: "text", text: "thinking" }] } };
  it("counts the tool calls since the last report; text and tool results are not actions; a bad id finds nothing", () => {
    write(SESSION, [call("Bash"), call("Read"), call("mcp__x__report_action_trace"), call("Edit"), text, { type: "user", message: { content: [{ type: "tool_result" }] } }, call("Bash"), call("Read")]);
    expect(actionsSinceReport(findTranscript(SESSION)!)).toBe(3); expect(findTranscript("../etc/passwd")).toBeNull(); expect(findTranscript("session-none-0000")).toBeNull();
  });
  it("when the report is the very last call, the number is the actions of the interval it reports", () => {
    write(SESSION, [call("Bash"), call("Read"), call("Edit"), call("mcp__x__report_action_trace")]); expect(actionsSinceReport(findTranscript(SESSION)!)).toBe(3);
  });
});

describe("the six-action gate", () => {
  const write = (names: string[], session = SESSION) => { fs.mkdirSync(path.join(dir, "proj"), { recursive: true }); fs.writeFileSync(path.join(dir, "proj", `${session}.jsonl`), names.map((name) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name }] } })).join("\n") + "\n"); };
  const n = (k: number, name = "Bash") => Array.from({ length: k }, () => name);
  const gate = (tool = "add_comment") => attempt(() => gateTool(fx.store, tool, "agent", SESSION));
  it("exactly six completed actions pass the seventh call only if it is the report; any other call is refused with why and what to do; report_action_trace and reads of the traces always pass; the refusal is logged", () => {
    rep([{ label: "start of work", state: "doing" }]);
    write(n(5)); expect(gate()).toBeNull();                                                                       // 5 done: this call is the 6th action
    write(n(6)); expect(gate()).toMatch(/6 actions since your last action-trace report \(the limit is 6\).*What to do: call report_action_trace now/s);   // 6 done: the 7th must be the report
    write(n(7)); expect(gate()).toMatch(/7 actions since/);
    for (const t of ["report_action_trace", "get_action_traces", "get_mode"]) expect(attempt(() => gateTool(fx.store, t, "agent", SESSION)), t).toBeNull();
    expect(fx.db.prepare("SELECT subject FROM system_log WHERE kind = 'refusal' ORDER BY id").all()).toEqual([{ subject: "add_comment refused: 6 actions without an action-trace report" }, { subject: "add_comment refused: 7 actions without an action-trace report" }]);
  });
  it("LIVE-TEST FINDING 2026-11-17: the pending call may or may not be in the transcript. Both give the same answer; a report that is the last entry resets the count to 0 for the next call", () => {
    rep([{ label: "start of work", state: "doing" }]);
    write([...n(5), "mcp__x__add_comment"]); expect(gate(), "the pending call is the last entry: 5 completed").toBeNull();
    write([...n(6), "mcp__x__add_comment"]); expect(gate(), "6 completed plus the pending entry").toMatch(/6 actions/);
    write(n(8)); expect(gate()).toMatch(/8 actions/);
    write([...n(8), "mcp__manage_workflow_graph__report_action_trace"]); expect(gate("switch_mode"), "a report one second ago and the pending call not yet written: 0 actions, NOT the 8 before the report").toBeNull();
    write([...n(8), "mcp__x__report_action_trace", "mcp__x__switch_mode"]); expect(gate("switch_mode"), "report then the pending call itself").toBeNull();
    write([...n(8), "mcp__x__report_action_trace", ...n(5)]); expect(gate()).toBeNull(); write([...n(8), "mcp__x__report_action_trace", ...n(6)]); expect(gate()).toMatch(/6 actions/);
    expect(actionsBeforeCall(findTranscript(SESSION)!, "add_comment")).toBe(6); expect(actionsBeforeCall("/nonexistent/file.jsonl", "x")).toBeNull();
  });
  it("LIVE 2026-11-28: a report the server accepted counts at once, although the transcript does not show it yet; actions after it still count", () => {
    const stamped = (calls: { name: string; at: number }[]) => { fs.mkdirSync(path.join(dir, "proj"), { recursive: true }); fs.writeFileSync(path.join(dir, "proj", `${SESSION}.jsonl`), calls.map((c) => JSON.stringify({ type: "assistant", timestamp: new Date(c.at).toISOString(), message: { content: [{ type: "tool_use", name: c.name }] } })).join("\n") + "\n"); };
    const before = Date.now() - 60_000, old = [{ name: "mcp__x__report_action_trace", at: before }, ...n(8).map((name, i) => ({ name, at: before + 1000 + i }))];
    rep([{ label: "start of work", state: "doing" }]);   // accepted now; its transcript line is not on disk
    stamped(old); expect(gate(), "the 8 actions came before the accepted report").toBeNull();
    const later = (k: number) => n(k).map((name, i) => ({ name, at: Date.now() + 5000 + i }));
    stamped([...old, ...later(5)]); expect(gate()).toBeNull();
    stamped([...old, ...later(6)]); expect(gate()).toMatch(/6 actions since your last action-trace report/);
    stamped(old); expect(attempt(() => gateTool(fx.store, "add_comment", "agent", "session-bbbb-2222")), "another session's report is not this one's").toBeNull();
  });
  it("a session that never reported is not blocked, and another session's transcript does not count", () => {
    write(n(20)); expect(attempt(() => gateTool(fx.store, "add_comment", "agent", SESSION))).toBeNull();           // never reported: nothing to count from
    rep([{ label: "start of work", state: "doing" }], "n1", "session-bbbb-2222"); expect(attempt(() => gateTool(fx.store, "add_comment", "agent", "session-bbbb-2222"))).toBeNull();   // it reported, but has no transcript here
  });
});

describe("idle with a stuck trace (the Stop hook asks)", () => {
  it("the session that reported the stuck trace is reminded; another session, a short id and a resolved trace get nothing", () => {
    const id = rep([{ label: "why is the webhook retried", state: "confusing" }]).created[0]!;
    rep([{ trace: id, state: "confusing" }]); expect(stuckOnIdle(fx.store, SESSION.slice(0, 8)).stuck).toEqual([]);   // two reports: not stuck yet
    rep([{ trace: id, state: "confusing" }]);
    const r = stuckOnIdle(fx.store, SESSION.slice(0, 8));
    expect(r.stuck).toEqual([{ trace: id, node: "n1", label: "why is the webhook retried" }]); expect(r.reminder).toMatch(/stayed confusing/);
    expect(stuckOnIdle(fx.store, "othersess").stuck).toEqual([]); expect(stuckOnIdle(fx.store, "short").stuck).toEqual([]);
    expect((fx.db.prepare("SELECT COUNT(*) AS n FROM system_log WHERE subject LIKE 'idle with%'").get() as { n: number }).n).toBe(1);
    rep([{ trace: id, state: "clear" }]); expect(stuckOnIdle(fx.store, SESSION.slice(0, 8)).stuck).toEqual([]);
  });
});

// The project MODE, the tool gate, the halt and the system log.
//  * Modes: build_plan (Build-plan craft), research, execution. No row = execution, so a project that never chose a mode behaves as before.
//  * Only the human and the Creator switch it. The Creator may only go to research or execution; the human alone goes to build_plan, and that HALTS everything:
//    running test reports are PAUSED (not destroyed), the Creator is told to stop its monitors and idle, and every tool of this back-end that would start work is refused until the human switches out.
//  * Every tool belongs to one class; each mode allows some classes. A refusal says why it was refused and what to do instead.
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { actionsBeforeCall, findTranscript } from "./transcript.js";
import { leaseState } from "./lease.js";
import { recordStrike } from "./worker-strikes.js";
import { WORKER_TOOLS, firstWorkOrderAt, freezeWork, resumeWork } from "./execution.js";
import { workerHasPermission } from "./worker-permissions.js";

export type Mode = "build_plan" | "research" | "execution";
export const MODES: readonly Mode[] = ["build_plan", "research", "execution"];
export const MODE_LABEL: Record<Mode, string> = { build_plan: "Build-plan craft", research: "Research", execution: "Execution" };
export const DEFAULT_MODE: Mode = "execution";
/** A project made by create_project starts in Build-plan craft: the human crafts the plan, then leaves the mode, which pops up the budget form.
 *  Projects made before this have no row and keep DEFAULT_MODE, so no running project is halted by a deploy. Nothing is running yet in a new project, so there is nothing to pause or freeze. */
export const START_MODE: Mode = "build_plan";
export function setStartMode(s: Store): void {
  s.db.prepare("INSERT INTO project_mode (project_id, mode, changed_by) VALUES (?, ?, 'system') ON CONFLICT (project_id) DO NOTHING").run(s.projectId, START_MODE);
}

export type ToolClass = "read" | "note" | "plan" | "research" | "budget" | "execute" | "mode" | "peer";
/** What each mode allows. read, note (page upkeep), mode and peer (a peer's heartbeat and alerts) are allowed everywhere so no agent is ever left unable to report or to read why it was stopped. */
export const ALLOWED: Record<Mode, readonly ToolClass[]> = {
  build_plan: ["read", "note", "plan", "research", "mode", "peer"],
  research: ["read", "note", "research", "budget", "mode", "peer"],
  execution: ["read", "note", "plan", "research", "execute", "mode", "peer"],
};
/** "a" or "an" for the word that follows (live test: "is an budgeted-research tool"). */
export const aAn = (word: string): string => (/^[aeiou]/i.test(word) ? "an" : "a");
const CLASS_LABEL: Record<ToolClass, string> = { read: "read", note: "page-note", plan: "plan-structure", research: "research", budget: "budgeted-research", execute: "execution", mode: "mode", peer: "peer" };

const group = (cls: ToolClass, names: string): Record<string, ToolClass> => Object.fromEntries(names.split(/\s+/).filter(Boolean).map((n) => [n, cls]));
/** Every tool of the two MCP servers. A drift test (src/store/modes.test.ts) fails when a registered tool has no class. */
export const TOOL_CLASS: Record<string, ToolClass> = {
  ...group("read", `search_graph filter_nodes fetch_graph_details fetch_node_details search_decisions get_human_decisions get_agent_open_questions get_action_traces get_human_reference list_human_references
    next_work get_my_work get_peer_searches`),
  ...group("note", `add_comment log_attempt upsert_node upsert_checklist_item open_blocker close_blocker upsert_tag upsert_prompt record_decision link_decisions answer_agent_question set_optional
    report_action_trace allow_worker`),
  ...group("plan", `create_project delete_project upsert_graph add_edge add_target split_sheet_plan upsert_sheet remove set_loop_budget`),
  ...group("research", `add_system_of_refs remove_system_of_refs attach_web_img_reference`),
  ...group("execute", `delegate_work release_work reassign_work`),
  ...group("mode", "get_mode switch_mode"),
};

export function getMode(s: Store): { mode: Mode; changed_at: string | null; changed_by: string | null } {
  const r = s.db.prepare("SELECT mode, changed_at, changed_by FROM project_mode WHERE project_id = ?").get(s.projectId) as { mode: Mode; changed_at: string; changed_by: string } | undefined;
  return r ? { mode: r.mode, changed_at: r.changed_at, changed_by: r.changed_by } : { mode: DEFAULT_MODE, changed_at: null, changed_by: null };
}

export type LogKind = "mode_switch" | "halt" | "resume" | "refusal" | "hook" | "alert" | "note";
export function logSystem(s: Store, kind: LogKind, actor: string, subject: string, detail = ""): number {
  return Number(s.db.prepare("INSERT INTO system_log (project_id, kind, actor, subject, detail) VALUES (?, ?, ?, ?, ?)").run(s.projectId, kind, actor.slice(0, 120) || "unknown", subject.slice(0, 300), detail.slice(0, 4000)).lastInsertRowid);
}
export interface LogRow { id: number; at: string; kind: LogKind; actor: string; subject: string; detail: string }
export function listSystemLog(s: Store, opts: { kind?: string; limit?: number; before?: number } = {}): { rows: LogRow[]; total: number } {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const where = ["project_id = ?"], args: unknown[] = [s.projectId];
  if (opts.kind) { where.push("kind = ?"); args.push(opts.kind); }
  const total = (s.db.prepare(`SELECT COUNT(*) AS n FROM system_log WHERE ${where.join(" AND ")}`).get(...args) as { n: number }).n;
  if (opts.before) { where.push("id < ?"); args.push(opts.before); }
  return { rows: s.db.prepare(`SELECT id, at, kind, actor, subject, detail FROM system_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...args, limit) as LogRow[], total };
}

const WHY: Record<Mode, string> = {
  build_plan: "the human halted the project to craft the Build plan: nothing may start or run until the human switches the mode",
  research: "the project is in Research: only reading, research and page notes are allowed",
  execution: "",
};
const TODO: Record<Mode, string> = {
  build_plan: "Go idle: do not retry. You may still read, add page notes and answer questions. Stop your Monitors and wait for the human to switch the mode.",
  research: "If the research is done, the Creator switches with switch_mode(mode='execution', reason); anyone else asks the Creator or the human through an open question.",
  execution: "",
};
/** Throws a refusal that says why and what to do; writes the refusal to the system log. Unclassified tools are allowed and noted (the drift test keeps that list empty). */
/** After this many actions without an action-trace report, the next back-end tool call is refused. */
export const ACTION_LIMIT = 6;
const REPORT_TOOLS = new Set(["report_action_trace", "get_action_traces", "get_mode"]);
/** The tools that hand a task over, take it back or re-assign it: refused to every Worker session, granted or not. */
export const HANDOVER_TOOLS: ReadonlySet<string> = new Set(["delegate_work", "release_work", "reassign_work", "allow_worker"]);

export function gateTool(s: Store, tool: string, caller: string, session: string | null = null, role: "creator" | "worker" | "peer" = "creator"): void {
  const mark = session ? firstWorkOrderAt(s, session) : null;   // the count starts at the session's first Work order, so a session that never reports is limited too
  // The session's last ACCEPTED report is the server's own record. Live 2026-11-28: the transcript on disk was behind, so a report made a second earlier was not in it, and the calls before it (122, then 8) were counted again.
  const accepted = session ? (s.db.prepare("SELECT created_at FROM action_trace_log WHERE project_id = ? AND session_id = ? ORDER BY id DESC LIMIT 1").get(s.projectId, session) as { created_at: string } | undefined)?.created_at : undefined;
  if (session && !REPORT_TOOLS.has(tool) && (mark || accepted)) {
    const since = Math.max(mark ? Date.parse(mark) : 0, accepted ? Date.parse(accepted) : 0);   // nothing older than the work order or the accepted report counts, however far behind the file is
    const file = findTranscript(session), n = file ? actionsBeforeCall(file, tool, undefined, since) : null;       // a session that has reported before is counted from its own transcript: the actions COMPLETED since its last report
    if (n !== null && n >= ACTION_LIMIT) {   // the call being made is action n + 1: after ACTION_LIMIT actions the next call must be the report
      logSystem(s, "refusal", caller, `${tool} refused: ${n} actions without an action-trace report`, `limit ${ACTION_LIMIT}`);
      if (role === "worker") recordStrike(s, session, "no_report", `${n} actions without a report; called ${tool}`);
      throw new UserError(`Refused: you made ${n} actions since your last action-trace report (the limit is ${ACTION_LIMIT}). Why: the human follows your work through the traces of the Work item you are on, and they are out of date. What to do: call report_action_trace now (the Work item, what is clear, what you pursue, what confuses you), then retry ${tool}.`);
    }
  }
  // Worker-side lease check: a Worker session that holds an open Work order must hold a valid lease too (its lease-gate hook renews it). A Worker that bypassed or lost its hook has none, and its page tools are refused until it renews; reads are never blocked. Sessions with no open order are not asked (nothing to attribute).
  if (role === "worker" && session && !REPORT_TOOLS.has(tool) && TOOL_CLASS[tool] && !["read", "mode", "peer"].includes(TOOL_CLASS[tool]!) && s.db.prepare("SELECT 1 FROM work_delegation WHERE project_id = ? AND session_id = ? AND closed_at IS NULL").get(s.projectId, session) && leaseState(s, session) !== "valid") {
    logSystem(s, "refusal", caller, `${tool} refused: the Worker holds no valid lease`, `lease ${leaseState(s, session)}`);
    throw new UserError(`Refused: ${tool} needs a valid lease and your session has none (${leaseState(s, session)}). Why: a Worker with an open Work order must be confirmed by the back-end before it acts; the lease is renewed by the lease-gate hook on every tool call. What to do: make any tool call that goes through your hooks (they renew it), or ask the Creator to check that your hooks are installed and the Web UI is running, then retry.`);
  }
  // Self-delegation: a Worker waits for the Creator's delegation. The tools that hand a task over, take it back or re-assign it belong to the Creator alone, and no allow_worker grant gives them to a Worker.
  if (role === "worker" && HANDOVER_TOOLS.has(tool)) {
    logSystem(s, "refusal", caller, `${tool} refused: a Worker cannot hand over a task`, "self-delegation is the Creator's alone");
    if (session) recordStrike(s, session, "refused_call", `called ${tool}, which hands over a task`);
    throw new UserError(`Refused: ${tool} hands a task over, and you are a Worker session. Why: a Worker waits for the Creator's delegation and does not delegate, release or reassign work, even when allowed other page tools. What to do: finish your Work order, then report back to the Creator with send_message.`);
  }
  const cls = TOOL_CLASS[tool];
  // Other Worker sessions only code: the page's tools belong to the Creator and the peers. Since 2026-11-25 a Worker may use the tools of ONE class
  // once the human granted it that permission in the desktop app (the Creator asks with allow_worker; see worker-permissions.ts).
  if (role === "worker" && cls && !["read", "mode", "peer"].includes(cls) && !WORKER_TOOLS.has(tool) && !(session && workerHasPermission(s.uuid, session, cls))) {
    logSystem(s, "refusal", caller, `${tool} refused: a Worker session without the ${cls} permission`, "the Creator asks with allow_worker; the human grants it in the desktop app");
    if (session) recordStrike(s, session, "refused_call", `called ${tool}, a ${cls} tool of the page, without the ${cls} permission`);
    throw new UserError(`Refused: ${tool} is a ${CLASS_LABEL[cls]} tool of the page, and your Worker session has no ${cls} permission. Why: only the Creator and research peer peers use the page's tools; Workers only code, unless the human granted them the permission of the tool's class in the desktop app. What to do: report through report_action_trace, ask the Creator through an open question (record_decision with open=true), or ask the Creator to request the ${cls} permission for your session with allow_worker.`);
  }
  const { mode } = getMode(s);
  if (!cls) { logSystem(s, "note", caller, `tool ${tool} has no mode class`, "allowed; add it to TOOL_CLASS in src/store/modes.ts"); return; }
  if (ALLOWED[mode].includes(cls)) {
    return;
  }
  const allowed = ALLOWED[mode].filter((c) => !["mode", "peer"].includes(c)).map((c) => CLASS_LABEL[c]).join(", ");
  logSystem(s, "refusal", caller, `${tool} refused in ${MODE_LABEL[mode]} mode`, `class ${CLASS_LABEL[cls]}; allowed: ${allowed}`);
  throw new UserError(`Refused: ${tool} is ${aAn(CLASS_LABEL[cls])} ${CLASS_LABEL[cls]} tool and the project is in ${MODE_LABEL[mode]} mode, which allows ${allowed} tools. Why: ${WHY[mode]}. What to do: ${TODO[mode]}`);
}

export interface SwitchResult { mode: Mode; previous: Mode; halted_runs?: number; resumed_runs?: number; frozen_work?: number; resumed_work?: number; budget_request?: number }
/** Switch the mode. The Creator may only alternate research and execution (reason of at least 15 characters); the human may switch to any mode, and switching to build_plan halts everything. */
export function switchMode(s: Store, to: Mode, by: "creator" | "human", reason: string, opts: { silent?: boolean } = {}): SwitchResult {
  if (!MODES.includes(to)) throw new UserError(`unknown mode "${to}": use build_plan, research or execution`);
  const text = reason.trim();
  const { mode: previous } = getMode(s);
  if (by === "creator") {
    // Agents only ALTERNATE between Research and Execution: they neither enter nor leave Build-plan craft.
    if (to === "build_plan") throw new UserError("Only the human switches to Build-plan craft: it halts everything. Ask through an open question if you think the Build plan needs crafting.");
    if (previous === "build_plan") throw new UserError("Only the human leaves Build-plan craft: the project is halted. Wait for the human to switch the mode; read, add page notes and answer questions meanwhile.");
    if (text.length < 15) throw new UserError("say why you switch (at least 15 characters): what the current mode finished and what the next one starts");
  }
  if (previous === to) throw new UserError(`the project is already in ${MODE_LABEL[to]} mode`);
  const tx = s.db.transaction((): SwitchResult => {
    s.db.prepare("INSERT INTO project_mode (project_id, mode, changed_by) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET mode = excluded.mode, changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), changed_by = excluded.changed_by").run(s.projectId, to, by);
    const logId = logSystem(s, to === "build_plan" ? "halt" : "mode_switch", by, `${MODE_LABEL[previous]} to ${MODE_LABEL[to]}`, text);
    const out: SwitchResult = { mode: to, previous };
    if (to === "build_plan") { out.frozen_work = freezeWork(s); }
    if (previous === "build_plan") { out.resumed_work = resumeWork(s); }
    return out;
  });
  const out = tx();
  if (by === "human" && !opts.silent) s.alertCreator("mode_switched", `mode:${to}`, to === "build_plan"
    ? `Web UI, project ${s.alias()}: the human switched the project to Build-plan craft. EVERYTHING IS HALTED: go idle now, stop all your Monitors, start no report and delegate nothing. ${out.halted_runs ?? 0} running test report(s) were paused, not destroyed; they resume when the human switches out.${text ? `\nReason: ${text}` : ""}`
    : `Web UI, project ${s.alias()}: the human switched the project to ${MODE_LABEL[to]} mode (it was ${MODE_LABEL[previous]}).${out.resumed_runs ? ` ${out.resumed_runs} paused report(s) resumed.` : ""}${to === "execution" ? " The research peer budget form popped up for the human: execution tools are refused until it is filled in (you are told when it is)." : ""}${text ? `\nReason: ${text}` : ""}`);
  return out;
}

function signal(pid: number | null, sig: "SIGSTOP" | "SIGCONT"): void {
  if (!pid) return;
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* the process is already gone */ } }
}

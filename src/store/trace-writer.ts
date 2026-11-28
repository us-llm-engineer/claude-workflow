// The WRITER of action traces: a session reports what it is doing on a Work item; each report is a log with the state of every live trace. The rules live in the schema
// (migration 088); this module gives the readable refusals, writes the logs, finds traces that stay confusing and returns the reminder.
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { logSystem } from "./modes.js";
import { TRACE_STATES, type TraceState } from "./traces.js";

export const START_STATES: readonly TraceState[] = ["confusing", "clear", "doing"];
export const STUCK_AFTER = 3;
export const MAX_ITEMS = 20;
export interface TraceItem { trace?: number; label?: string; state: string; reason?: string; reopens?: number }
export interface TraceView { id: number; label: string; state: TraceState; allowed_next: TraceState[]; stuck: boolean; reopens: number | null }
export interface ReportResult { log: number; node: string; traces: TraceView[]; created: number[]; actions_counted: number | null; stuck: { trace: number; label: string }[]; reminder?: string }

export const allowedNext = (s: Store, state: string): TraceState[] => (s.db.prepare("SELECT to_state FROM action_trace_transition WHERE from_state = ? ORDER BY rowid").all(state) as { to_state: TraceState }[]).map((r) => r.to_state);
const isFinal = (st: string): boolean => st === "done" || st === "discarded";

function view(s: Store, nodeId: number): TraceView[] {
  const stuck = new Set((s.db.prepare("SELECT trace_id FROM stuck_trace WHERE node_id = ? AND resolved_at IS NULL").all(nodeId) as { trace_id: number }[]).map((r) => r.trace_id));
  return (s.db.prepare("SELECT id, label, state, reopens_id FROM action_trace WHERE project_id = ? AND node_id = ? ORDER BY id").all(s.projectId, nodeId) as { id: number; label: string; state: TraceState; reopens_id: number | null }[])
    .map((t) => ({ id: t.id, label: t.label, state: t.state, allowed_next: isFinal(t.state) ? [] : allowedNext(s, t.state), stuck: stuck.has(t.id), reopens: t.reopens_id }));
}
const reminderOf = (list: { trace: number; label: string }[]): string | undefined => list.length
  ? `${list.length} trace${list.length === 1 ? " has" : "s have"} stayed confusing for ${STUCK_AFTER} reports in a row (${list.map((t) => `#${t.trace} "${t.label}"`).join("; ")}). Resolve ${list.length === 1 ? "it" : "them"} (move to clear or doing, or discard with a reason) or switch to Research: the Creator calls switch_mode(mode='research'), anyone else asks the Creator.`
  : undefined;

export function listTraces(s: Store, nodeKey: string): { node: string; traces: TraceView[]; stuck: { trace: number; label: string }[]; reminder?: string } {
  const node = s.db.prepare("SELECT id FROM work_node WHERE project_id = ? AND key = ?").get(s.projectId, nodeKey) as { id: number } | undefined;
  if (!node) throw new UserError(`work node "${nodeKey}" not found`);
  const traces = view(s, node.id), stuck = traces.filter((t) => t.stuck).map((t) => ({ trace: t.id, label: t.label }));
  return { node: nodeKey, traces, stuck, reminder: reminderOf(stuck) };
}

/** One report: apply every item, write the log, then look for traces that stayed confusing. All or nothing. */
export function reportTraces(s: Store, nodeKey: string, session: string | null, summary: string, items: TraceItem[], actionsCounted: number | null): ReportResult {
  if (!session || session.length < 8) throw new UserError("the calling session is unknown, so the report cannot be attributed: run this from a Claude Code session");
  const node = s.db.prepare("SELECT id FROM work_node WHERE project_id = ? AND key = ?").get(s.projectId, nodeKey) as { id: number } | undefined;
  if (!node) throw new UserError(`work node "${nodeKey}" not found`);
  if (items.length < 1 || items.length > MAX_ITEMS) throw new UserError(`report 1 to ${MAX_ITEMS} traces`);
  const now = new Date().toISOString(), created: number[] = [], touched = new Set<number>();
  const out = s.db.transaction((): ReportResult => {
    for (const it of items) {
      if (!(TRACE_STATES as readonly string[]).includes(it.state)) throw new UserError(`unknown state "${it.state}": use ${TRACE_STATES.join(", ")}`);
      if (it.trace !== undefined) {
        const t = s.db.prepare("SELECT id, state, label FROM action_trace WHERE id = ? AND node_id = ?").get(it.trace, node.id) as { id: number; state: string; label: string } | undefined;
        if (!t) throw new UserError(`trace ${it.trace} is not a trace of "${nodeKey}"`);
        if (isFinal(t.state)) throw new UserError(`trace ${t.id} ("${t.label}") is ${t.state}, which is final: reopen it by reporting a NEW trace with reopens=${t.id}`);
        if (t.state !== it.state) {
          const ok = allowedNext(s, t.state);
          if (!ok.includes(it.state as TraceState)) throw new UserError(`trace ${t.id} ("${t.label}") cannot go from ${t.state} to ${it.state}. From ${t.state} it can go to: ${ok.join(", ")}.${it.state === "pursuit" ? " It must be clear before you pursue it." : ""}`);
          if (it.state === "discarded" && (it.reason ?? "").trim().length < 15) throw new UserError(`discarding trace ${t.id} needs a reason of at least 15 characters`);
          s.db.prepare("UPDATE action_trace SET state = ?, reason = ?, updated_at = ? WHERE id = ?").run(it.state, it.reason?.trim() || null, now, t.id);
        }
        touched.add(t.id);
      } else {
        if (!it.label || it.label.trim().length < 3 || it.label.length > 500) throw new UserError("a new trace needs a label of 3 to 500 characters");
        if (!START_STATES.includes(it.state as TraceState)) throw new UserError(`a new trace starts as ${START_STATES.join(", ")}, not ${it.state}`);
        if (it.reopens !== undefined) {
          const o = s.db.prepare("SELECT state FROM action_trace WHERE id = ? AND node_id = ?").get(it.reopens, node.id) as { state: string } | undefined;
          if (!o || !isFinal(o.state)) throw new UserError(`trace ${it.reopens} is not a done or discarded trace of "${nodeKey}": only a final trace is reopened`);
        }
        const id = Number(s.db.prepare("INSERT INTO action_trace (project_id, node_id, label, state, reopens_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(s.projectId, node.id, it.label.trim(), it.state, it.reopens ?? null, now, now).lastInsertRowid);
        created.push(id); touched.add(id);
      }
    }
    const seq = ((s.db.prepare("SELECT MAX(seq) AS m FROM action_trace_log WHERE node_id = ?").get(node.id) as { m: number | null }).m ?? 0) + 1;
    const logId = Number(s.db.prepare("INSERT INTO action_trace_log (project_id, node_id, seq, summary, created_at, session_id, actions_counted) VALUES (?, ?, ?, ?, ?, ?, ?)").run(s.projectId, node.id, seq, summary.trim().slice(0, 500), now, session, actionsCounted).lastInsertRowid);
    const live = s.db.prepare("SELECT id, state FROM action_trace WHERE node_id = ? AND (state NOT IN ('done', 'discarded') OR id IN (" + [...touched].map(() => "?").join(",") + "))").all(node.id, ...touched) as { id: number; state: string }[];
    for (const t of live) s.db.prepare("INSERT INTO action_trace_log_entry (log_id, trace_id, state) VALUES (?, ?, ?)").run(logId, t.id, t.state);
    // A trace that left confusing is no longer stuck; one still confusing for three logs in a row goes to the stuck store (once per trace).
    s.db.prepare("UPDATE stuck_trace SET resolved_at = ? WHERE node_id = ? AND resolved_at IS NULL AND trace_id IN (SELECT id FROM action_trace WHERE node_id = ? AND state <> 'confusing')").run(now, node.id, node.id);
    const recent = s.db.prepare("SELECT id FROM action_trace_log WHERE node_id = ? ORDER BY seq DESC LIMIT ?").all(node.id, STUCK_AFTER) as { id: number }[];
    if (recent.length === STUCK_AFTER) {
      for (const t of s.db.prepare("SELECT id, label FROM action_trace WHERE node_id = ? AND state = 'confusing'").all(node.id) as { id: number; label: string }[]) {
        const n = (s.db.prepare(`SELECT COUNT(*) AS n FROM action_trace_log_entry WHERE trace_id = ? AND state = 'confusing' AND log_id IN (${recent.map(() => "?").join(",")})`).get(t.id, ...recent.map((r) => r.id)) as { n: number }).n;
        if (n === STUCK_AFTER && !s.db.prepare("SELECT 1 FROM stuck_trace WHERE trace_id = ?").get(t.id)) {
          s.db.prepare("INSERT INTO stuck_trace (project_id, node_id, trace_id, log_ids, created_at) VALUES (?, ?, ?, ?, ?)").run(s.projectId, node.id, t.id, JSON.stringify(recent.map((r) => r.id).reverse()), now);
          logSystem(s, "alert", session.slice(0, 8), `stuck trace on ${nodeKey}`, `trace ${t.id} "${t.label}" was confusing in ${STUCK_AFTER} reports in a row`);
        }
      }
    }
    const traces = view(s, node.id), stuck = traces.filter((t) => t.stuck).map((t) => ({ trace: t.id, label: t.label }));
    return { log: seq, node: nodeKey, traces, created, actions_counted: actionsCounted, stuck, reminder: reminderOf(stuck) };
  });
  return out();
}

/** The session's turn is ending (a Stop hook): the stuck traces it still holds, with the reminder. The prefix is what a hook can send (the first 8 characters of the session id). */
export function stuckOnIdle(s: Store, sessionPrefix: string): { stuck: { trace: number; node: string; label: string }[]; reminder?: string } {
  if (sessionPrefix.length < 8) return { stuck: [] };
  const rows = s.db.prepare(
    `SELECT st.trace_id AS trace, n.key AS node, t.label AS label FROM stuck_trace st JOIN action_trace t ON t.id = st.trace_id JOIN work_node n ON n.id = st.node_id
     WHERE st.project_id = ? AND st.resolved_at IS NULL AND EXISTS (SELECT 1 FROM action_trace_log l WHERE l.node_id = st.node_id AND l.session_id LIKE ? || '%') ORDER BY st.id`).all(s.projectId, sessionPrefix) as { trace: number; node: string; label: string }[];
  if (rows.length) logSystem(s, "alert", sessionPrefix, `idle with ${rows.length} stuck trace(s)`, rows.map((r) => `#${r.trace} ${r.node}`).join("; "));
  return { stuck: rows, reminder: reminderOf(rows) };
}

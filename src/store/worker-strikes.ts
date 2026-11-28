// The automatic stop-assigning rule (migration 096). A Worker session that keeps ignoring what the back-end tells it is stopped: nothing new is assigned to it and its open orders go back to the queue. Only the human lifts it.
import type { Store } from "./store.js";
import { logSystem } from "./modes.js";
import { UserError } from "../util/errors.js";

export type StrikeKind = "refused_call" | "no_report" | "idle_ignored";
/** Strikes of one kind, since the session's last lift, that stop it. */
export const STRIKE_LIMIT: Record<StrikeKind, number> = { refused_call: 3, no_report: 2, idle_ignored: 2 };
const KINDS = Object.keys(STRIKE_LIMIT) as StrikeKind[];

/** The session's open stop, if any. */
export function openStop(s: Store, session: string): { id: number; kind: StrikeKind; strikes: number; stopped_at: string } | undefined {
  return s.db.prepare("SELECT id, kind, strikes, stopped_at FROM worker_stop WHERE project_id = ? AND session_id = ? AND lifted_at IS NULL").get(s.projectId, session) as never;
}
export const isStopped = (s: Store, session: string): boolean => !!openStop(s, session);
/** Refuses to give Work to a stopped session, with what to do. */
export function refuseIfStopped(s: Store, session: string): void {
  const st = openStop(s, session);
  if (st) throw new UserError(`session ${session.slice(0, 8)} is stopped: it reached ${st.strikes} ${st.kind.replace("_", " ")} strike(s) (limit ${STRIKE_LIMIT[st.kind]}). Only the human lifts a stop, in the Web UI. What to do: give the Work to another session.`);
}

/** Records one strike for a Worker session. At the limit it stops the session once: its open delegations are released (their nodes go back to pending) and the Creator is alerted. Returns whether this strike stopped it. */
export function recordStrike(s: Store, session: string, kind: StrikeKind, detail: string): { strikes: number; stopped: boolean } {
  if (!KINDS.includes(kind)) throw new UserError(`unknown strike kind "${kind}"`);
  if (session.length < 8) return { strikes: 0, stopped: false };
  return s.db.transaction(() => {
    s.db.prepare("INSERT INTO worker_strike (project_id, session_id, kind, detail) VALUES (?, ?, ?, ?)").run(s.projectId, session, kind, detail.slice(0, 500) || kind);
    const since = (s.db.prepare("SELECT COALESCE(MAX(lifted_at), '') AS t FROM worker_stop WHERE project_id = ? AND session_id = ?").get(s.projectId, session) as { t: string }).t;
    const strikes = (s.db.prepare("SELECT COUNT(*) AS n FROM worker_strike WHERE project_id = ? AND session_id = ? AND kind = ? AND created_at > ?").get(s.projectId, session, kind, since) as { n: number }).n;
    if (strikes < STRIKE_LIMIT[kind] || openStop(s, session)) return { strikes, stopped: false };
    s.db.prepare("INSERT INTO worker_stop (project_id, session_id, kind, strikes) VALUES (?, ?, ?, ?)").run(s.projectId, session, kind, strikes);
    const open = s.db.prepare("SELECT d.id, d.node_id AS node, n.state FROM work_delegation d JOIN work_node n ON n.id = d.node_id WHERE d.project_id = ? AND d.session_id = ? AND d.closed_at IS NULL").all(s.projectId, session) as { id: number; node: number; state: string }[];
    for (const d of open) {
      s.db.prepare("UPDATE work_delegation SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'released' WHERE id = ?").run(d.id);
      if (d.state === "active" || d.state === "paused") s.db.prepare("UPDATE work_node SET state = 'pending' WHERE id = ?").run(d.node);
    }
    logSystem(s, "alert", "orchestrator", `Worker session ${session.slice(0, 8)} stopped: ${strikes} ${kind.replace("_", " ")} strike(s)`, `${open.length} open order(s) released; only the human lifts the stop`);
    s.alertCreator("worker_stopped", `worker_stop:${session}`, `Web UI, project ${s.alias()}: Worker session ${session.slice(0, 8)} is STOPPED after ${strikes} ${kind.replace("_", " ")} strike(s) (limit ${STRIKE_LIMIT[kind]}); its ${open.length} open Work order(s) went back to the queue. Give that Work to another session (next_work, delegate_work). Only the human can lift the stop, in the Web UI.`);
    return { strikes, stopped: true };
  }).immediate();
}

/** Only the human (route): lifts the open stop of a session. Its strikes count afresh from now. */
export function liftStop(s: Store, session: string): void {
  const st = openStop(s, session);
  if (!st) throw new UserError(`session ${session.slice(0, 8)} is not stopped`);
  s.db.prepare("UPDATE worker_stop SET lifted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), lifted_by = 'human' WHERE id = ?").run(st.id);
  logSystem(s, "note", "human", `Worker session ${session.slice(0, 8)} stop lifted`, "its strikes count afresh");
}
/** For the Web UI and read tools: every stop, newest first, with its strikes. */
export function listStops(s: Store): { id: number; session: string; kind: StrikeKind; strikes: number; stopped_at: string; lifted: boolean }[] {
  return (s.db.prepare("SELECT id, session_id AS session, kind, strikes, stopped_at, lifted_at FROM worker_stop WHERE project_id = ? ORDER BY id DESC").all(s.projectId) as { id: number; session: string; kind: StrikeKind; strikes: number; stopped_at: string; lifted_at: string | null }[]).map(({ lifted_at, ...r }) => ({ ...r, lifted: lifted_at !== null }));
}

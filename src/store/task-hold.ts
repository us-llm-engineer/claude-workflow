// Atomic tasks handed to coders through send_message. See migration 100. One open hold per task; the Receiver's closing reply releases the coder's holds and the tasks float again.
import type { Store } from "./store.js";

export const FLOAT_GRACE_MS = 120_000;   // a task that floats this long on a Work item that is not done is the Creator's to place again (interview: ~2 minutes)

interface TaskRow { id: number; uuid: string; title: string; node: string; node_state: string; done: number }
const taskRows = (s: Store, uuids: string[]): TaskRow[] => uuids.length === 0 ? [] : s.db.prepare(
  `SELECT c.id, c.uuid, c.title, n.key AS node, n.state AS node_state, COALESCE((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id), 0) AS done FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE c.project_id = ? AND c.uuid IN (${uuids.map(() => "?").join(",")})`,
).all(s.projectId, ...uuids) as TaskRow[];

/** What refuses these tasks (empty list: they can be handed over). Checked BEFORE the message is delivered, so a refused hand-over is never half sent. */
export function holdProblems(s: Store, uuids: string[]): string[] {
  const out: string[] = [];
  if (new Set(uuids).size !== uuids.length) out.push("the same task is named twice");
  const rows = taskRows(s, uuids), byUuid = new Map(rows.map((r) => [r.uuid, r]));
  for (const u of uuids) {
    const r = byUuid.get(u);
    if (!r) { out.push(`task ${u} does not exist in this project`); continue; }
    if (r.done === 1) out.push(`task "${r.title}" of node "${r.node}" is already done`);
    else if (r.node_state === "done") out.push(`node "${r.node}" is done`);
    const h = s.db.prepare("SELECT coder FROM task_hold WHERE checklist_item_id = ? AND released_at IS NULL").get(r.id) as { coder: string } | undefined;
    if (h) out.push(`task "${r.title}" of node "${r.node}" is already held by ${h.coder}; it can be handed over again after the Receiver closes with closed=true`);
  }
  if (rows.length > 1 && new Set(rows.map((r) => r.node)).size > 1) out.push("the tasks belong to more than one Work item: hand over the tasks of one Work item per message");
  return out;
}

export function holdTasks(s: Store, coder: string, delegator: string, uuids: string[], at = new Date().toISOString()): number {
  const bad = holdProblems(s, uuids);
  if (bad.length) throw new Error(bad.join("; "));
  const ins = s.db.prepare("INSERT INTO task_hold (project_id, checklist_item_id, coder, delegator, held_at) VALUES (?, ?, ?, ?, ?)");
  s.db.transaction(() => { for (const r of taskRows(s, uuids)) ins.run(s.projectId, r.id, coder, delegator, at); }).immediate();
  return uuids.length;
}

/** The Receiver closed (closed=true): every open hold of the coder is released; the tasks float again unless they are done. */
export function releaseHolds(s: Store, coder: string, reason: "closed" | "stopped", at = new Date().toISOString()): number {
  return releaseHoldsDb(s.db, s.projectId, coder, reason, at);
}
/** The same release from a place that holds only the database (the alert system force-closes a delegation: its tasks must float, not stay held by a closed delegation). */
export function releaseHoldsDb(db: Store["db"], projectId: number, coder: string, reason: "closed" | "stopped", at = new Date().toISOString()): number {
  return db.prepare("UPDATE task_hold SET released_at = ?, release_reason = ? WHERE project_id = ? AND coder = ? AND released_at IS NULL").run(at, reason, projectId, coder).changes;
}

export interface Floating { node: string; graph: string; title: string; task: string; since: string }
/** Unticked tasks with no open hold, on Work items that are not done and that the Creator has already handed tasks of (a hold exists or existed). `since` = when the last hold ended. */
export function floatingTasks(s: Store): Floating[] {
  return s.db.prepare(
    `SELECT n.key AS node, g.key AS graph, c.title AS task, n.title AS title,
            COALESCE((SELECT MAX(h.released_at) FROM task_hold h WHERE h.checklist_item_id = c.id), (SELECT MAX(h2.held_at) FROM task_hold h2 JOIN checklist_item c2 ON c2.id = h2.checklist_item_id WHERE c2.node_id = n.id)) AS since
       FROM checklist_item c JOIN work_node n ON n.id = c.node_id JOIN work_graph g ON g.id = n.graph_id
      WHERE c.project_id = ? AND n.state <> 'done' AND n.recovery = 0
        AND COALESCE((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id), 0) = 0
        AND NOT EXISTS (SELECT 1 FROM task_hold h WHERE h.checklist_item_id = c.id AND h.released_at IS NULL)
        AND EXISTS (SELECT 1 FROM task_hold h3 JOIN checklist_item c3 ON c3.id = h3.checklist_item_id WHERE c3.node_id = n.id)
        AND NOT EXISTS (SELECT 1 FROM work_delegation d WHERE d.node_id = n.id AND d.closed_at IS NULL)
      ORDER BY since, n.id, c.id`,
  ).all(s.projectId) as Floating[];
}

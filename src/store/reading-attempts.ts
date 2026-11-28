// Read attempts of Reading references. A reading counts as read for a task only when the task's CURRENT holder has a
// 'read' attempt on it. The holder of a node's tasks is its open Worker (work_delegation), else the Creator (agent_session), else nobody.
// lab_reading.read_at is recomputed from that, so the tick gate and the page's "Unread" state follow the attempts without other changes.
//  * A read event adds (or refreshes) the reader's attempt on every reference with that address.
//  * A compaction of a session marks its attempts 'obsolete': it must read again to be 'read'.
//  * A swap, release or takeover changes the holder, so the references are recomputed: a new holder with no attempt sees them Unread.
import type { Store } from "./store.js";

type Db = Store["db"];

/** The session that holds a node's readings now: its open Worker, else the project's Creator (bound session), else null. */
export function holderOf(db: Db, projectId: number, nodeId: number): string | null {
  const w = db.prepare("SELECT session_id FROM work_delegation WHERE node_id = ? AND closed_at IS NULL").get(nodeId) as { session_id: string } | undefined;
  if (w) return w.session_id;
  const c = db.prepare("SELECT session_id FROM agent_session WHERE project_id = ?").get(projectId) as { session_id: string } | undefined;
  return c?.session_id ?? null;
}

/** Recomputes read_at / read_by of the given references from their holder's attempt. */
export function recomputeReadings(db: Db, projectId: number, readingIds: number[]): void {
  for (const id of readingIds) {
    const r = db.prepare("SELECT node_id FROM lab_reading WHERE id = ? AND project_id = ?").get(id, projectId) as { node_id: number } | undefined;
    if (!r) continue;
    const holder = holderOf(db, projectId, r.node_id);
    const read = holder !== null && !!db.prepare("SELECT 1 FROM reading_attempt WHERE reading_id = ? AND reader = ? AND state = 'read'").get(id, holder);
    db.prepare(
      `UPDATE lab_reading SET read_at = CASE WHEN ? THEN COALESCE(read_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ELSE NULL END,
                              read_by = CASE WHEN ? THEN ? ELSE NULL END
       WHERE id = ?`,
    ).run(read ? 1 : 0, read ? 1 : 0, holder, id);
  }
}

/** Recomputes every reference of a node (after its holder changed). */
export function recomputeNode(db: Db, projectId: number, nodeId: number): void {
  const ids = (db.prepare("SELECT id FROM lab_reading WHERE node_id = ? AND project_id = ?").all(nodeId, projectId) as { id: number }[]).map((x) => x.id);
  recomputeReadings(db, projectId, ids);
}

/** A reader read the reference at this address: records its attempt on every reference with that address, then recomputes. Returns how many references it touched. */
export function recordAttempt(db: Db, projectId: number, address: string, reader: string, only?: number[]): number {   // only: the references this read may count for (a strict project's token rule, node-reads.ts)
  const refs = (db.prepare("SELECT id FROM lab_reading WHERE project_id = ? AND address = ?").all(projectId, address) as { id: number }[]).filter((r) => !only || only.includes(r.id));
  const at = new Date().toISOString();
  const up = db.prepare(
    `INSERT INTO reading_attempt (project_id, reading_id, reader, state, at) VALUES (?, ?, ?, 'read', ?)
     ON CONFLICT (reading_id, reader) DO UPDATE SET state = 'read', at = excluded.at`,
  );
  for (const r of refs) up.run(projectId, r.id, reader, at);
  recomputeReadings(db, projectId, refs.map((r) => r.id));
  return refs.length;
}

/** A session's context was compacted: its attempts become obsolete, and every reference it had read is recomputed. Returns how many attempts it marked. */
export function markObsolete(db: Db, projectId: number, reader: string): number {
  const ids = (db.prepare("SELECT reading_id FROM reading_attempt WHERE project_id = ? AND reader = ? AND state = 'read'").all(projectId, reader) as { reading_id: number }[]).map((x) => x.reading_id);
  db.prepare("UPDATE reading_attempt SET state = 'obsolete' WHERE project_id = ? AND reader = ? AND state = 'read'").run(projectId, reader);
  recomputeReadings(db, projectId, ids);
  return ids.length;
}

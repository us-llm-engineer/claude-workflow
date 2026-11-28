// How a Reading reference is read in a strict project; strict projects only, ). A project that is not strict
// (demo-platform) never reaches this file's rules: every function returns at once.
//  * Token-gated reads ("fetch_node_details should provide a one-time use token which let somebody read Reference and count it for them";
//    2026-11-23: "Without that, the reads must be rejected"; "It can only touch Reading references on what's completable"; "expire after all read").
//    A qr read counts for a reference only when the reader holds a live token of that reference's node and the reference's task is completable.
//  * The re-read timer (2026-11-22: 5 minutes once the reader is N actions past its last read; the timer only starts after the N actions; 2026-11-23:
//    "the Read state is reset back to Unread. That's it. Nothing refused", "raise the threshold to 55 Actions"). It is one re-read PURPOSE among others
//    ("I possibly integrate more re-read purpose in the future. Be sure that your code extensible"): registerRereadPurpose adds one.
//  * One reference, one task (2026-11-23: "Reference 1 can only be attached to either one of them: Not both").
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { findTranscript, toolCallTimes } from "./transcript.js";
import { recomputeReadings } from "./reading-attempts.js";

export const REREAD_ACTIONS = 55, REREAD_AFTER_MS = 5 * 60_000;
/** How long a fetch_node_details token lives. Here, not in node-details.ts, because that file imports this one. */
export const TOKEN_TTL_S = 150;

/** The tool-call times of a session after a moment (ms); null when they cannot be known (a cloud session, no transcript). Injected in tests. */
export type ActionClock = (session: string, sinceMs: number) => number[] | null;
export const transcriptClock: ActionClock = (session, since) => { const f = findTranscript(session); return f ? toolCallTimes(f, since) : null; };

export interface RereadContext { s: Store; reader: string; attempt: { id: number; reading_id: number; at: string }; now: number; clock: ActionClock }
/** A re-read purpose: says why a read must be done again (a short detail), or null while the read still holds. */
export interface RereadPurpose { name: string; due(ctx: RereadContext): string | null }
const purposes: RereadPurpose[] = [];
export function registerRereadPurpose(p: RereadPurpose): void { if (purposes.some((x) => x.name === p.name)) throw new Error(`re-read purpose ${p.name} is registered twice`); purposes.push(p); }
export const rereadPurposes = (): readonly RereadPurpose[] => purposes;

registerRereadPurpose({
  name: "reread-timer",
  due: ({ reader, attempt, now, clock }) => {
    const times = clock(reader, Date.parse(attempt.at));
    if (!times || times.length < REREAD_ACTIONS) return null;          // idle time never counts: the clock starts at the 55th action
    const started = times[REREAD_ACTIONS - 1]!;
    return now - started >= REREAD_AFTER_MS ? `${times.length} actions since the read; 5 minutes passed after the ${REREAD_ACTIONS}th` : null;
  },
});

/** Every read of `reader` whose re-read is due goes back to Unread (the attempt becomes obsolete, the reason is kept). Nothing is refused. Returns how many. */
export function expireReads(s: Store, reader: string, now = Date.now(), clock: ActionClock = transcriptClock): number {
  if (!s.strictEdges()) return 0;
  const attempts = s.db.prepare("SELECT id, reading_id, at FROM reading_attempt WHERE project_id = ? AND reader = ? AND state = 'read'").all(s.projectId, reader) as { id: number; reading_id: number; at: string }[];
  const expired: number[] = [];
  for (const a of attempts) {
    for (const p of purposes) {
      const why = p.due({ s, reader, attempt: a, now, clock });
      if (!why) continue;
      s.db.prepare("UPDATE reading_attempt SET state = 'obsolete' WHERE id = ?").run(a.id);
      s.db.prepare("INSERT INTO reading_expiry (project_id, attempt_id, reason, detail, at) VALUES (?, ?, ?, ?, ?)").run(s.projectId, a.id, p.name, why.slice(0, 300), new Date(now).toISOString());
      expired.push(a.reading_id);
      break;
    }
  }
  if (expired.length) recomputeReadings(s.db, s.projectId, expired);
  return expired.length;
}

/** The task keys of a node that are completable now: no incoming edge whose source is not done has a gate routed to them. */
export function completableKeys(s: Store, nodeId: number): Set<string> {
  const blocked = new Set((s.db.prepare(
    `SELECT DISTINCT c.key FROM edge_gate g JOIN edge_gate_item gi ON gi.gate_id = g.id JOIN checklist_item c ON c.id = gi.checklist_item_id
     JOIN work_node f ON f.id = g.from_node_id WHERE g.to_node_id = ? AND f.state <> 'done'`).all(nodeId) as { key: string }[]).map((r) => r.key));
  return new Set((s.db.prepare("SELECT key FROM checklist_item WHERE node_id = ?").all(nodeId) as { key: string }[]).map((r) => r.key).filter((k) => !blocked.has(k)));
}

const liveToken = (s: Store, nodeId: number, reader: string, iso: string) =>
  s.db.prepare("SELECT id FROM node_details_token WHERE node_id = ? AND session_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1").get(nodeId, reader, iso) as { id: number } | undefined;

/** The references with this address that a read by `reader` may count for: null = no filter (not a strict project); otherwise only those on a node
 *  where the reader holds a live token and whose task is completable. */
export function readableByToken(s: Store, address: string, reader: string, now = new Date()): number[] | null {
  if (!s.strictEdges()) return null;
  const iso = now.toISOString();
  const refs = s.db.prepare("SELECT r.id, r.node_id, c.key FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id WHERE r.project_id = ? AND r.address = ?").all(s.projectId, address) as { id: number; node_id: number; key: string }[];
  return refs.filter((r) => liveToken(s, r.node_id, reader, iso) && completableKeys(s, r.node_id).has(r.key)).map((r) => r.id);
}

export interface ReadVerdict { id: number; node: string; task: string; counts: boolean; why: string | null }
/** What a read of `address` by `reader` does to each Reading reference with that address, and why not when it does not.
 *  The same tests as readableByToken, asked again without recording anything. `address` may be cut short (a UUID of 8 or more characters). Empty when no Reading reference has this address. */
export function readVerdicts(s: Store, address: string, reader: string, now = new Date()): ReadVerdict[] {
  const refs = s.db.prepare("SELECT r.id, r.node_id, n.key AS node, c.key AS task FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id JOIN work_node n ON n.id = r.node_id WHERE r.project_id = ? AND substr(r.address, 1, length(?)) = ? ORDER BY r.id").all(s.projectId, address, address) as { id: number; node_id: number; node: string; task: string }[];
  const strict = s.strictEdges(), iso = now.toISOString();
  return refs.map((r) => {
    if (strict && !liveToken(s, r.node_id, reader, iso)) return { id: r.id, node: r.node, task: r.task, counts: false, why: `you hold no live token for the Work node "${r.node}": call fetch_node_details on it, then read this passage again within ${TOKEN_TTL_S} seconds` };
    if (strict && !completableKeys(s, r.node_id).has(r.task)) return { id: r.id, node: r.node, task: r.task, counts: false, why: `task "${r.task}" is not completable yet (a gated edge into "${r.node}" comes from a Work node that is not done), and only a completable task's references can be read` };
    return { id: r.id, node: r.node, task: r.task, counts: true, why: null };
  });
}
/** The sentences a reader is shown after a read: nothing when no Reading reference has this address. */
export function readVerdictLines(v: ReadVerdict[]): string[] {
  if (!v.length) return [];
  const ok = v.filter((x) => x.counts), no = v.filter((x) => !x.counts);
  return [`--- Reading references ---`, ...(ok.length ? [`This read counts for ${ok.length} Reading reference${ok.length === 1 ? "" : "s"} (task ${[...new Set(ok.map((x) => x.task))].join(", ")}).`] : []), ...no.map((x) => `NOT COUNTED for reference ${x.id} (task "${x.task}"): ${x.why}.`)];
}

/** After a counted read: the token of a node expires once every reference of its completable tasks is read by the reader ("expire after all read"). */
export function revokeWhenAllRead(s: Store, readingIds: number[], reader: string, now = new Date()): void {
  if (!s.strictEdges() || !readingIds.length) return;
  const nodes = new Set((s.db.prepare(`SELECT DISTINCT node_id FROM lab_reading WHERE id IN (${readingIds.map(() => "?").join(",")})`).all(...readingIds) as { node_id: number }[]).map((r) => r.node_id));
  for (const nodeId of nodes) {
    const ok = completableKeys(s, nodeId);
    const left = (s.db.prepare("SELECT r.id, c.key FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id WHERE r.node_id = ? AND NOT EXISTS (SELECT 1 FROM reading_attempt a WHERE a.reading_id = r.id AND a.reader = ? AND a.state = 'read')").all(nodeId, reader) as { id: number; key: string }[]).filter((r) => ok.has(r.key));
    if (!left.length) s.db.prepare("UPDATE node_details_token SET revoked_at = ? WHERE node_id = ? AND session_id = ? AND revoked_at IS NULL").run(now.toISOString(), nodeId, reader);
  }
}

/** One reference per Work node: a Reading reference may belong to several atomic tasks (its owners) as long as they
 *  sit in DIFFERENT Work nodes; two tasks of the same node never share it (and one task never holds it twice: addReading keeps one row). Strict projects, as the
 *  the plan rule it refines; a project that is not strict has no such rule. */
export function assertOneTask(s: Store, address: string, itemId: number): void {
  if (!s.strictEdges()) return;
  const other = s.db.prepare("SELECT c.key AS task, n.key AS node FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id JOIN work_node n ON n.id = c.node_id WHERE r.project_id = ? AND r.address = ? AND r.checklist_item_id <> ? AND c.node_id = (SELECT node_id FROM checklist_item WHERE id = ?) LIMIT 1").get(s.projectId, address, itemId, itemId) as { task: string; node: string } | undefined;
  if (other) throw new UserError(`refused: ${address} is already a Reading reference of task "${other.task}" in the same Work node "${other.node}". A reference may belong to tasks of DIFFERENT nodes, never to two tasks of one node. What to do: extract the passage this task needs as its own DOC~UUID (qr_extract_add), or move the reference (remove it from "${other.task}" first).`);
}

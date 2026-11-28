// fetch_node_details: the one way to start acting on a Work node. fetch_graph_details shows the structure; this shows one node's context:
// its tasks with which are completable, their Reading references, the edges into it with their gates and carried context, the Code Diff configuration state, and ONE token per fetch
// (2.5 minutes, only for the fetching session, one live per session and node). The edge blocks only the tasks its gates are routed to (interview 2026-11-23), so a task is completable
// unless a gate routed to it sits on an incoming edge whose source node is not done yet.
import crypto from "node:crypto";
import { UserError } from "../util/errors.js";
import { LabLevels } from "./lab-levels.js";
import type { Store } from "./store.js";
import { strictOnly } from "./strict-only.js";
import { TOKEN_TTL_S, expireReads } from "./node-reads.js";

export { TOKEN_TTL_S };

export interface TaskView { name: string; title: string; done: boolean; completable: boolean; waiting_for: string[]; readings: { address: string; title: string; read: boolean }[] }
export interface GateView { rule: string; phase: string; tasks: string[]; state?: "passed" | "failed" | "never"; last_run?: { commit: string; outcome: string; files: number; at: string } | null }
export interface IncomingView { from: string; from_state: string; gates: GateView[]; carried_context: string; open?: boolean; closed_because?: string[]; optimization?: { commit: string; passed: boolean; results: unknown[]; at: string } | null }
export interface NodeDetails {
  node: string; title: string; description: string; state: string; tasks: TaskView[]; incoming: IncomingView[]; gate_notification: string | null;
  token: { value: string; expires_at: string; ttl_s: number } | null; note: string;
}

export function fetchNodeDetails(s: Store, nodeKey: string, session: string | null, now: Date = new Date()): NodeDetails {
  strictOnly(s, "fetch_node_details");
  if (!session || session.length < 8) throw new UserError("I cannot tell which session is asking: a token belongs to the session that fetched it. Call this from your Claude Code session.");
  const n = s.db.prepare("SELECT id, graph_id, title, description, state FROM work_node WHERE project_id = ? AND key = ?").get(s.projectId, nodeKey) as { id: number; graph_id: number; title: string; description: string; state: string } | undefined;
  if (!n) throw new UserError(`Work node "${nodeKey}" not found`);
  expireReads(s, session, now.getTime());   // a re-read that is due shows as Unread in this fetch (nd-reread-timer)
  const incomingRows = s.db.prepare("SELECT f.id AS fid, f.key AS k, f.state AS st FROM work_edge e JOIN work_node f ON f.id = e.from_node_id WHERE e.graph_id = ? AND e.to_node_id = ? ORDER BY f.key").all(n.graph_id, n.id) as { fid: number; k: string; st: string }[];
  const incoming: IncomingView[] = incomingRows.map((r) => ({ from: r.k, from_state: r.st, gates: [], carried_context: "", open: r.st === "done" }));
  const done = new Map((s.db.prepare("SELECT key, done FROM v_checklist_status WHERE node_id = ?").all(n.id) as { key: string; done: number }[]).map((r) => [r.key, r.done === 1]));
  const readings = new Map(new LabLevels(s).listReadings(nodeKey).map((t) => [t.task, t.readings]));   // keyed by the task's id
  const tasks: TaskView[] = (s.db.prepare("SELECT key, uuid, title FROM checklist_item WHERE node_id = ? ORDER BY id").all(n.id) as { key: string; uuid: string; title: string }[]).map((t) => {
    const waiting = incoming.filter((i) => i.from_state !== "done").map((i) => i.from);
    return { name: t.key, title: t.title, done: done.get(t.key) ?? false, completable: waiting.length === 0, waiting_for: waiting, readings: (readings.get(t.uuid) ?? []).map((r) => ({ address: r.address, title: r.title, read: r.read })) };
  });
  const scope = crypto.createHash("sha256").update(JSON.stringify({ tasks: tasks.map((t) => [t.name, t.done, t.completable, t.readings.map((r) => [r.address, r.read])]), incoming: incoming.map((i) => [i.from, i.gates, i.carried_context, i.open, i.closed_because ?? []]) })).digest("hex").slice(0, 16);
  // Only what this session has not seen yet of the edges into the node ("only show what's unread about previous nodes' Build context logs";
  // nothing new prints "No new Gate notification"). Completability above still uses every edge.
  const seenQ = s.db.prepare("SELECT edge_key, hash FROM node_details_seen WHERE node_id = ? AND session_id = ?").all(n.id, session) as { edge_key: string; hash: string }[];
  const seen = new Map(seenQ.map((r) => [r.edge_key, r.hash]));
  const edgeHash = (i: IncomingView): string => crypto.createHash("sha256").update(JSON.stringify([i.from_state, i.gates, i.carried_context, i.open, i.closed_because ?? []])).digest("hex").slice(0, 16);
  const fresh = incoming.filter((i) => seen.get(`${i.from}>${nodeKey}`) !== edgeHash(i));
  const mark = s.db.prepare("INSERT INTO node_details_seen (project_id, node_id, session_id, edge_key, hash, seen_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (node_id, session_id, edge_key) DO UPDATE SET hash = excluded.hash, seen_at = excluded.seen_at");
  for (const i of fresh) mark.run(s.projectId, n.id, session, `${i.from}>${nodeKey}`, edgeHash(i), now.toISOString());
  const base = { node: nodeKey, title: n.title, description: n.description, state: n.state, tasks, incoming: fresh, gate_notification: fresh.length || !incoming.length ? null : "No new Gate notification" };

  const iso = now.toISOString();
  const live = s.db.prepare("SELECT id, token, scope_hash, expires_at FROM node_details_token WHERE node_id = ? AND session_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1").get(n.id, session, iso) as { id: number; token: string; scope_hash: string; expires_at: string } | undefined;
  if (live && live.scope_hash === scope) {
    return { ...base, token: null, note: `Nothing changed since your last fetch: reuse your live token (it expires at ${live.expires_at}). No new token was issued.` };
  }
  const value = crypto.randomBytes(16).toString("hex"), expires = new Date(now.getTime() + TOKEN_TTL_S * 1000).toISOString();
  s.db.transaction(() => {
    if (live) s.db.prepare("UPDATE node_details_token SET revoked_at = ? WHERE node_id = ? AND session_id = ? AND revoked_at IS NULL").run(iso, n.id, session);   // one live token per session and node
    s.db.prepare("INSERT INTO node_details_token (project_id, node_id, session_id, token, scope_hash, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(s.projectId, n.id, session, value, scope, iso, expires);
  })();
  return { ...base, token: { value, expires_at: expires, ttl_s: TOKEN_TTL_S }, note: live ? "The scope changed since your last fetch (a task, a reference, a gate or the Code Diff configuration), so your old token is revoked and this is a new one." : "Read the Reading references of the completable tasks now: the token is valid for 2.5 minutes and only for this session." };
}

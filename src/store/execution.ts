// Execution orchestration, migration 090:
//  * the NEXT Work node is chosen by Linked graphs first (a graph waits for the graphs linked into it) and then by graph and node order (graph priority numbers were dropped in migration 067); up to PARALLEL_MAX independent nodes run at once, SPACING_S seconds apart;
//  * a session idle with a delegated node unticked is reminded (the Stop hook), once for the Creator, and the reminder names every parallel item;
//  * other Worker sessions only code: the page's tools are the Creator's and the peers', unless the Creator allows a session;
//  * every web search of a research peer peer is recorded and charged to one of its confusing traces (4 per trace, no notebooks).
import { readCommand } from "../lab/three-level.js";
import { recomputeNode } from "./reading-attempts.js";
import { defaultChannelEnv, resolveReceiver, type ChannelEnv } from "../channel/session.js";
import { recordStrike, refuseIfStopped } from "./worker-strikes.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { logSystem } from "./modes.js";

export const PARALLEL_MAX = 3;
export const SPACING_S = 30;
export const PEER_SEARCHES_PER_TRACE = 4;

const need = (ok: boolean, msg: string): void => { if (!ok) throw new UserError(msg); };
interface NodeRow { id: number; key: string; title: string; state: string; graph_id: number; graph_key: string; recovery: number }
const nodeByKey = (s: Store, key: string): NodeRow => {
  const n = s.db.prepare("SELECT n.id, n.key, n.title, n.state, n.graph_id, g.key AS graph_key, n.recovery FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.project_id = ? AND n.key = ?").get(s.projectId, key) as NodeRow | undefined;
  if (!n) throw new UserError(`work node "${key}" not found`);
  return n;
};

/** Nodes that a session can be given: not recovery, not in the Optional queue, not in a Laboratory graph (peers run those), and not blocked by an open blocker. */
const WORKABLE = `n.project_id = ? AND n.recovery = 0 AND n.state = 'pending'
  AND NOT EXISTS (SELECT 1 FROM lab_graph lg WHERE lg.graph_id = n.graph_id)
  AND NOT EXISTS (SELECT 1 FROM v_optional_queue q WHERE q.node_id = n.id)
  AND NOT EXISTS (SELECT 1 FROM blocker b WHERE b.node_id = n.id AND b.closed_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM work_delegation d WHERE d.node_id = n.id AND d.closed_at IS NULL)`;
/** Ready = every predecessor in its graph is done AND every graph linked INTO its graph (link from to this graph) has all its nodes done. */
const READY = `NOT EXISTS (SELECT 1 FROM work_edge e JOIN work_node u ON u.id = e.from_node_id WHERE e.to_node_id = n.id AND u.state <> 'done')
  AND NOT EXISTS (SELECT 1 FROM graph_link l JOIN work_node u ON u.graph_id = l.from_graph_id WHERE l.to_graph_id = n.graph_id AND u.state <> 'done' AND u.recovery = 0)`;

export interface Candidate { node: string; title: string; graph: string }
export interface OpenDelegation { id: number; node: string; title: string; graph: string; session: string; since: string; state: string; open_tasks: number; idle_alerted: boolean }
export interface QueueView { open: OpenDelegation[]; slots_free: number; wait_s: number; candidates: Candidate[]; parallel_max: number; spacing_s: number }

export function openDelegations(s: Store): OpenDelegation[] {
  return (s.db.prepare(
    `SELECT d.id, n.key AS node, n.title, g.key AS graph, d.session_id AS session, d.delegated_at AS since, n.state, d.idle_alerted_at,
       (SELECT COUNT(*) FROM checklist_item c WHERE c.node_id = n.id AND COALESCE((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id), 0) <> 1) AS open_tasks
     FROM work_delegation d JOIN work_node n ON n.id = d.node_id JOIN work_graph g ON g.id = n.graph_id WHERE d.project_id = ? AND d.closed_at IS NULL ORDER BY d.id`).all(s.projectId) as (Omit<OpenDelegation, "idle_alerted"> & { idle_alerted_at: string | null })[])
    .map(({ idle_alerted_at, ...r }) => ({ ...r, idle_alerted: idle_alerted_at !== null }));
}
/** Seconds still to wait before the next delegation (0 when none). The spacing counts from the LAST delegation, closed or open. */
export function waitSeconds(s: Store, now: Date = new Date()): number {
  const r = s.db.prepare("SELECT MAX(delegated_at) AS at FROM work_delegation WHERE project_id = ?").get(s.projectId) as { at: string | null };
  if (!r.at) return 0;
  return Math.max(0, Math.ceil(SPACING_S - (now.getTime() - new Date(r.at).getTime()) / 1000));
}
export function nextWork(s: Store, now: Date = new Date()): QueueView {
  const open = openDelegations(s);
  const rows = s.db.prepare(
    `SELECT n.key AS node, n.title, g.key AS graph FROM work_node n JOIN work_graph g ON g.id = n.graph_id
     WHERE ${WORKABLE} AND ${READY} ORDER BY g.id, n.id`).all(s.projectId) as Candidate[];
  // Independence is checked against the open delegations here too, so the list shows only nodes the Creator can really hand out now.
  const depth = graphDepths(s);
  const candidates = rows.filter((c) => independent(s, c.node, open.map((o) => o.node)) === null).sort((a, b) => (depth.get(a.graph) ?? 0) - (depth.get(b.graph) ?? 0));   // stable: graph and node order within a depth
  return { open, slots_free: Math.max(0, PARALLEL_MAX - open.length), wait_s: waitSeconds(s, now), candidates, parallel_max: PARALLEL_MAX, spacing_s: SPACING_S };
}

/** A graph's rank is its position on the Linked Graphs chain: 0 for a graph nothing is linked into, else one more than the deepest graph linked into it. Computed when read (migration 067). */
export function graphDepths(s: Store): Map<string, number> {
  const keys = new Map((s.db.prepare("SELECT id, key FROM work_graph WHERE project_id = ?").all(s.projectId) as { id: number; key: string }[]).map((g) => [g.id, g.key]));
  const into = new Map<number, number[]>();
  for (const l of s.db.prepare("SELECT from_graph_id AS f, to_graph_id AS t FROM graph_link WHERE project_id = ?").all(s.projectId) as { f: number; t: number }[]) into.set(l.t, [...(into.get(l.t) ?? []), l.f]);
  const memo = new Map<number, number>();
  const d = (id: number, seen: Set<number>): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (seen.has(id)) return 0;          // a cycle of links is the Creator's mistake; it must not hang the queue
    const next = new Set(seen).add(id), v = Math.max(-1, ...(into.get(id) ?? []).map((f) => d(f, next))) + 1;
    memo.set(id, v); return v;
  };
  return new Map([...keys].map(([id, k]) => [k, d(id, new Set())]));
}

/** Why a node is NOT independent of the open ones (a path of edges either way inside one graph, or a link between their graphs), or null when it is independent. */
function independent(s: Store, node: string, openNodes: string[]): string | null {
  const n = nodeByKey(s, node);
  for (const o of openNodes) {
    const m = nodeByKey(s, o);
    if (m.graph_id === n.graph_id) {
      const path = (a: number, b: number): boolean => !!s.db.prepare(`WITH RECURSIVE r(id) AS (SELECT to_node_id FROM work_edge WHERE graph_id = ? AND from_node_id = ? UNION SELECT e.to_node_id FROM work_edge e JOIN r ON e.from_node_id = r.id WHERE e.graph_id = ?) SELECT 1 FROM r WHERE id = ?`).get(n.graph_id, a, n.graph_id, b);
      if (path(n.id, m.id) || path(m.id, n.id)) return `"${node}" depends on, or is a dependency of, "${o}", which is already delegated`;
    } else if (s.db.prepare("SELECT 1 FROM graph_link WHERE project_id = ? AND ((from_graph_id = ? AND to_graph_id = ?) OR (from_graph_id = ? AND to_graph_id = ?))").get(s.projectId, n.graph_id, m.graph_id, m.graph_id, n.graph_id)) {
      return `the graph of "${node}" (${n.graph_key}) is linked with the graph of "${o}" (${m.graph_key}), which is already delegated`;
    }
  }
  return null;
}

/** The Creator hands a ready Work node to a session. All or nothing; every refusal says why and what to do. */
/** Every check of delegateWork (3 parallel, one node per session, independence, 30 s spacing) reads the open delegations and then writes one. Several processes write one database, so the checks and the write run under ONE write lock (BEGIN IMMEDIATE); found by the live-test race attack on the same shape in openBudget. */
/** A Work item needs at least one atomic task before it is handed out. Called by the delegate_work TOOL, the surface agents use. */
export function refuseBareItem(s: Store, nodeKey: string): void {
  const n = nodeByKey(s, nodeKey);
  need(!!s.db.prepare("SELECT 1 FROM checklist_item WHERE node_id = ?").get(n.id), `"${nodeKey}" has no atomic task: a Work item needs at least one. What to do: add its atomic tasks first (upsert_checklist_item, one short line per smallest unit of work), then delegate it.`);
}
/** The Creator reads first: a Work node is delegated only when every Reading reference of its tasks has been read (by the qr read event, or ticked). The refusal lists each unread one with the command to read it; nothing is created. */
export function refuseUnreadReadings(s: Store, nodeKey: string): void {
  const n = nodeByKey(s, nodeKey);
  const unread = s.db.prepare("SELECT address, title FROM lab_reading WHERE node_id = ? AND read_at IS NULL ORDER BY id").all(n.id) as { address: string; title: string }[];
  if (unread.length === 0) return;
  const list = unread.map((r) => `  ${readCommand(r.address)}    (${r.title})`).join("\n");
  throw new UserError(`delegate_work refused: ${unread.length} Reading reference${unread.length === 1 ? "" : "s"} of "${nodeKey}" ${unread.length === 1 ? "is" : "are"} unread. The Creator reads them first, one command each:\n${list}\nThen delegate again. Nothing was created.`);
}
export function delegateWork(s: Store, nodeKey: string, session: string, actor: string, now: Date = new Date()): { delegation: number; node: string; open: number; next_in_s: number } {
  return s.db.transaction(() => delegateWorkLocked(s, nodeKey, session, actor, now)).immediate();
}
function delegateWorkLocked(s: Store, nodeKey: string, session: string, actor: string, now: Date): { delegation: number; node: string; open: number; next_in_s: number } {
  const n = nodeByKey(s, nodeKey);
  refuseUnreadReadings(s, nodeKey);
  if (session.length >= 8) refuseIfStopped(s, session);
  need(session.length >= 8 && session.length <= 80, "session: the exact session id (8 to 80 characters) of the Worker that will do the node");
  need(n.recovery === 0, `"${nodeKey}" is a recovery node: it is out-of-plan work, not delegated through the queue`);
  need(!s.db.prepare("SELECT 1 FROM lab_graph WHERE graph_id = ?").get(n.graph_id), `"${nodeKey}" is in a Laboratory graph: a research peer peer runs those (assign_peer), a Work delegation does not`);
  need(n.state === "pending", `"${nodeKey}" is ${n.state}: only a pending node is delegated. What to do: ${n.state === "done" ? "pick another node (next_work lists them)" : "if it is already being worked on, release its delegation first"}.`);
  need(!s.db.prepare("SELECT 1 FROM v_optional_queue WHERE node_id = ?").get(n.id), `"${nodeKey}" is in the Optional queue: it waits until the human or you move it back`);
  need(!s.db.prepare("SELECT 1 FROM blocker WHERE node_id = ? AND closed_at IS NULL").get(n.id), `"${nodeKey}" has an open blocker: close it first`);
  const ready = nextWorkReady(s, n.id);
  need(ready === null, `"${nodeKey}" is not ready: ${ready}. What to do: finish that first, or pick a node next_work lists.`);
  const open = openDelegations(s);
  need(open.length < PARALLEL_MAX, `${PARALLEL_MAX} Work nodes are already delegated (${open.map((o) => o.node).join(", ")}). Why: parallel work stays at ${PARALLEL_MAX} so it can be reviewed. What to do: wait for one to be done, or release one.`);
  const held = open.find((o) => o.session === session);
  need(!held, `session ${session.slice(0, 8)} already holds "${held?.node}": one open Work node per session`);
  const dep = independent(s, nodeKey, open.map((o) => o.node));
  need(dep === null, `${dep}. Why: the nodes run in parallel, so they must be independent. What to do: delegate it after that one is done, or pick an independent node.`);
  const wait = waitSeconds(s, now);
  need(wait === 0, `the last delegation was less than ${SPACING_S} seconds ago: wait ${wait} more second${wait === 1 ? "" : "s"}. Why: delegations are spaced so each worker's start can be seen.`);
  const id = s.db.transaction(() => {
    const did = Number(s.db.prepare("INSERT INTO work_delegation (project_id, node_id, session_id, delegated_by, delegated_at) VALUES (?, ?, ?, ?, ?)").run(s.projectId, n.id, session, actor.slice(0, 120) || "creator", now.toISOString()).lastInsertRowid);
    recomputeNode(s.db, s.projectId, n.id);   // the new holder's read attempts decide what is read
    s.db.prepare("UPDATE work_node SET state = 'active' WHERE id = ?").run(n.id);
    s.queueTargetedMessage("work_order", `work_delegation:${did}`, workOrderText(s, nodeKey, "delegated"), session);   // in the same transaction: no delegation without its order, no order without its delegation
    return did;
  })();
  writeLocalMark(session, now.toISOString(), nodeKey);
  logSystem(s, "note", actor, `Work node ${nodeKey} delegated`, `session ${session.slice(0, 8)}; ${open.length + 1} of ${PARALLEL_MAX} parallel`);
  return { delegation: id, node: nodeKey, open: open.length + 1, next_in_s: SPACING_S };
}
function nextWorkReady(s: Store, nodeId: number): string | null {
  const p = s.db.prepare("SELECT u.key FROM work_edge e JOIN work_node u ON u.id = e.from_node_id WHERE e.to_node_id = ? AND u.state <> 'done' LIMIT 1").get(nodeId) as { key: string } | undefined;
  if (p) return `its predecessor "${p.key}" is not done`;
  const l = s.db.prepare("SELECT g.key FROM graph_link l JOIN work_graph g ON g.id = l.from_graph_id WHERE l.to_graph_id = (SELECT graph_id FROM work_node WHERE id = ?) AND EXISTS (SELECT 1 FROM work_node u WHERE u.graph_id = l.from_graph_id AND u.state <> 'done' AND u.recovery = 0) LIMIT 1").get(nodeId) as { key: string } | undefined;
  return l ? `the linked graph "${l.key}" must be finished first` : null;
}

/** The Creator takes a delegation back (the worker is gone, or the node was handed over wrongly). The node goes back to pending. */
export function releaseWork(s: Store, nodeKey: string, reason: string, actor: string): void {
  const n = nodeByKey(s, nodeKey);
  need(reason.trim().length >= 15, "say why you release it (at least 15 characters)");
  const d = s.db.prepare("SELECT id FROM work_delegation WHERE node_id = ? AND closed_at IS NULL").get(n.id) as { id: number } | undefined;
  need(!!d, `"${nodeKey}" has no open delegation`);
  s.db.transaction(() => {
    s.db.prepare("UPDATE work_delegation SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'released' WHERE id = ?").run(d!.id);
    recomputeNode(s.db, s.projectId, n.id);   // no holder now: the Creator's attempts decide
    if (n.state === "active") s.db.prepare("UPDATE work_node SET state = 'pending' WHERE id = ?").run(n.id);
  })();
  logSystem(s, "note", actor, `Work node ${nodeKey} released`, reason.trim());
}

/** Build-plan craft halts everything. The delegations and their slots stay; the nodes they hold go active -> paused, and come back to active when the human leaves Build-plan craft. A node that is paused for any other reason (no open delegation) is never touched. */
export function freezeWork(s: Store): number {
  return Number(s.db.prepare("UPDATE work_node SET state = 'paused' WHERE state = 'active' AND id IN (SELECT node_id FROM work_delegation WHERE project_id = ? AND closed_at IS NULL)").run(s.projectId).changes);
}
export function resumeWork(s: Store): number {
  return Number(s.db.prepare("UPDATE work_node SET state = 'active' WHERE state = 'paused' AND id IN (SELECT node_id FROM work_delegation WHERE project_id = ? AND closed_at IS NULL)").run(s.projectId).changes);
}

/** Move one open Work order to another session (Round 6: reassign_work). Same node, same slot: the cap of three, independence and the 30 s spacing are about NEW slots, so they do not apply; one open node per session still does. The new session's first-work-order mark starts if it has none. */
export function reassignWork(s: Store, nodeKey: string, toSession: string, reason: string, actor: string, now: Date = new Date()): { delegation: number; node: string; from: string; to: string } {
  const out = s.db.transaction(() => {
    const n = nodeByKey(s, nodeKey);
    need(toSession.length >= 8 && toSession.length <= 80, "the new session id is 8 to 80 characters");
    refuseIfStopped(s, toSession);
    need(reason.trim().length >= 15, "say why you reassign it (at least 15 characters): what the current session did not do");
    const d = s.db.prepare("SELECT id, session_id FROM work_delegation WHERE node_id = ? AND closed_at IS NULL").get(n.id) as { id: number; session_id: string } | undefined;
    need(!!d, `"${nodeKey}" has no open delegation to move. What to do: delegate_work it instead.`);
    need(d!.session_id !== toSession, `"${nodeKey}" is already held by session ${toSession.slice(0, 8)}`);
    const held = openDelegations(s).find((o) => o.session === toSession);
    need(!held, `session ${toSession.slice(0, 8)} already holds "${held?.node}": one open Work node per session`);
    s.db.prepare("UPDATE work_delegation SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'reassigned' WHERE id = ?").run(d!.id);
    const did = Number(s.db.prepare("INSERT INTO work_delegation (project_id, node_id, session_id, delegated_by, delegated_at) VALUES (?, ?, ?, ?, ?)").run(s.projectId, n.id, toSession, actor.slice(0, 120) || "creator", now.toISOString()).lastInsertRowid);
    recomputeNode(s.db, s.projectId, n.id);   // the new holder's read attempts decide what is read
    s.queueTargetedMessage("work_order", `work_delegation:${did}`, workOrderText(s, nodeKey, "reassigned"), toSession);
    return { delegation: did, node: nodeKey, from: d!.session_id, to: toSession };
  }).immediate();
  writeLocalMark(toSession, now.toISOString(), nodeKey);
  logSystem(s, "note", actor, `Work node ${nodeKey} reassigned`, `session ${out.from.slice(0, 8)} -> ${toSession.slice(0, 8)}: ${reason.trim()}`);
  return out;
}

/** The Stop hook of a session: its delegated nodes that are not done, and every OTHER parallel item. The Creator is told once per delegation (one message, no repeats). */
export function idleReminder(s: Store, sessionPrefix: string): { text: string; items: OpenDelegation[] } | null {
  if (sessionPrefix.length < 8) return null;
  const open = openDelegations(s), mine = open.filter((o) => o.session.startsWith(sessionPrefix) && o.state !== "done");
  if (!mine.length) return null;
  const line = (o: OpenDelegation): string => `"${o.node}" (${o.title}; ${o.open_tasks} atomic task${o.open_tasks === 1 ? "" : "s"} not ticked)`;
  const others = open.filter((o) => !mine.includes(o));
  const text = `You are ending your turn with ${mine.length === 1 ? "a delegated Work node" : "delegated Work nodes"} not done: ${mine.map(line).join("; ")}. Tick every atomic task with its evidence (upsert_checklist_item) and set the node done, or report what blocks you with open_blocker; the Creator is told you went idle.${others.length ? ` Parallel items open in this project: ${others.map((o) => `"${o.node}"`).join(", ")}.` : ""}`;
  // Strike rule (migration 096): the Stop hook fired again for a delegation already alerted, and no atomic task was ticked since that alert.
  for (const o of mine.filter((x) => x.idle_alerted)) {
    const was = (s.db.prepare("SELECT idle_open_tasks AS t FROM work_delegation WHERE id = ?").get(o.id) as { t: number | null }).t;
    if (was !== null && o.open_tasks >= was) recordStrike(s, o.session, "idle_ignored", `ended its turn again on "${o.node}" with ${o.open_tasks} atomic task(s) still open`);
    else s.db.prepare("UPDATE work_delegation SET idle_open_tasks = ? WHERE id = ?").run(o.open_tasks, o.id);
  }
  const fresh = mine.filter((o) => !o.idle_alerted);
  if (fresh.length) {
    s.db.transaction(() => { for (const o of fresh) s.db.prepare("UPDATE work_delegation SET idle_alerted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), idle_open_tasks = ? WHERE id = ? AND idle_alerted_at IS NULL").run(o.open_tasks, o.id); })();
    s.alertCreator("worker_idle", `work_delegation:${fresh[0]!.id}`, `Web UI, project ${s.alias()}: session ${mine[0]!.session.slice(0, 8)} ended its turn with ${fresh.map((o) => `"${o.node}"`).join(", ")} not done (${fresh.reduce((a, o) => a + o.open_tasks, 0)} atomic task(s) not ticked).${others.length ? ` Parallel items open: ${others.map((o) => `"${o.node}" (session ${o.session.slice(0, 8)})`).join(", ")}.` : ""} Check on it, or release it with release_work.`);
    logSystem(s, "alert", mine[0]!.session.slice(0, 8), `idle with ${fresh.length} delegated node(s) not done`, fresh.map((o) => o.node).join(", "));
  }
  return { text, items: mine };
}

// ---------- other Worker sessions only code ----------
/** What a Worker session may still call without a grant: reading, its own action traces, tags, and asking the Creator a question. Everything else on the page is the Creator's and the peers'. */
export const WORKER_TOOLS = new Set(["get_my_work", "record_decision", "report_action_trace", "get_action_traces", "get_agent_open_questions", "tag_trace", "tag_reference", "find_traces", "propose_route", "get_research_budget", "list_stuck_routes", "sync_rules_for", "confirm_config", "reflect_on_event", "list_reflections"]);
/** The first Work order of a session. The database is the source of truth; for a session that runs on this machine the same mark is also written to ~/.claude/duc-workflow/<session id>/ (the folder is configurable with CW_DUC_DIR, so a container can mount it; a Cloud session keeps its own on its VM). */
/** What a Worker may read about the Work order it holds (live-test gap: a Worker could not read its own node). Only the nodes delegated to THIS session and still open; nothing else of the page. */
export interface MyWork { node: string; graph: string; title: string; description: string; tasks: { name: string; title: string; done: boolean }[]; since: string }
export function myWork(s: Store, session: string | null): { work: MyWork[]; first_work_order_at: string | null } {
  if (!session) return { work: [], first_work_order_at: null };
  const rows = s.db.prepare(`SELECT n.id AS nid, n.key AS node, g.key AS graph, n.title, n.description, d.delegated_at AS since
    FROM work_delegation d JOIN work_node n ON n.id = d.node_id JOIN work_graph g ON g.id = n.graph_id WHERE d.project_id = ? AND d.session_id = ? AND d.closed_at IS NULL ORDER BY d.id`).all(s.projectId, session) as { nid: number; node: string; graph: string; title: string; description: string; since: string }[];
  const work = rows.map((r) => ({ node: r.node, graph: r.graph, title: r.title, description: r.description, since: r.since,
    tasks: (s.db.prepare(`SELECT c.key AS name, c.title, COALESCE((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id), 0) AS done FROM checklist_item c WHERE c.node_id = ? ORDER BY c.id`).all(r.nid) as { name: string; title: string; done: number }[]).map((t) => ({ name: t.name, title: t.title, done: t.done === 1 })) }));
  return { work, first_work_order_at: firstWorkOrderAt(s, session) };
}
/** The message a session gets when it is handed a Work order. The same words are always available again through get_my_work. */
export function workOrderText(s: Store, nodeKey: string, kind: "delegated" | "reassigned"): string {
  const n = s.db.prepare("SELECT n.id, n.title, n.description, g.key AS graph FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.key = ? AND n.project_id = ?").get(nodeKey, s.projectId) as { id: number; title: string; description: string; graph: string };
  const tasks = (s.db.prepare("SELECT c.title, COALESCE((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id), 0) AS done FROM checklist_item c WHERE c.node_id = ? ORDER BY c.id").all(n.id) as { title: string; done: number }[]).map((t) => `  [${t.done === 1 ? "x" : " "}] ${t.title}`);
  return [
    `Web UI, project ${s.alias()}: a Work order was ${kind === "reassigned" ? "moved to you" : "handed to you"}. You are a Worker session: you code; the page's tools are not yours.`,
    `Node "${nodeKey}" in graph "${n.graph}": ${n.title}`,
    n.description ? `Order: ${n.description}` : "Order: (the node has no description: ask the Creator through an open question)",
    `Tasks:\n${tasks.length ? tasks.join("\n") : "  (none yet)"}`,
    "What to do: read the order again any time with get_my_work; report what you do with report_action_trace (the six-action count started with this order: after six actions the next call must be a report); ask the Creator through an open question when you are stuck.",
  ].join("\n");
}
export function firstWorkOrderAt(s: Store, session: string): string | null {
  const r = s.db.prepare("SELECT MIN(delegated_at) AS at FROM work_delegation WHERE project_id = ? AND session_id = ?").get(s.projectId, session) as { at: string | null };
  return r.at;
}
export const ducDir = (): string => process.env.CW_DUC_DIR || path.join(os.homedir(), ".claude", "duc-workflow");
export function writeLocalMark(session: string, at: string, node: string, dir = ducDir()): void {
  if (!/^[A-Za-z0-9._-]{8,80}$/.test(session)) return;      // a session id names a folder: never let an odd id escape the directory
  try { const d = path.join(dir, session), f = path.join(d, "first-work-order.json"); if (fs.existsSync(f)) return; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(f, JSON.stringify({ session, first_work_order_at: at, node }) + "\n"); } catch { /* the database holds the mark; the folder is a local copy */ }
}
// The all-at-once worker_grant of 2026-11-17 expired with migration 136: a Worker now holds permissions one tool class at a time, granted and
// revoked only by the human in the desktop app (worker-permissions.ts). The old table stays for history; nothing reads it for access any more.
export { permissionsView as listGrants } from "./worker-permissions.js";

// ---------- the peer's web searches ----------
export interface SearchGate { allow: boolean; reason?: string; trace?: number; used?: number; left?: number }
/** Before a peer's WebSearch: it must have a confusing trace of its own with fewer than 4 searches; the search is charged to the oldest such trace NOW (counts on the call). A session that is no peer is not our business. */
export function peerSearchGate(s: Store, session: string, query: string, actor = session.slice(0, 8)): SearchGate {
  if (!s.isPeerSession(session)) return { allow: true };
  const traces = s.db.prepare(
    `SELECT t.id, t.label, (SELECT COUNT(*) FROM peer_search p WHERE p.trace_id = t.id) AS used FROM action_trace t
     WHERE t.project_id = ? AND t.state = 'confusing' AND EXISTS (SELECT 1 FROM action_trace_log l JOIN action_trace_log_entry e ON e.log_id = l.id WHERE e.trace_id = t.id AND l.session_id = ?) ORDER BY t.id`).all(s.projectId, session) as { id: number; label: string; used: number }[];
  if (!traces.length) {
    logSystem(s, "refusal", actor, "peer web search refused: no confusing trace", query.slice(0, 200));
    return { allow: false, reason: "A peer searches the web only for a confusing trace, and you have none. Why: web search is the peer's tool for what confuses it, four searches per trace. What to do: report what confuses you with report_action_trace (state confusing), then search." };
  }
  const t = traces.find((x) => x.used < PEER_SEARCHES_PER_TRACE);
  if (!t) {
    logSystem(s, "refusal", actor, `peer web search refused: ${traces.length} confusing trace(s) used all ${PEER_SEARCHES_PER_TRACE} searches`, traces.map((x) => `#${x.id}`).join(", "));
    return { allow: false, reason: `Every confusing trace of yours used its ${PEER_SEARCHES_PER_TRACE} web searches (${traces.map((x) => `#${x.id} "${x.label}"`).join("; ")}). Why: the budget is ${PEER_SEARCHES_PER_TRACE} per trace and peers have no notebooks. What to do: resolve the trace with what you found (clear or doing), discard it with a reason, or ask the Creator through an open question; a trace that stays confusing becomes stuck and the Creator may route it.` };
  }
  s.db.prepare("INSERT INTO peer_search (project_id, session_id, trace_id, query) VALUES (?, ?, ?, ?)").run(s.projectId, session, t.id, query.trim().slice(0, 1000) || "(empty)");
  return { allow: true, trace: t.id, used: t.used + 1, left: PEER_SEARCHES_PER_TRACE - t.used - 1 };
}
/** After the search: the content joins the row the gate charged (the latest of this session and query with no content yet). Written once. */
export function peerSearchRecord(s: Store, session: string, query: string, content: string): boolean {
  const row = s.db.prepare("SELECT id FROM peer_search WHERE project_id = ? AND session_id = ? AND query = ? AND content IS NULL ORDER BY id DESC LIMIT 1").get(s.projectId, session, query.trim().slice(0, 1000)) as { id: number } | undefined;
  if (!row) return false;
  s.db.prepare("UPDATE peer_search SET content = ? WHERE id = ?").run(content.slice(0, 20000) || "(no content)", row.id);
  return true;
}
export interface PeerSearchRow { id: number; session: string; trace: number; label: string; query: string; content: string | null; at: string }
export const peerSearches = (s: Store, session?: string): PeerSearchRow[] =>
  s.db.prepare("SELECT p.id, p.session_id AS session, p.trace_id AS trace, t.label, p.query, p.content, p.at FROM peer_search p JOIN action_trace t ON t.id = p.trace_id WHERE p.project_id = ? AND (? IS NULL OR p.session_id = ?) ORDER BY p.id DESC LIMIT 200").all(s.projectId, session ?? null, session ?? null) as PeerSearchRow[];

/** A work order that dead-lettered (30 failed pushes) cannot reach its Worker: the delegation is released so the node returns to the queue, and the Creator is told. Live run 11: a cloud session was delegated through delegate_work, the order was never delivered and the node stayed held forever. */
export function deadWorkOrder(s: Store, outboxId: number): boolean {
  const r = s.db.prepare("SELECT kind, subject, dead_at, last_error, target_session FROM channel_outbox WHERE id = ?").get(outboxId) as { kind: string; subject: string; dead_at: string | null; last_error: string | null; target_session: string | null } | undefined;
  if (!r?.dead_at || r.kind !== "work_order") return false;
  const did = Number(r.subject.split(":")[1]);
  const d = s.db.prepare("SELECT n.key, d.closed_at FROM work_delegation d JOIN work_node n ON n.id = d.node_id WHERE d.id = ?").get(did) as { key: string; closed_at: string | null } | undefined;
  if (!d || d.closed_at) return false;
  releaseWork(s, d.key, `the work order could not be delivered (${r.last_error ?? "no reason"}); the node went back to the queue`, "back-end");
  s.alertCreator("work_order_undeliverable", `work_delegation:${did}`, `Web UI, project ${s.alias()}: the work order for "${d.key}" never reached session ${String(r.target_session).slice(0, 8)} (${r.last_error ?? "no reason"}). The delegation was released and the node is back in the queue. A cloud session cannot take a work order: hand it atomic tasks with send_message (tasks=[task ids]) instead, or pick a live local Worker.`);
  return true;
}

/** Why a session cannot be handed a Work order through delegate_work, or null. Only a session that is not running on this machine is refused (a cloud session, a typo, an ended session); a running session without the channel flag may still pull its work with get_my_work. */
export function unreachableWorker(session: string, env: ChannelEnv = defaultChannelEnv()): string | null {
  const r = resolveReceiver(session, env);
  return "problem" in r && /is not running/.test(r.problem) ? `session ${session.slice(0, 8)} is not a running Claude Code session on this machine, so a Work order cannot be delivered to it. What to do: pick a live local Worker (its exact id), or for a cloud session hand over atomic tasks with send_message (tasks=[task ids]).` : null;
}

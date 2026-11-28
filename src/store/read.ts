// Read layer. Returns plain data for the UI and the MCP tools. Percent values come from views, never from stored numbers.
import type { Db } from "../db/database.js";
import { UserError } from "../util/errors.js";
import path from "node:path";
import { budgetOf, graphViolations, readingsRule, scopeOf } from "../lab/three-level.js";
import fs from "node:fs";

interface Row {
  [k: string]: unknown;
}

const all = (db: Db, sql: string, ...p: unknown[]) => db.prepare(sql).all(...p) as Row[];
const one = (db: Db, sql: string, ...p: unknown[]) => db.prepare(sql).get(...p) as Row | undefined;

const ATTEMPT_ENTRIES = `(SELECT json_group_array(json_object('body', e.body, 'at', e.created_at))
  FROM (SELECT body, created_at FROM attempt_entry WHERE attempt_id = a.id ORDER BY id) e)`;

export function overview(db: Db, projectId: number) {
  // An item that holds no node (a sheet's default after every graph was split off it, or an empty sheet's) weighs nothing.
  const weighted = (view: string) => one(db, `SELECT CASE WHEN COALESCE(SUM(weight), 0) = 0 THEN 0.0 ELSE ROUND(SUM(weight * percent) * 1.0 / SUM(weight), 1) END AS percent FROM ${view} WHERE project_id = ? AND node_count > 0`, projectId);
  const build = weighted("v_plan_progress"), buildSoon = weighted("v_plan_progress_soon");
  const plan = all(
    db,
    `SELECT p.plan_item_id AS id, p.key, p.title, p.weight, p.percent,
       (SELECT json_group_array(g.key) FROM plan_item_graph pg JOIN work_graph g ON g.id = pg.work_graph_id WHERE pg.plan_item_id = p.plan_item_id) AS graphs
     FROM v_plan_progress p WHERE p.project_id = ?
       AND NOT EXISTS (SELECT 1 FROM plan_item d WHERE d.id = p.plan_item_id AND d.is_default = 1 AND NOT EXISTS (SELECT 1 FROM plan_item_graph x WHERE x.plan_item_id = d.id))
     ORDER BY p.plan_item_id`,
    projectId,
  ).map((r) => ({ ...r, graphs: parseList(r.graphs) }));
  const sheets = all(
    db,
    `SELECT s.key, s.title, s.ordinal, (SELECT sp.percent FROM v_sheet_progress sp WHERE sp.sheet_id = s.id) AS percent, (SELECT sp.percent FROM v_sheet_progress_soon sp WHERE sp.sheet_id = s.id) AS soon_percent,
       (SELECT json_group_array(g.key) FROM sheet_graph sg JOIN work_graph g ON g.id = sg.work_graph_id WHERE sg.sheet_id = s.id) AS graphs
     FROM sheet s WHERE s.project_id = ? ORDER BY s.ordinal, s.id`,
    projectId,
  ).map((r) => ({ ...r, graphs: parseList(r.graphs) }));
  const graphs = all(
    db,
    `SELECT g.id, g.key, g.title, g.description, NULL AS rank, pr.percent, (SELECT gs.percent FROM v_graph_progress_soon gs WHERE gs.work_graph_id = g.id) AS soon_percent, pr.node_count,
       (SELECT lg.kind FROM lab_graph lg WHERE lg.graph_id = g.id) AS lab_kind FROM work_graph g
     JOIN v_graph_progress pr ON pr.work_graph_id = g.id
     WHERE g.project_id = ? ORDER BY g.id`,
    projectId,
  );
  // A graph's rank is its position on the Linked Graphs chain (1 = no graph links into it). Graphs with no links have none and tie.
  const depth = chainDepths(db, projectId);
  for (const g of graphs) g.rank = depth.get(g.id as number) ?? null;
  graphs.sort((a, b) => (a.rank === null ? 1 : 0) - (b.rank === null ? 1 : 0) || (a.rank as number ?? 0) - (b.rank as number ?? 0) || (a.id as number) - (b.id as number));
  // The three-level harness: kind, loops with their descriptions, the rule violations as they stand and the Reading references count.
  for (const g of graphs as Record<string, any>[]) {
    const sc = scopeOf(db, g.id);
    g.three_level = sc?.kind ?? null; g.loop_budget = budgetOf(db, g.id);
    g.loops = all(db, "SELECT loop, description FROM lab_loop WHERE graph_id = ? ORDER BY loop", g.id);
    g.rules = graphViolations(db, g.id).map((v) => ({ rule: v.rule, message: v.message, nodes: v.nodes }));
    if (sc) g.readings = readingsRule(db, g.id);
  }
  const latestAttempts = new Map(
    all(
      db,
      `SELECT a.node_id, a.number, a.number AS total, ${ATTEMPT_ENTRIES} AS entries
       FROM attempt a WHERE a.project_id = ? AND a.number = (SELECT MAX(b.number) FROM attempt b WHERE b.node_id = a.node_id)`,
      projectId,
    ).map((a) => [a.node_id as number, { number: a.number, total: a.total, entries: parseList(a.entries) }]),
  );
  const nodes = all(
    db,
    `SELECT n.id, n.key, n.title, n.description, n.state, n.recovery, g.key AS graph, np.percent, np.items, np.done_items, (SELECT sn.reason FROM v_node_soon sn WHERE sn.node_id = n.id) AS soon,
       MAX(n.created_at,
         COALESCE((SELECT MAX(x.created_at) FROM notification x WHERE x.node_id = n.id), ''),
         COALESCE((SELECT MAX(e.created_at) FROM evidence e JOIN checklist_item c ON c.id = e.checklist_item_id WHERE c.node_id = n.id), ''),
         COALESCE((SELECT MAX(x.created_at) FROM comment x WHERE x.node_id = n.id), ''),
         COALESCE((SELECT MAX(e.created_at) FROM attempt_entry e JOIN attempt a ON a.id = e.attempt_id WHERE a.node_id = n.id), '')) AS last_activity,
       COALESCE((SELECT ln.loop FROM lab_node ln WHERE ln.node_id = n.id), 1) AS loop,
       (SELECT COUNT(DISTINCT substr(lr.address, 1, instr(lr.address, '~'))) FROM lab_reading lr WHERE lr.node_id = n.id AND lr.address LIKE 'qr:%~%') AS image_count,   -- sources its Reading references cite: their pictures are listed when the section opens
       (SELECT json_group_array(t.name) FROM node_tag nt JOIN system_tag t ON t.id = nt.system_tag_id WHERE nt.node_id = n.id) AS tags,
       (SELECT json_group_array(json_object('reason', r.reason, 'kind', r.kind)) FROM v_node_red r WHERE r.node_id = n.id) AS red,
       (SELECT json_group_array(json_object('decision', m.key, 'state', m.state)) FROM v_node_decision_mark m WHERE m.node_id = n.id) AS marks,
       (SELECT json_group_array(json_object('kind', dl.kind, 'due_at', dl.due_at, 'set_at', dl.set_at)) FROM v_deadline_current dl WHERE dl.node_id = n.id) AS deadline
     FROM work_node n JOIN work_graph g ON g.id = n.graph_id
     JOIN v_node_percent np ON np.node_id = n.id
     WHERE n.project_id = ? ORDER BY n.id`,
    projectId,
  ).map((r) => ({
    ...r,
    latest_attempt: latestAttempts.get(r.id as number) ?? null,
    tags: parseList(r.tags),
    red: parseList(r.red),
    marks: parseList(r.marks),
    deadline: parseList(r.deadline)[0] ?? null,
  }));
  const edges = all(
    db,
    `SELECT n1.key AS src, n2.key AS dst, (SELECT r.reason FROM lab_edge_reason r WHERE r.from_node_id = e.from_node_id AND r.to_node_id = e.to_node_id) AS reason FROM work_edge e
     JOIN work_node n1 ON n1.id = e.from_node_id JOIN work_node n2 ON n2.id = e.to_node_id
     WHERE n1.project_id = ?`,
    projectId,
  );
  // Recovery pointers: a recovery node (src) points into a build-plan node (dst).
  const targets = all(
    db,
    `SELECT n1.key AS src, n2.key AS dst FROM node_target t
     JOIN work_node n1 ON n1.id = t.from_node_id JOIN work_node n2 ON n2.id = t.to_node_id
     WHERE t.project_id = ? ORDER BY n1.id, n2.id`,
    projectId,
  );
  // Links between whole graphs (registered with link_graphs): drawn on the main canvas as an edge from one graph box to another.
  const graphLinks = all(
    db,
    `SELECT a.key AS src, b.key AS dst, l.note FROM graph_link l JOIN work_graph a ON a.id = l.from_graph_id JOIN work_graph b ON b.id = l.to_graph_id
     WHERE l.project_id = ? ORDER BY a.id, b.id`,
    projectId,
  );
  // Recovery progress, kept apart from the build percent: the mean of the recovery node percents.
  const rec = one(db, "SELECT COUNT(*) AS nodes, COALESCE(ROUND(AVG(np.percent), 1), 0) AS percent FROM work_node n JOIN v_node_percent np ON np.node_id = n.id WHERE n.project_id = ? AND n.recovery = 1", projectId) as { nodes: number; percent: number };
  const tags = all(db, "SELECT id, name, kind FROM system_tag WHERE project_id = ? ORDER BY name", projectId);
  const openQ = all(
    db,
    `SELECT od.open_decision_id AS id, od.key, od.question, od.multi_select, od.allow_other, od.recommended_option_id, od.created_at, od.responder, od.asked_by, od.gap_kind, od.gap_note, (SELECT x.research_at FROM open_decision x WHERE x.id = od.open_decision_id) AS research_at,
       (SELECT n.key FROM work_node n WHERE n.id = od.gap_node_id) AS gap_node, (SELECT n.title FROM work_node n WHERE n.id = od.gap_node_id) AS gap_node_title,
       (SELECT g.key FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.id = od.gap_node_id) AS gap_graph FROM v_open_decision od
     WHERE od.project_id = ? ORDER BY od.open_decision_id`,
    projectId,
  ).map((q) => ({
    ...q,
    options: all(db, "SELECT id, ordinal, label, description FROM open_decision_option WHERE open_decision_id = ? ORDER BY ordinal", q.id),
  }));
  const creatorAnswered = all(
    db,
    `SELECT od.key, od.question, r.other_text, r.id AS reply_id, r.created_at FROM open_decision od JOIN decision_reply r ON r.open_decision_id = od.id
     WHERE od.project_id = ? AND r.answered_by = 'creator' AND NOT EXISTS (SELECT 1 FROM open_decision x WHERE x.reopens_id = od.id) ORDER BY r.id DESC LIMIT 20`,
    projectId,
  ).map((q) => ({ ...q, chosen: all(db, "SELECT o.label FROM decision_reply_option ro JOIN open_decision_option o ON o.id = ro.option_id WHERE ro.reply_id = ?", q.reply_id).map((o) => o.label) }));
  const decisions = all(
    db,
    `SELECT s.decision_id AS id, s.key, s.text, s.why, s.state, s.last_comment, s.last_author,
       (SELECT json_group_array(n.key) FROM decision_scope ds JOIN work_node n ON n.id = ds.node_id WHERE ds.decision_id = s.decision_id) AS scope
     FROM v_decision_state s WHERE s.project_id = ? ORDER BY s.decision_id DESC`,
    projectId,
  ).map((d) => ({ ...d, scope: parseList(d.scope) }));
  const notifications = all(
    db,
    "SELECT id, kind, message, created_at, node_id, decision_id, blocker_id, open_decision_id, deadline_id FROM notification WHERE project_id = ? ORDER BY id DESC LIMIT 200",
    projectId,
  );
  const lastVisit = one(db, "SELECT COALESCE(MAX(seen_through), 0) AS s FROM visit WHERE project_id = ?", projectId) as { s: number };
  const notes = notifications.map((n) => ({ ...n, is_new: (n.id as number) > lastVisit.s }));
  const changed = notes.filter((n) => n.is_new);
  const presence = all(db, "SELECT role, label, last_seen_at FROM presence WHERE project_id = ? ORDER BY role, label", projectId);
  const pending = one(db, "SELECT COUNT(*) AS n FROM human_action WHERE project_id = ? AND acked_at IS NULL", projectId) as { n: number };
  const blockers = all(
    db,
    `SELECT b.id, b.node_id, n.key AS node, b.kind, b.reason, b.opened_at, b.closed_at FROM blocker b
     JOIN work_node n ON n.id = b.node_id WHERE b.project_id = ? ORDER BY b.id DESC LIMIT 100`,
    projectId,
  );
  const decisionLinks = all(
    db,
    `SELECT a.key AS src, b.key AS dst FROM decision_implies i
     JOIN v_decision_state a ON a.decision_id = i.from_decision_id
     JOIN v_decision_state b ON b.decision_id = i.to_decision_id
     WHERE i.project_id = ?`,
    projectId,
  );
  // The atomic steps of every node, for the dropdown under each node in the left panel.
  const steps = all(
    db,
    `SELECT n.key AS node, c.key, c.title, s.done,
       (SELECT COUNT(*) FROM evidence e WHERE e.checklist_item_id = c.id) AS evidence,
       (SELECT json_group_array(json_object('id', r.id, 'address', r.address, 'title', r.title, 'read', r.read_at IS NOT NULL)) FROM lab_reading r WHERE r.checklist_item_id = c.id) AS readings,
       (SELECT json_group_array(json_object('id', g.id, 'title', g.title)) FROM lab_reading_gap g WHERE g.checklist_item_id = c.id AND g.closed_at IS NULL) AS gaps
     FROM checklist_item c JOIN work_node n ON n.id = c.node_id JOIN v_checklist_status s ON s.checklist_item_id = c.id
     WHERE c.project_id = ? ORDER BY n.id, c.id`,
    projectId,
  ).map((st) => ({ ...st, readings: parseList(st.readings).map((r: { address: string }) => ({ ...r, trace: readTrace(db, projectId, r.address) })), gaps: parseList(st.gaps) }));
  const channelWaiting = one(db, "SELECT COUNT(*) AS n FROM channel_outbox WHERE project_id = ? AND delivered_at IS NULL", projectId) as { n: number };
  const channelProblem = one(db, "SELECT last_error FROM channel_outbox WHERE project_id = ? AND delivered_at IS NULL ORDER BY id LIMIT 1", projectId);
  const channelBound = one(db, "SELECT session_id FROM agent_session WHERE project_id = ?", projectId);
  return {
    channel: { bound: Boolean(channelBound), waiting: channelWaiting.n, problem: (channelProblem?.last_error as string | null) ?? null },
    decisionLinks,
    targets,
    graphLinks,
    recovery: { nodes: rec.nodes, percent: rec.percent },
    build: build?.percent ?? 0,
    build_soon: buildSoon?.percent ?? 0,
    plan,
    sheets,
    graphs,
    nodes,
    edges,
    tags,
    openDecisions: openQ,
    creatorAnswered,
    decisions,
    steps,
    notifications: notes,
    code_events: (db.prepare("SELECT id, read_attempt_id, peer, kind, actor, message, at FROM code_event WHERE project_id = ? ORDER BY id DESC LIMIT 40").all(projectId)),
    changedSinceVisit: changed.length,
    presence,
    pendingHumanActions: pending.n,
    blockers,
  };
}

function parseList(v: unknown): any[] {
  if (typeof v !== "string") return Array.isArray(v) ? v : [];
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed.filter((x) => x !== null) : [];
  } catch {
    return [];
  }
}

// Node panel: description, checklist, attempts, comments, deadlines, blockers.
export async function nodeDetail(db: Db, projectId: number, nodeId: number) {
  const node = one(
    db,
    `SELECT n.id, n.key, n.title, n.description, n.state, g.key AS graph, np.percent, np.items, np.done_items, (SELECT sn.reason FROM v_node_soon sn WHERE sn.node_id = n.id) AS soon
     FROM work_node n JOIN work_graph g ON g.id = n.graph_id JOIN v_node_percent np ON np.node_id = n.id
     WHERE n.id = ? AND n.project_id = ?`,
    nodeId,
    projectId,
  );
  if (!node) throw new UserError("no such node in this project");
  const items = all(
    db,
    `SELECT c.id, c.key, c.title, s.done FROM checklist_item c JOIN v_checklist_status s ON s.checklist_item_id = c.id
     WHERE c.node_id = ? ORDER BY c.id`,
    nodeId,
  ).map((it) => ({
    ...it,
    evidence: all(
      db,
      "SELECT id, kind, pointer, result, note, created_at FROM evidence WHERE checklist_item_id = ? ORDER BY id",
      it.id,
    ),
  }));
  const comments = all(db, "SELECT id, author, body, created_at FROM comment WHERE node_id = ? ORDER BY id", nodeId);
  const deadlines = all(
    db,
    "SELECT id, kind, due_at, interval_minutes, set_at, author, reason FROM deadline WHERE node_id = ? ORDER BY id DESC LIMIT 5",
    nodeId,
  );
  const attempts = all(
    db,
    `SELECT a.number, a.created_at, ${ATTEMPT_ENTRIES} AS entries FROM attempt a WHERE a.node_id = ? ORDER BY a.number DESC`,
    nodeId,
  ).map((a) => ({ ...a, entries: parseList(a.entries) }));
  return { ...node, attempts, checklist: items, comments, deadlines, blockers: all(db, "SELECT id, kind, reason, opened_at, closed_at FROM blocker WHERE node_id = ? ORDER BY id DESC", nodeId) };
}

// A decision's history: what happened to it and what was said about it.
export function decisionThread(db: Db, projectId: number, key: string) {
  const head = one(db, "SELECT decision_id AS id FROM v_decision_state WHERE project_id = ? AND key = ?", projectId, key);
  if (!head) throw new UserError("no such decision in this project");
  return {
    events: all(db, "SELECT kind, author, comment, created_at FROM decision_event WHERE decision_id = ? ORDER BY id", head.id),
    comments: all(db, "SELECT author, body, created_at FROM comment WHERE decision_id = ? ORDER BY id", head.id),
  };
}

export function readInbox(file: string, limit = 50): string[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-limit);
}

export function inboxPath(dir: string): string {
  return path.join(dir, "inbox.jsonl");
}


/** Position of each linked graph on the Linked Graphs chain: the longest path from a graph nothing links into, counting that graph as 1. Unlinked graphs are absent (a tie, no rank). */
export function chainDepths(db: Db, projectId: number): Map<number, number> {
  const rows = db.prepare(
    `WITH RECURSIVE depth(g, d) AS (
       SELECT id, 1 FROM work_graph WHERE project_id = @pid
         AND id IN (SELECT from_graph_id FROM graph_link WHERE project_id = @pid) AND id NOT IN (SELECT to_graph_id FROM graph_link WHERE project_id = @pid)
       UNION ALL
       SELECT l.to_graph_id, depth.d + 1 FROM depth JOIN graph_link l ON l.from_graph_id = depth.g WHERE l.project_id = @pid AND depth.d < 100)
     SELECT g, MAX(d) AS d FROM depth GROUP BY g`,
  ).all({ pid: projectId }) as { g: number; d: number }[];
  return new Map(rows.map((r) => [r.g, r.d]));
}

/** The last 10 touches of the passage a Reading reference points at (the hover log, ): when, who, which verb, and whether it passed; newest first. Other addresses have none. */
export function readTrace(db: Db, projectId: number, address: string): { at: string; peer: string | null; verb: string; ok: boolean }[] {
  const m = /^qr:(.+)~([^~]+)$/.exec(address);
  if (!m) return [];
  return (db.prepare("SELECT at, peer, verb, ok FROM obs_read WHERE project_id = ? AND doc = ? AND uuid = ? ORDER BY id DESC LIMIT 10").all(projectId, m[1], m[2]) as { at: string; peer: string | null; verb: string; ok: number }[]).map((r) => ({ at: r.at, peer: r.peer, verb: r.verb, ok: r.ok === 1 }));
}

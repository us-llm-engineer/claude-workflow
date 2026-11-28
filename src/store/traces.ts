// What the page shows about the action traces of one Work item: the pinned traces, the newest logs with the state each trace had in them, and a page of all its traces.
import type { Db } from "../db/database.js";
import { UserError } from "../util/errors.js";

export const TRACE_STATES = ["doing", "clear", "pursuit", "confusing", "done", "discarded"] as const;
export type TraceState = (typeof TRACE_STATES)[number];
export interface TraceRow { id: number; label: string; state: TraceState; pinned: boolean; created_at: string; updated_at: string; logs: number }
export interface TraceData {
  node: { id: number; key: string; title: string };
  live: boolean; last_log_at: string | null;
  pinned: TraceRow[];
  logs: { id: number; seq: number; summary: string; created_at: string; entries: { trace: number; label: string; state: TraceState }[] }[];
  traces: { items: TraceRow[]; total: number; page: number; pages: number; page_size: number };
}
/** A node is live while its newest log is younger than this (the page shows a pulsing LIVE flag; older shows IDLE). */
export const LIVE_WINDOW_MS = 10 * 60_000;
export const MAX_PAGE_SIZE = 50;
const RECENT_LOGS = 20;

const toRow = (r: Record<string, unknown>): TraceRow => ({ id: r.id as number, label: r.label as string, state: r.state as TraceState, pinned: r.pinned === 1, created_at: r.created_at as string, updated_at: r.updated_at as string, logs: r.logs as number });

export function readTraces(db: Db, projectId: number, nodeId: number, page = 1, pageSize = 15, now = Date.now()): TraceData {
  const node = db.prepare("SELECT id, key, title FROM work_node WHERE project_id = ? AND id = ?").get(projectId, nodeId) as TraceData["node"] | undefined;
  if (!node) throw new UserError("no such node in this project");
  const size = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(pageSize) || 15));
  const SEL = "SELECT t.id, t.label, t.state, t.pinned, t.created_at, t.updated_at, (SELECT COUNT(*) FROM action_trace_log_entry e WHERE e.trace_id = t.id) AS logs FROM action_trace t";
  const pinned = (db.prepare(`${SEL} WHERE t.node_id = ? AND t.pinned = 1 AND t.state NOT IN ('done', 'discarded') ORDER BY t.updated_at DESC, t.id DESC`).all(nodeId) as Record<string, unknown>[]).map(toRow);
  const total = (db.prepare("SELECT COUNT(*) AS n FROM action_trace WHERE node_id = ?").get(nodeId) as { n: number }).n;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.max(1, Math.min(pages, Math.floor(page) || 1));
  const items = (db.prepare(`${SEL} WHERE t.node_id = ? ORDER BY t.id DESC LIMIT ? OFFSET ?`).all(nodeId, size, (p - 1) * size) as Record<string, unknown>[]).map(toRow);
  const logs = (db.prepare("SELECT id, seq, summary, created_at FROM action_trace_log WHERE node_id = ? ORDER BY seq DESC LIMIT ?").all(nodeId, RECENT_LOGS) as { id: number; seq: number; summary: string; created_at: string }[]).map((l) => ({
    ...l,
    entries: db.prepare("SELECT e.trace_id AS trace, t.label, e.state FROM action_trace_log_entry e JOIN action_trace t ON t.id = e.trace_id WHERE e.log_id = ? ORDER BY e.trace_id DESC").all(l.id) as { trace: number; label: string; state: TraceState }[],
  }));
  const last = logs[0]?.created_at ?? null;
  return { node, live: last !== null && now - Date.parse(last) < LIVE_WINDOW_MS, last_log_at: last, pinned, logs, traces: { items, total, page: p, pages, page_size: size } };
}

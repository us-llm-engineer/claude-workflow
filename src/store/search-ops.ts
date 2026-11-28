// Graph and decision search through Tantivy.
// The SQL in Store.searchGraph / searchDecisions with an empty key word lists every row and applies the filters (status, kind).
// Those rows are ranked by Tantivy, and the page is cut after ranking. An empty key word keeps the old listing order.
import path from "node:path";
import type { Store } from "./store.js";
import { rankRows } from "../search/shared.js";

const CANDIDATES = 5000;

/** engine: "tantivy" when the index answered, "sql-fallback" when Tantivy is down, "sql" for a plain listing with no key word. */
export interface RankedPage<T> { page: number; results: T[]; has_more: boolean; engine: "tantivy" | "sql-fallback" | "sql" }

function cut<T>(rows: T[], page: number, pageSize: number): { results: T[]; has_more: boolean } {
  const from = Math.max(0, page - 1) * pageSize;
  const slice = rows.slice(from, from + pageSize + 1);
  return { results: slice.slice(0, pageSize), has_more: slice.length > pageSize };
}

type GraphRow = { id: string; kind: string; name: string; title: string; parent: string; state: string };

export async function searchGraphRanked(s: Store, keyWord: string | undefined, page: number, pageSize = 20, status?: "open" | "done", kind?: string): Promise<RankedPage<GraphRow>> {
  const all = (s.searchGraph("", 1, CANDIDATES, status, kind) as { results: GraphRow[] }).results;
  const q = (keyWord ?? "").trim();
  if (!q) return { page, engine: "sql", ...cut(all, page, pageSize) };
  const ranked = await rankRows<GraphRow>({
    dir: path.join(s.dir, "search-index", "graph"), q, rows: all, limit: CANDIDATES,
    fields: (r) => ({ term: r.name ?? "", what: r.title ?? "", why: r.state ?? "", examples: r.parent ?? "", tags: r.kind ?? "" }),
  });
  return { page, engine: ranked.engine, ...cut(ranked.rows, page, pageSize) };
}

type DecisionRow = { id: string; kind: string; name: string; state: string; text: string; why: string };

export async function searchDecisionsRanked(s: Store, keyWord: string | undefined, page: number, pageSize = 20): Promise<RankedPage<DecisionRow>> {
  const all = (s.searchDecisions("", 1, CANDIDATES) as { results: DecisionRow[] }).results;
  const q = (keyWord ?? "").trim();
  if (!q) return { page, engine: "sql", ...cut(all, page, pageSize) };
  const ranked = await rankRows<DecisionRow>({
    dir: path.join(s.dir, "search-index", "decision"), q, rows: all, limit: CANDIDATES,
    fields: (r) => ({ term: r.name ?? "", what: r.text ?? "", why: r.why ?? "", examples: r.state ?? "", tags: r.kind ?? "" }),
  });
  return { page, engine: ranked.engine, ...cut(ranked.rows, page, pageSize) };
}

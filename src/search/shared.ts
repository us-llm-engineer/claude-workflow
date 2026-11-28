// The one search service of this server process, and the helper every search box uses (Tantivy under the find box,
// the graph, decision and trace searches, as under the Definitions box).
// An index is rebuilt only when the rows it holds change: each search fingerprints its rows and marks the index dirty when the fingerprint moved.
// Searches on one index run one after another, so an index is never switched while a search reads it. When the engine is down the
// search falls back to a plain substring match over the same rows, so the box always answers.
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SearchService, type IndexDoc } from "./service.js";
import { fts5Rank } from "./fts5-fallback.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKER = path.join(ROOT, "bin", "search-worker.mjs");

let shared: SearchService | null = null;
/** The process-wide search service (its child process starts on first use). */
export function sharedSearch(): SearchService {
  if (!shared) shared = new SearchService(WORKER);
  return shared;
}

/** The five indexed fields. Callers map their row onto them; every field is searched alike. */
export interface SearchFields { term: string; what: string; why: string; examples: string; tags: string }

export interface Ranked<T> { rows: T[]; engine: "tantivy" | "sql-fallback" }

const fingerprints = new Map<string, string>();
const queues = new Map<string, Promise<unknown>>();

/** Lower-cased words of the query, split on whitespace (the fallback's notion of a word). */
function fallbackWords(q: string): string[] {
  return q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
}

/** Ranks `rows` against `q` with Tantivy, in the index at `dir`. Returns the matching rows, best first. */
export function rankRows<T>(opts: { dir: string; q: string; rows: T[]; fields: (r: T) => SearchFields; limit?: number }): Promise<Ranked<T>> {
  const prev = queues.get(opts.dir) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => doRank(opts));
  queues.set(opts.dir, run);
  return run;
}

async function doRank<T>(opts: { dir: string; q: string; rows: T[]; fields: (r: T) => SearchFields; limit?: number }): Promise<Ranked<T>> {
  const { dir, q, rows, fields } = opts;
  const docs = rows.map((r, i) => ({ id: i + 1, ...fields(r) })) as unknown as IndexDoc[];
  const fp = crypto.createHash("sha1").update(JSON.stringify(docs)).digest("hex");
  const svc = sharedSearch();
  if (fingerprints.get(dir) !== fp) {
    fingerprints.set(dir, fp);
    svc.markDirty(dir);
  }
  const words = fallbackWords(q);
  const substringIds = (): number[] => rows
    .map((r, i) => ({ i, text: Object.values(fields(r)).join(" ").toLowerCase() }))
    .filter((x) => words.every((w) => x.text.includes(w)))
    .map((x) => x.i + 1);
  // FTS5 answers first (word-prefix match, bm25 order); when it cannot (no FTS5, a query it refuses) the plain substring match above answers.
  const fallbackIds = (): number[] => fts5Rank(rows.map((r) => fields(r)), q) ?? substringIds();
  const limit = Math.min(Math.max(opts.limit ?? rows.length, 1), 5000);
  const found = await svc.search(dir, dir, q, limit, () => docs, fallbackIds);
  const byId = new Map(rows.map((r, i) => [i + 1, r]));
  const out: T[] = [];
  for (const id of found.ids) { const r = byId.get(id); if (r !== undefined) out.push(r); }
  return { rows: out, engine: found.engine };
}

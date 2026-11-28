// FTS5 fallback for the Tantivy search. It has the shape of the existing substring fallback in shared.ts: the rows' five fields
// go in, the 1-based row ids come out, best first. An in-memory SQLite FTS5 table is built for the one search and dropped with it.
// It never throws: a missing FTS5 module or a query the parser refuses returns null, and the caller falls back to the plain substring match.
import Database from "better-sqlite3";
import type { SearchFields } from "./shared.js";

/** Words of the query as FTS5 phrase terms: each word quoted (operators, minus signs and NEAR become plain text) and a prefix match, joined by AND. */
export function ftsQuery(q: string): string | null {
  const words = q.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean).slice(0, 12);   // split where FTS5's own tokenizer splits, so "NEAR(c)" is two words and "read-gate" finds "Read gate"
  return words.length ? words.map((w) => `"${w}"*`).join(" AND ") : null;
}

/** Ids (1-based positions in `fields`) that match every word of `q`, best bm25 first (term weighted highest), ties in row order. null: FTS5 could not answer. */
export function fts5Rank(fields: SearchFields[], q: string): number[] | null {
  const match = ftsQuery(q);
  if (match === null) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(":memory:");
    db.exec("CREATE VIRTUAL TABLE d USING fts5(term, what, why, examples, tags, tokenize = 'unicode61 remove_diacritics 2')");
    const ins = db.prepare("INSERT INTO d(rowid, term, what, why, examples, tags) VALUES (?, ?, ?, ?, ?, ?)");
    db.transaction(() => { fields.forEach((f, i) => ins.run(i + 1, f.term, f.what, f.why, f.examples, f.tags)); })();
    const rows = db.prepare("SELECT rowid AS id FROM d WHERE d MATCH ? ORDER BY bm25(d, 10.0, 3.0, 2.0, 1.0, 2.0), rowid").all(match) as { id: number }[];
    return rows.map((r) => r.id);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
}

// Deletes rows together with everything that refers to them (found through the foreign keys), children before parents. The store uses it for every delete the Human or an agent asks for,
// and the migration runner uses it to drop what a new schema rule cannot keep (migration 076: a graph over the five-layer cap).
import type { Db } from "./database.js";
import { UserError } from "../util/errors.js";

type Child = { child: string; cols: [string, string][] };
const maps = new WeakMap<Db, Map<string, Child[]>>();

function childMap(db: Db): Map<string, Child[]> {
  const cached = maps.get(db); if (cached) return cached;
  const map = new Map<string, Child[]>();
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'search_index%'").all() as { name: string }[]) {
    const fks = db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as { id: number; table: string; from: string; to: string | null }[];
    for (const g of new Set(fks.map((f) => f.id))) {
      const part = fks.filter((f) => f.id === g);
      const parent = part[0]!.table;
      if (parent === "project") continue;
      const list = map.get(parent) ?? [];
      list.push({ child: t.name, cols: part.map((f) => [f.from, f.to ?? "id"] as [string, string]) });
      map.set(parent, list);
    }
  }
  maps.set(db, map);
  return map;
}

function deleteDeep(db: Db, table: string, rowids: number[], seen: Map<string, Set<number>>): void {
  const mine = seen.get(table) ?? new Set<number>();
  seen.set(table, mine);
  const fresh = rowids.filter((r) => !mine.has(r));
  if (fresh.length === 0) return;
  fresh.forEach((r) => mine.add(r));
  const marks = fresh.map(() => "?").join(",");
  for (const { child, cols } of childMap(db).get(table) ?? []) {
    const cond = cols.map(([from, to]) => `"${child}"."${from}" = (SELECT "${to}" FROM "${table}" WHERE rowid = p.rowid)`).join(" AND ");
    const kids = db.prepare(`SELECT "${child}".rowid AS r FROM "${child}", "${table}" p WHERE p.rowid IN (${marks}) AND ${cond}`).all(...fresh) as { r: number }[];
    deleteDeep(db, child, kids.map((k) => k.r), seen);
  }
}

function deleteSeen(db: Db, seen: Map<string, Set<number>>): void {
  // children before parents: repeat until every table's delete passes the foreign keys
  let pending = [...seen.entries()].filter(([, ids]) => ids.size > 0);
  for (let pass = 0; pass < pending.length + 3 && pending.length > 0; pass++) {
    const next: typeof pending = [];
    for (const [table, ids] of pending) {
      const list = [...ids];
      try {
        for (let i = 0; i < list.length; i += 500) db.prepare(`DELETE FROM "${table}" WHERE rowid IN (${list.slice(i, i + 500).map(() => "?").join(",")})`).run(...list.slice(i, i + 500));
      } catch (e) {
        if (!/FOREIGN KEY/i.test((e as Error).message)) throw e;
        next.push([table, ids]);
      }
    }
    if (next.length === pending.length) throw new UserError("could not delete: something still refers to this record");
    pending = next;
  }
}

/** The caller has set purge_mode.on = 1 (the append-only guards step aside) and runs this inside its own transaction. */
export function purgeRows(db: Db, table: string, rowids: number[]): void {
  const seen = new Map<string, Set<number>>();
  deleteDeep(db, table, rowids, seen);
  deleteSeen(db, seen);
}

/** Migration 076: drops every graph that spans more than five layers in one loop, with what hangs on it. Returns the graphs dropped (id and key) so the caller can say so. */
export function dropGraphsOverFiveLayers(db: Db): { id: number; key: string }[] {
  const over = db.prepare("SELECT DISTINCT g.id AS id, g.key AS key FROM lab_loop_layer_count c JOIN work_graph g ON g.id = c.graph_id WHERE c.layers > 5").all() as { id: number; key: string }[];
  if (over.length === 0) return [];
  db.prepare('UPDATE purge_mode SET "on" = 1').run();
  try {
    for (const g of over) {
      const nodes = (db.prepare("SELECT id FROM work_node WHERE graph_id = ?").all(g.id) as { id: number }[]).map((r) => r.id);
      for (const id of nodes) db.prepare("DELETE FROM search_index WHERE kind = 'node' AND ref_id = ?").run(String(id));
      purgeRows(db, "work_graph", [g.id]);
    }
    // decisions that no longer touch any work node go too (the same rule the store applies after a delete)
    const orphans = (db.prepare("SELECT d.id FROM decision d WHERE NOT EXISTS (SELECT 1 FROM decision_scope s WHERE s.decision_id = d.id)").all() as { id: number }[]).map((r) => r.id);
    for (const id of orphans) db.prepare("DELETE FROM search_index WHERE kind = 'decision' AND ref_id = ?").run(String(id));
    if (orphans.length) purgeRows(db, "decision", orphans);
  } finally { db.prepare('UPDATE purge_mode SET "on" = 0').run(); }
  return over;
}

/** Migration 077: a Reading reference belongs to an atomic task. Those on a node that has no task have no owner; they are dropped before the table is rebuilt. Returns how many. */
export function dropReadingsWithoutTask(db: Db): number {
  return db.prepare("DELETE FROM lab_reading WHERE NOT EXISTS (SELECT 1 FROM checklist_item c WHERE c.node_id = lab_reading.node_id)").run().changes;
}

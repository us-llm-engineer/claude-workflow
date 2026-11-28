// Opens one project database and brings it to the latest schema. Core migrations are numbered files
// in migrations/ and tracked by PRAGMA user_version.
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { UserError } from "../util/errors.js";
import { dropGraphsOverFiveLayers, dropReadingsWithoutTask } from "./purge.js";

export type Db = Database.Database;

// cloud agents in GCP never touch a workflow database. Returns why this process is such an agent, or null.
// the codebase must deploy anywhere, so the rule is about the AGENT SESSION, never about the machine: the host's hardware vendor (a Google Compute Engine
// VM running CI, or a container on one) is not a reason to refuse, and the check no longer reads /sys at all.
export function cloudAgentReason(file: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const marker = Object.keys(env).find((k) => k.startsWith("CGCP_"));
  if (marker) return `the environment carries ${marker}, so this is a session-host cloud session`;
  if (path.resolve(file).startsWith("/mnt/cgcp/")) return "the database sits on the session-host VM disk";
  return null;
}

export function openDatabase(file: string): Db {
  const cloud = cloudAgentReason(file);
  if (cloud) throw new UserError(`refused: cloud agents in GCP never touch the workflow database (${cloud})`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  return db;
}

function numberedFiles(dir: string): { n: number; name: string; full: string }[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => ({ n: Number(name.slice(0, 3)), name, full: path.join(dir, name) }));
}

/** The highest migration this build knows (0 when its folder has none). */
export function lastMigration(migrationsDir: string): number {
  return numberedFiles(migrationsDir).reduce((max, m) => Math.max(max, m.n), 0);
}

/** Zero-downtime rule: a build never works on a database newer than it knows, so a rollback cannot corrupt data a newer build shaped. Read first, before any statement is prepared;
 *  a migration only ever counts up, so a version above the last file means a newer build wrote it. It does not protect an old process that is already running (the next statement of that process meets the new schema). */
export function refuseNewerDatabase(db: Db, migrationsDir: string): void {
  const current = db.pragma("user_version", { simple: true }) as number, known = lastMigration(migrationsDir);
  if (current > known) throw new UserError(`refused: this database is at schema version ${current} but this build knows up to ${known}. Why: a newer build changed it, and an older build must not work on it. What to do: run the newer build (current release), or roll the database back from its pre-migration backup with every process stopped.`);
}

/** options.atomic (the deploy step): every pending migration in ONE write transaction, so a failure leaves the database exactly as it was. Without it (the open path) each migration is its own transaction, as before. */
export function migrateCore(db: Db, migrationsDir: string, options: { atomic?: boolean } = {}): number {
  refuseNewerDatabase(db, migrationsDir);
  const current = db.pragma("user_version", { simple: true }) as number;
  if (options.atomic) return migrateAtomic(db, migrationsDir, current);
  let applied = 0;
  for (const m of numberedFiles(migrationsDir)) {
    if (m.n <= current) continue;
    const sql = fs.readFileSync(m.full, "utf8");
    try {
      db.exec("BEGIN IMMEDIATE;");
      // 076: a graph already over the five-layer cap cannot stay in the database; it is dropped, with what hangs on it, before the rule becomes a constraint
      if (m.n === 76) for (const g of dropGraphsOverFiveLayers(db)) process.stderr.write(`migration 076: dropped graph "${g.key}" (id ${g.id}): it spanned more than 5 layers in one loop\n`);
      // 077: a Reading reference belongs to an atomic task; one on a node that has no task has no owner and is dropped
      if (m.n === 77) { const n = dropReadingsWithoutTask(db); if (n) process.stderr.write(`migration 077: dropped ${n} Reading reference${n === 1 ? "" : "s"} on Work items that have no atomic task (a reference belongs to a task)\n`); }
      db.exec(sql + `\nPRAGMA user_version = ${m.n};\nCOMMIT;`);
    } catch (err) {
      if (db.inTransaction) db.exec("ROLLBACK;");
      throw new UserError(`migration ${m.name} failed: ${(err as Error).message}`);
    }
    applied++;
  }
  return applied;
}

function migrateAtomic(db: Db, migrationsDir: string, current: number): number {
  const pending = numberedFiles(migrationsDir).filter((m) => m.n > current);
  if (!pending.length) return 0;
  let at = "";
  try {
    db.exec("BEGIN IMMEDIATE;");
    for (const m of pending) {
      at = m.name;
      if (m.n === 76) for (const g of dropGraphsOverFiveLayers(db)) process.stderr.write(`migration 076: dropped graph "${g.key}" (id ${g.id}): it spanned more than 5 layers in one loop\n`);
      if (m.n === 77) { const n = dropReadingsWithoutTask(db); if (n) process.stderr.write(`migration 077: dropped ${n} Reading reference${n === 1 ? "" : "s"} on Work items that have no atomic task (a reference belongs to a task)\n`); }
      db.exec(fs.readFileSync(m.full, "utf8") + `\nPRAGMA user_version = ${m.n};`);
    }
    db.exec("COMMIT;");
  } catch (err) {
    if (db.inTransaction) db.exec("ROLLBACK;");
    throw new UserError(`migration ${at} failed, nothing was applied: ${(err as Error).message}`);
  }
  return pending.length;
}


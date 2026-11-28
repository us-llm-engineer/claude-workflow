// Test helpers. Each test works in its own folder under data/ inside this server, removed afterwards.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { SERVER_ROOT, MIGRATIONS_DIR } from "./paths.js";
import { openDatabase, migrateCore, type Db } from "./db/database.js";
import { Registry } from "./registry.js";
import { ProjectHub } from "./project.js";
import { Store } from "./store/store.js";

const ROOT = path.join(SERVER_ROOT, "data", "test-runs");

export interface Fixture {
  dir: string;
  db: Db;
  store: Store;
  hub: ProjectHub;
  cleanup: () => void;
}

let counter = 0;
export function tempDir(label: string): string {
  counter++;
  const dir = path.join(ROOT, `${label}-${process.pid}-${counter}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// A bare project database (no rows except the project), opened with the migrations applied.
export const TEST_ID = "00000000-0000-4000-8000-000000000001";
// An in-memory database with every migration applied (no rows): migrated once per process, serialised, and each test gets its own copy of the bytes.
let memTemplate: Buffer | null = null;
export function migratedMemoryDb(): Database.Database {
  if (!memTemplate) { const t = new Database(":memory:"); t.pragma("foreign_keys = ON"); migrateCore(t as never, MIGRATIONS_DIR); memTemplate = t.serialize(); t.close(); }
  const d = new Database(Buffer.from(memTemplate)); d.pragma("foreign_keys = ON"); return d;
}

// Migrating the same schema for every test cost about 250 ms of CPU each (about 800 tests): the migrated database is built ONCE per worker process and copied for each test.
let template: string | null = null;
function templateDb(): string {
  if (template && fs.existsSync(template)) return template;
  const dir = tempDir("template");
  const hub = new ProjectHub(new Registry(path.join(dir, "registry.json")), MIGRATIONS_DIR);
  hub.register({ name: "Test project", dir, id: TEST_ID, allowNoCreator: true });
  hub.close();   // the last connection closes: the WAL is folded into the one file that gets copied
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(path.join(dir, "project.db" + suffix), { force: true });
  process.once("exit", () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ } });
  return (template = path.join(dir, "project.db"));
}

export function freshProject(label: string, opts?: { strict?: boolean }): Fixture {   // not strict by default: legacy fixtures insert edges by raw SQL; the edge-gate tests ask for { strict: true }
  const dir = tempDir(label);
  const registry = new Registry(path.join(dir, "registry.json"));
  const hub = new ProjectHub(registry, MIGRATIONS_DIR);
  let opened: ReturnType<ProjectHub["open"]>;
  try {
    fs.copyFileSync(templateDb(), path.join(dir, "project.db"));
    registry.add({ id: TEST_ID, alias: "test-project-00000000", dir } as never);
    opened = hub.open(TEST_ID);
  } catch {
    // The template could not be used: fall back to the slow, always-correct way.
    try { hub.close(); registry.remove(TEST_ID); } catch { /* it was never registered */ }
    for (const f of ["project.db", "project.db-wal", "project.db-shm"]) fs.rmSync(path.join(dir, f), { force: true });
    opened = hub.register({ name: "Test project", dir, id: TEST_ID, allowNoCreator: true });
  }
  if (!opts?.strict) opened.db.prepare("UPDATE project SET strict_edges = 0").run();
  return {
    dir,
    db: opened.db,
    store: opened.store,
    hub,
    cleanup: () => {
      hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Migration 099: a Work item needs at least one atomic task before it can be active or done. Gives each named node one open task, for tests whose subject is something other than tasks. */
export function withTask(store: Store, ...keys: string[]): void { for (const k of keys) store.upsertChecklistItem(k, "t", "the one atomic task"); }

/** Migration 101: a task is ticked only while its node has at least half as many Reading references as tasks, and none of the task's own is unread. Adds one already-read reference to the task (a test whose subject is not readings). */
export function withReading(db: Db, nodeKey: string, itemKey: string): void {
  const r = db.prepare("INSERT INTO lab_reading (project_id, checklist_item_id, node_id, address, title, added_by, read_at, read_by) SELECT n.project_id, c.id, n.id, 'qr:test:doc~' || lower(hex(randomblob(6))), 'a test reading', 'test', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'test' FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE n.key = ? AND c.key = ?").run(nodeKey, itemKey);
  if (r.changes !== 1) throw new Error(`withReading: no task ${itemKey} on node ${nodeKey}`);
}

export function rawDb(label: string): { dir: string; db: Db; cleanup: () => void } {
  const dir = tempDir(label);
  fs.copyFileSync(templateDb(), path.join(dir, "raw.db"));   // the migrated template, with the template's project row removed below
  const db = openDatabase(path.join(dir, "raw.db"));
  db.exec("PRAGMA foreign_keys = OFF; DELETE FROM project; PRAGMA foreign_keys = ON;");   // rawDb is a database with no rows at all
  migrateCore(db, MIGRATIONS_DIR);
  return { dir, db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

// A throwaway git repo with two commits, for code-section tests.
export function makeRepo(dir: string): { repo: string; first: string; second: string } {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  const git = (args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
  git(["init", "-q"]);
  fs.writeFileSync(path.join(repo, "src", "assign.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
  fs.writeFileSync(path.join(repo, ".env.local"), "TOKEN=not-real\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "first"]);
  const first = git(["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(repo, "src", "assign.ts"), "export const a = 1;\nexport const b = 22;\nexport const c = 3;\nexport const d = 4;\n");
  git(["commit", "-qam", "second"]);
  const second = git(["rev-parse", "HEAD"]);
  return { repo, first, second };
}


/** The nodes and edges of a three-level graph for upsert_graph: spread it into the call, `{ name, title, ...DEEP(name) }`. Its node names are `<prefix>-1`, `<prefix>-2`, `<prefix>-3`. */
export const DEEP = (prefix: string) => ({ nodes: [1, 2, 3].map((i) => ({ name: `${prefix}-${i}`, title: `${prefix} ${i}` })), edges: [{ from: `${prefix}-1`, to: `${prefix}-2` }, { from: `${prefix}-2`, to: `${prefix}-3` }] });

/** Worker permissions for tests: a permission folder owned by THIS test's uid, swapped in in-process (production trusts only root's /etc/claude-worker-perm.d).
 *  grant() writes the file the human's Relay grant would write; revoke() removes it. Call restore() in afterEach. */
export async function workerPermissionFixture(): Promise<{ dir: string; grant: (projectUuid: string, session: string, cls: string) => void; revoke: (projectUuid: string, session: string, cls: string) => void; restore: () => void }> {
  const wp = await import("./store/worker-permissions.js");
  const dir = tempDir("worker-perm"); fs.chmodSync(dir, 0o755);
  const back = wp.setPermissionSourceForTests(dir, process.getuid ? process.getuid() : 0);
  return {
    dir,
    grant: (p, s, c) => { const f = wp.permissionFile(p, s, c); fs.writeFileSync(f, JSON.stringify({ project: p, session: s, class: c })); fs.chmodSync(f, 0o644); },
    revoke: (p, s, c) => fs.rmSync(wp.permissionFile(p, s, c), { force: true }),
    restore: () => { back(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

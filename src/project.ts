// Opens registered projects once per process. Used by the HTTP server and the MCP server alike.
import { migrateCore, openDatabase, type Db } from "./db/database.js";
import { MIGRATIONS_DIR } from "./paths.js";
import { Registry } from "./registry.js";
import { Store } from "./store/store.js";
import { UserError } from "./util/errors.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CommStore } from "./store/comm.js";
import { listSubscriptions } from "./store/qr-systems.js";

export interface OpenedProject {
  id: string;
  dir: string;
  db: Db;
  store: Store;
}

export class ProjectHub {
  private cache = new Map<string, OpenedProject>();
  /** Who may message whom: one rule file next to the registry, read offline by the hooks. */
  readonly comm: CommStore;

  constructor(readonly registry: Registry, readonly migrationsDir = MIGRATIONS_DIR) { this.comm = new CommStore(path.join(path.dirname(registry.file), "comm-rules.json")); }

  /** Keeps the Creator of every project in the rule file in step with the registry. Returns the project's entry. */
  syncComm(ref: string): void {
    const p = this.registry.list().find((x) => x.alias === ref || x.id === ref);
    if (!p) return;
    const c = p.creator;
    const cur = this.comm.forProject(p.id);
    if (!cur || cur.alias !== p.alias || cur.creator?.session_id !== (c?.session_id ?? null) || cur.creator?.name !== (c?.name ?? null)) this.comm.setCreator(p.id, p.alias, c ? { session_id: c.session_id, name: c.name ?? null } : null);
  }

  /** ref is the project's alias, or its id. */
  open(ref: string): OpenedProject {
    const resolved = this.registry.get(ref);
    const id = resolved.id;
    const hit = this.cache.get(id);
    if (hit) return hit;
    const db = openDatabase(resolved.dbPath);
    migrateCore(db, this.migrationsDir);
    const store = new Store(db, resolved.dir);
    if (store.uuid !== id) throw new UserError(`database at ${resolved.dbPath} belongs to project ${store.uuid}, not ${id}`);
    const opened = { id, dir: resolved.dir, db, store };
    this.cache.set(id, opened);
    return opened;
  }

  // Creates the project database and its project row, and registers a fresh UUID. Refuses to overwrite an existing database.
  register(input: { name: string; dir: string; db?: string; id?: string; alias?: string; creator?: { session_id: string; name?: string }; allowNoCreator?: boolean }): OpenedProject {
    // A project always has a Creator. Only throwaway fixtures and seeds say otherwise, on purpose.
    if (!input.creator && !input.allowNoCreator) throw new UserError("a project needs a Creator: register it from the Creator's session (create_project records the session), or pass allowNoCreator for a throwaway fixture");
    if (!fs.existsSync(input.dir) || !fs.statSync(input.dir).isDirectory()) {
      throw new UserError(`folder ${input.dir} does not exist`);
    }
    const id = input.id ?? crypto.randomUUID();
    const dbPath = input.db ?? `${input.dir}/project.db`;
    if (fs.existsSync(dbPath)) throw new UserError(`database ${dbPath} already exists; it is registered and will be opened`);
    // Without an alias (seeds, tests) one is made from the title plus the id's first block, so it is unique.
    const alias = input.alias ?? ((input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project") + "-" + id.slice(0, 8));
    this.registry.add({ id, alias, dir: input.dir, db: input.db, creator: input.creator ? { session_id: input.creator.session_id, name: input.creator.name, since: new Date().toISOString() } : undefined });
    const resolved = this.registry.get(id);
    let db: ReturnType<typeof openDatabase> | undefined;
    try {
      db = openDatabase(resolved.dbPath);
      migrateCore(db, this.migrationsDir);
      db.prepare("INSERT INTO project (slug, title, uuid) VALUES (?, ?, ?)").run(alias, input.name, id);
    } catch (err) {
      // A failure must not leave the alias taken by a project that does not exist.
      try { db?.close(); } catch { /* already closed */ }
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(resolved.dbPath + suffix, { force: true });
      this.registry.remove(id);
      throw err;
    }
    const store = new Store(db, resolved.dir);
    const opened = { id, dir: resolved.dir, db, store };
    this.cache.set(id, opened);
    if (input.creator) this.enrollCreator(id, alias, input.creator);
    return opened;
  }

  /** The Creator is written into the rule file at creation, as its Creator AND as its first local member. Without the member entry the
   * Creator's qr reads are not attributed and the Creator cannot message its own project. */
  private enrollCreator(id: string, alias: string, creator: { session_id: string; name?: string }): void {
    const name = creator.name ?? "creator";
    this.comm.setCreator(id, alias, { session_id: creator.session_id, name: creator.name ?? null });
    try { this.comm.invite(id, alias, { name, session_id: creator.session_id, location: "local", kind: "claude_code_local" }); }
    catch { /* already a member: the rule file keeps the entry it has */ }
  }

  /** Deletes a registered project. A consistent copy of its database goes to <registry folder>/deleted-projects/ first, so the delete can be undone by hand;
   *  then its registry entry, its rule-file entry, its git-gate branches and its subscriptions to systems of refs go, and its database files are removed. Its folder is removed only
   *  when it is empty and no other project and not the registry use it: a project may keep its database in a shared folder (the registry's own), and that folder is never touched. */
  deleteProject(ref: string, now = new Date()): { id: string; alias: string; backup: string; removed: string[]; subscriptions: number } {
    const e = this.registry.list().find((p) => p.alias === ref || p.id === ref);
    if (!e) throw new UserError(`no registered project "${ref}"`);
    const r = this.registry.get(e.id), regDir = path.dirname(this.registry.file);
    const outDir = path.join(regDir, "deleted-projects");
    fs.mkdirSync(outDir, { recursive: true });
    const backup = path.join(outDir, `${e.alias}-${e.id.slice(0, 8)}-${now.toISOString().replace(/[:.]/g, "-")}.db`);
    if (fs.existsSync(r.dbPath)) {
      const cached = this.cache.get(e.id)?.db, src = cached ?? openDatabase(r.dbPath);
      try { src.prepare("VACUUM INTO ?").run(backup); } finally { if (!cached) src.close(); }
    } else fs.writeFileSync(backup.replace(/\.db$/, ".missing"), `the database ${r.dbPath} did not exist at delete time\n`);
    const hit = this.cache.get(e.id);
    if (hit) { try { hit.db.close(); } catch { /* already closed */ } this.cache.delete(e.id); }
    this.registry.remove(e.id);
    this.comm.dropProject(e.id);
    let subscriptions = 0;
    for (const s of listSubscriptions().filter((x) => x.project_id === e.id)) { fs.rmSync(s.file, { force: true }); subscriptions++; }
    const removed: string[] = [];
    for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(r.dbPath + suffix)) { fs.rmSync(r.dbPath + suffix); removed.push(r.dbPath + suffix); }
    // Compared by REAL path: the live server reaches the registry through a release's data link (releases/<sha>/data -> ../../data), so text paths of one folder differ.
    const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    const shared = real(r.dir) === real(regDir) || this.registry.list().some((p) => real(p.dir) === real(r.dir));
    if (!shared && fs.existsSync(r.dir) && fs.readdirSync(r.dir).length === 0) { fs.rmdirSync(r.dir); removed.push(r.dir); }
    return { id: e.id, alias: e.alias, backup, removed, subscriptions };
  }

  close(): void {
    for (const p of this.cache.values()) p.db.close();
    this.cache.clear();
  }
}

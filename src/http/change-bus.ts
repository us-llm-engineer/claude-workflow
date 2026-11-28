// The change bus: one operating-system file watch per project database folder, so every write by ANY process (this server, the MCP servers, the hooks)
// wakes whoever subscribed. Nothing idles on a clock asking "did anything change?".
import fs from "node:fs";
import path from "node:path";
import type { ProjectHub } from "../project.js";

type Fn = () => void;

export class ChangeBus {
  private subs = new Map<string, Set<Fn>>();
  private watchers = new Map<string, fs.FSWatcher>();
  private pending = new Map<string, NodeJS.Timeout>();
  private registryWatcher: fs.FSWatcher | undefined;
  private registryFns = new Set<Fn>();

  constructor(private readonly hub: ProjectHub, private readonly debounceMs = 120) {}

  /** Watches the project's database folder (the db, its -wal and -shm). Idempotent. */
  watch(id: string): void {
    if (this.watchers.has(id)) return;
    let dbPath: string;
    try { dbPath = this.hub.registry.get(id).dbPath; } catch { return; }
    const dir = path.dirname(dbPath), base = path.basename(dbPath);
    try {
      // Only WRITES wake subscribers: the database file and its -wal. The -shm file changes on every READ in WAL mode, so watching it made a subscriber that queries the database wake itself (live run 2, finding F12: the drive timer's own reads re-armed it in a loop, the server grew to 650 MB in six minutes and every request took 1 to 7 s).
      const w = fs.watch(dir, (_e, name) => { const n = name ? String(name) : ""; if (n === base || n === `${base}-wal`) this.schedule(id); });
      w.on("error", () => { this.watchers.delete(id); });
      this.watchers.set(id, w);
    } catch { /* the folder is gone: the next registry change tries again */ }
  }

  /** Calls fn after every burst of writes to the project (coalesced by the debounce). Returns the unsubscribe. */
  on(id: string, fn: Fn): () => void {
    this.watch(id);
    let set = this.subs.get(id); if (!set) this.subs.set(id, (set = new Set()));
    set.add(fn);
    return () => { set!.delete(fn); };
  }

  /** Calls fn when the registry file changes (a project was added or removed). */
  onRegistry(fn: Fn): void {
    this.registryFns.add(fn);
    if (this.registryWatcher) return;
    const file = this.hub.registry.file, dir = path.dirname(file), base = path.basename(file);
    try { this.registryWatcher = fs.watch(dir, (_e, name) => { if (name && String(name) === base) for (const f of [...this.registryFns]) { try { f(); } catch { /* one subscriber failing must not stop the rest */ } } }); } catch { /* no registry folder yet */ }
  }

  /** Marks a project changed now (for writes this process knows about). */
  poke(id: string): void { this.schedule(id); }

  private schedule(id: string): void {
    clearTimeout(this.pending.get(id));
    const t = setTimeout(() => {
      this.pending.delete(id);
      for (const f of [...(this.subs.get(id) ?? [])]) { try { f(); } catch (e) { console.error(`[bus] ${id}: ${(e as Error).message}`); } }
    }, this.debounceMs);
    this.pending.set(id, t);
  }

  close(): void {
    for (const t of this.pending.values()) clearTimeout(t);
    for (const w of this.watchers.values()) w.close();
    this.registryWatcher?.close();
    this.pending.clear(); this.watchers.clear(); this.subs.clear();
  }
}

const buses = new WeakMap<ProjectHub, ChangeBus>();
/** One bus per hub, shared by the scheduler, the sender and the live-update stream. */
export function busFor(hub: ProjectHub): ChangeBus { let b = buses.get(hub); if (!b) buses.set(hub, (b = new ChangeBus(hub))); return b; }

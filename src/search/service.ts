// The search service. Tantivy runs in a child process (bin/search-worker.mjs)
// because its release profile aborts on panic. The server supervises the child: lazy start, restart with backoff, a call timeout that
// restarts a hung child, and a recorded state. While the child is down, search falls back to the SQL search, and the response says so.
// Each rebuild writes a new index generation and switches to it only when the build succeeded (no half-built index is ever read).
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type SearchState = "idle" | "starting" | "up" | "down";
export interface IndexDoc { id: number; term: string; what: string; why: string; examples: string; tags: string[] | string }
export interface SearchStatus { state: SearchState; restarts: number; last_error: string | null; since: string; worker: string }

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 16000, 30000];
const CALL_TIMEOUT_MS = 4000;

export class SearchService {
  child: ChildProcess | null = null;
  private state: SearchState = "idle";
  private restarts = 0;
  private lastError: string | null = null;
  private since = new Date().toISOString();
  private rid = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private retryTimer: NodeJS.Timeout | null = null;
  private dirty = new Set<string>();

  constructor(private readonly worker: string) {}

  status(): SearchStatus { return { state: this.state, restarts: this.restarts, last_error: this.lastError, since: this.since, worker: this.worker }; }

  /** A write to a project's definitions: its index is rebuilt before the next search. */
  markDirty(project: string): void { this.dirty.add(project); }

  private setState(s: SearchState, error?: string): void {
    this.state = s; this.since = new Date().toISOString();
    if (error) this.lastError = error;
  }

  private start(): void {
    if (this.child) return;
    this.setState("starting");
    const child = fork(this.worker, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    this.child = child;
    child.stderr?.on("data", (b: Buffer) => { this.lastError = b.toString().slice(0, 300); });
    child.on("message", (m: { rid: number; ok: boolean; [k: string]: unknown }) => {
      const p = this.pending.get(m.rid);
      if (!p) return;
      this.pending.delete(m.rid); clearTimeout(p.timer);
      if (m.ok) p.resolve(m); else p.reject(new Error(String(m.error ?? "search failed")));
    });
    child.on("exit", (code, signal) => {
      this.child = null;
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("search worker stopped")); this.pending.delete(id); }
      this.setState("down", `worker exited (code ${code ?? "none"}, signal ${signal ?? "none"})`);
      this.scheduleRestart();
    });
    this.call({ op: "ping" }).then(() => { this.setState("up"); this.restarts = 0; }, (e: Error) => { this.setState("down", e.message); this.kill(); this.scheduleRestart(); });
  }

  private scheduleRestart(): void {
    if (this.retryTimer) return;
    const delay = BACKOFF_MS[Math.min(this.restarts, BACKOFF_MS.length - 1)]!;
    this.restarts += 1;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.start(); }, delay);
    this.retryTimer.unref();
  }

  private kill(): void { try { this.child?.kill("SIGKILL"); } catch { /* already gone */ } }

  private call(msg: Record<string, unknown>): Promise<unknown> {
    const child = this.child;
    if (!child || !child.connected) return Promise.reject(new Error("search worker is not running"));
    const rid = ++this.rid;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error("search worker timed out"));
        this.kill();
      }, CALL_TIMEOUT_MS);
      this.pending.set(rid, { resolve, reject, timer });
      child.send({ ...msg, rid });
    });
  }

  /** Builds a new generation of the project's index from its definitions; switches only after the build succeeded. */
  private async rebuild(project: string, dir: string, docs: IndexDoc[]): Promise<void> {
    const gen = path.join(dir, `gen-${Date.now()}`);
    await this.call({ op: "build", dir: gen, docs });
    const pointer = path.join(dir, "active.json");
    fs.writeFileSync(pointer + ".tmp", JSON.stringify({ gen: path.basename(gen), docs: docs.length, built_at: new Date().toISOString() }));
    fs.renameSync(pointer + ".tmp", pointer);
    for (const old of fs.readdirSync(dir)) if (old.startsWith("gen-") && old !== path.basename(gen)) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
    this.dirty.delete(project);
  }

  /**
   * Searches a project. `docs` returns every definition (called only when a rebuild is needed). `fallback` is the SQL search, used when
   * Tantivy is not up. Returns the hit ids in score order and the engine that answered.
   */
  async search(project: string, indexDir: string, q: string, limit: number, docs: () => IndexDoc[], fallback: () => number[]): Promise<{ ids: number[]; engine: "tantivy" | "sql-fallback" }> {
    if (this.state === "idle") this.start();
    if (this.state !== "up") return { ids: fallback(), engine: "sql-fallback" };
    try {
      fs.mkdirSync(indexDir, { recursive: true });
      const pointer = path.join(indexDir, "active.json");
      if (this.dirty.has(project) || !fs.existsSync(pointer)) await this.rebuild(project, indexDir, docs());
      const gen = path.join(indexDir, (JSON.parse(fs.readFileSync(pointer, "utf8")) as { gen: string }).gen);
      const res = (await this.call({ op: "search", dir: gen, q, limit })) as { hits: { id: number; score: number }[] };
      return { ids: res.hits.map((h) => h.id), engine: "tantivy" };
    } catch (e) {
      this.setState("down", (e as Error).message);
      this.kill();
      return { ids: fallback(), engine: "sql-fallback" };
    }
  }
}

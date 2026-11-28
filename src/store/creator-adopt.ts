// Adopting a Creator. /clear starts a NEW session id inside the same Claude Code process, so a Creator that clears its conversation stops being the Creator and is treated as a Worker. The registry's comment and the skill promised "the Web UI offers adopting another session"; nothing did.
//  * Only the human, from the Web UI, may do this: there is no MCP tool, because a Worker that could adopt itself would end every authority rule.
//  * The session must be running now (read from the files Claude Code keeps), so a typo or a dead id cannot become the Creator.
//  * A refusal changes nothing. A success changes the registry entry, the rule file the hooks read, and writes one line to the system log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProjectHub } from "../project.js";
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { logSystem } from "./modes.js";
import { WORKER_HOOKS, installCreatorHooks, settingsFileFor, uninstallProjectHooks } from "./hooks-install.js";
import { SERVER_ROOT } from "../paths.js";

export interface LiveSession { session_id: string; name: string | null; pid: number; cwd: string }
export type SessionLister = () => LiveSession[];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Interactive Claude Code sessions that are running now: the session file of each live process (its id is rewritten on /clear). */
export function runningSessions(dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "sessions"), alive: (pid: number) => boolean = (pid) => fs.existsSync(`/proc/${pid}`)): LiveSession[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: LiveSession[] = [];
  for (const f of names) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { pid?: unknown; sessionId?: unknown; name?: unknown; cwd?: unknown; kind?: unknown };
      if (typeof j.pid !== "number" || typeof j.sessionId !== "string" || !UUID.test(j.sessionId) || (j.kind !== undefined && j.kind !== "interactive") || !alive(j.pid)) continue;
      out.push({ session_id: j.sessionId, name: typeof j.name === "string" && j.name ? j.name : null, pid: j.pid, cwd: typeof j.cwd === "string" ? j.cwd : "" });
    } catch { /* a half-written file: skip it, the next beat reads it again */ }
  }
  return out.sort((a, b) => (a.name ?? "~").localeCompare(b.name ?? "~") || a.pid - b.pid);
}

export function creatorView(hub: ProjectHub, alias: string, list: SessionLister): { creator: { session_id: string; name: string | null; since: string } | null; creator_running: boolean; sessions: LiveSession[] } {
  const c = hub.registry.creatorOf(alias), sessions = list();
  return { creator: c ? { session_id: c.session_id, name: c.name ?? null, since: c.since } : null, creator_running: !!c && sessions.some((s) => s.session_id === c.session_id), sessions };
}

export function adoptCreator(hub: ProjectHub, store: Store, alias: string, sessionId: string, list: SessionLister, serverRoot: string | null = SERVER_ROOT): { session_id: string; name: string | null; hooks: { added: string[]; present: string[]; error: string | null }; restart_needed: boolean } {
  if (!UUID.test(sessionId)) throw new UserError("that is not a session id (it looks like 5df57150-7058-4132-b82c-6c5845946f3b)");
  const hit = list().find((s) => s.session_id === sessionId);
  if (!hit) throw new UserError("that session is not running now, so it cannot become the Creator. Pick one from the list of running Claude Code sessions.");
  const before = hub.registry.creatorOf(alias);
  if (before?.session_id === sessionId) throw new UserError("that session is already the Creator of this project");
  hub.registry.setCreator(alias, { session_id: hit.session_id, ...(hit.name ? { name: hit.name } : {}) });
  hub.syncComm(alias);
  logSystem(store, "note", "human", `the Creator is now ${hit.name ?? hit.session_id.slice(0, 8)}`, `adopted from the Web UI; before: ${before ? `${before.name ?? "(unnamed)"} ${before.session_id.slice(0, 8)}` : "none"}; after: ${hit.session_id.slice(0, 8)} in ${hit.cwd}`);
  const inst = serverRoot ? installHooksForSession(hit.session_id, alias, serverRoot, list) : { added: [], present: [], error: "no folder to install into" as string | null, restart_needed: false };
  if (serverRoot) logSystem(store, "note", "human", `hooks for the Creator: ${inst.added.length} added, ${inst.present.length} already there`, inst.error ?? (inst.added.length ? "installed into the Creator's own settings, with a backup" : "no change needed"));
  return { session_id: hit.session_id, name: hit.name, hooks: { added: inst.added, present: inst.present, error: inst.error }, restart_needed: inst.restart_needed };
}

/** Install the Creator's hooks into the folder of a Claude Code session that runs on THIS machine. A session this machine cannot see (a Cloud Creator) keeps its hooks on its own VM; the answer says so and nothing is written. Claude Code loads hooks at start, so restart_needed is true when any were added. Never throws. */
export function installHooksForSession(sessionId: string, alias: string, serverRoot: string, list: SessionLister): { added: string[]; present: string[]; error: string | null; restart_needed: boolean } {
  const hit = list().find((x) => x.session_id === sessionId);
  if (!hit || !hit.cwd) return { added: [], present: [], error: "this session is not running on this machine (a Cloud Creator keeps its hooks on its own VM): install them there", restart_needed: false };
  const r = installCreatorHooks(settingsFileFor(hit.cwd), serverRoot, alias);
  return { added: r.added, present: r.present, error: r.error, restart_needed: r.added.length > 0 };
}

/** For a deleted project: removes the dead hooks from the settings of every listed session that runs on this machine (the Creator and the local members). A session that is not running keeps
 *  them until a later delete cleans its folder; the hooks never block, so a leftover only costs one ignored HTTP call per tool. Each folder is cleaned once. */
export function uninstallHooksForSessions(sessionIds: string[], dead: string | ((alias: string) => boolean), list: SessionLister): { folder: string; removed: string[]; error: string | null }[] {
  const live = list(), done = new Set<string>(), out: { folder: string; removed: string[]; error: string | null }[] = [];
  for (const id of sessionIds) {
    const hit = live.find((x) => x.session_id === id);
    if (!hit?.cwd || done.has(hit.cwd)) continue;
    done.add(hit.cwd);
    const r = uninstallProjectHooks(settingsFileFor(hit.cwd), dead);
    if (r.removed.length || r.error) out.push({ folder: hit.cwd, removed: r.removed, error: r.error });
  }
  return out;
}

/** The hooks of a Worker session (migration-free): written into its own folder's settings when it runs on this machine, when Work is delegated to it. A session that is not on this machine gets `cloud: true`: fetch the bundle (GET /api/projects/:slug/hook-bundle?role=worker). */
export function installHooksForWorker(sessionId: string, alias: string, serverRoot: string, list: SessionLister): { added: string[]; present: string[]; error: string | null; restart_needed: boolean; cloud: boolean } {
  const hit = list().find((x) => x.session_id === sessionId);
  if (!hit || !hit.cwd) return { added: [], present: [], error: null, restart_needed: false, cloud: true };
  const r = installCreatorHooks(settingsFileFor(hit.cwd), serverRoot, alias, WORKER_HOOKS);
  return { added: r.added, present: r.present, error: r.error, restart_needed: r.added.length > 0, cloud: false };
}

// One daemon, many projects: the session-host daemon and qr post observations to the project "auto" and the Workflow server
// decides which project each one belongs to. PURE: the daemon's own project list goes in, one project (or the reason there is none) comes out.
import { canonicalName } from "./comm.js";
import type { ProjectEntry } from "../registry.js";
import type { CommFile } from "./comm.js";

export interface Routed { project?: ProjectEntry; skipped?: string }

/** The project whose Creator is this session: its exact session id first (a rename never breaks it), else its name without the restart suffix. */
export function projectOfCreator(projects: ProjectEntry[], name?: string | null, id?: string | null): Routed {
  if (id) { const h = projects.find((p) => p.creator?.session_id === id); if (h) return { project: h }; }
  if (name) {
    const n = canonicalName(name).toLowerCase();
    const hits = projects.filter((p) => p.creator?.name && canonicalName(p.creator.name).toLowerCase() === n);
    if (hits.length === 1) return { project: hits[0] };
    if (hits.length > 1) return { skipped: `${name} is the Creator of more than one project (${hits.map((h) => h.alias).join(", ")}); name the project` };
  }
  return { skipped: `${name ?? id ?? "this session"} is the Creator of no project, so nothing was recorded` };
}

/** The project a coder is working for: the one that delegated to it last. `lastSend` returns the time of the project's latest delegation to the peer, or null. */
export function projectOfPeer(projects: ProjectEntry[], peer: string | null | undefined, lastSend: (p: ProjectEntry, peer: string) => string | null): Routed {
  if (!peer) return { skipped: "a read of a local session belongs to no coder" };
  let best: { p: ProjectEntry; at: string } | undefined;
  for (const p of projects) { const at = lastSend(p, peer); if (at && (!best || at > best.at)) best = { p, at }; }
  return best ? { project: best.p } : { skipped: `no project has delegated to ${peer}` };
}

/** The project of a delegation sent by a session that is not a Creator but rules the coder: the sender, by session id or name, is a member whose authority list holds the peer. */
export function projectOfAuthority(projects: ProjectEntry[], comm: CommFile, name?: string | null, id?: string | null, peer?: string | null): Routed {
  if (!peer || (!name && !id)) return { skipped: `${name ?? id ?? "this session"} is the Creator of no project, so nothing was recorded` };
  const peerN = canonicalName(peer).toLowerCase();
  for (const e of projects) {
    const p = comm.projects[e.id];
    if (!p?.authority?.length) continue;
    const m = p.members.find((x) => (id && x.session_id === id) || (!id && name && x.name.toLowerCase() === canonicalName(name).toLowerCase()));
    if (m && p.authority.some((a) => a.ruler.toLowerCase() === m.name.toLowerCase() && a.ruled.toLowerCase() === peerN)) return { project: e };
  }
  return { skipped: `${name ?? id} is the Creator of no project and rules no session named ${peer}, so nothing was recorded` };
}

/** The project and member a Claude Code session id belongs to: how a LOCAL coder's qr read is attributed, the counterpart of a cloud coder's work-hash.
 * A session in several projects goes to the one that delegated to it last (`delegated` says whether any did). */
export function projectOfSession(projects: ProjectEntry[], comm: CommFile, sessionId: string | null | undefined, lastSend: (p: ProjectEntry, peer: string) => string | null): Routed & { peer?: string; delegated?: boolean } {
  if (!sessionId || sessionId.length < 8 || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return { skipped: "no usable session id was given" };
  let best: { p: ProjectEntry; peer: string; at: string | null } | undefined;
  for (const p of projects) {
    const m = comm.projects[p.id]?.members.find((x) => x.session_id === sessionId);
    if (!m) continue;
    const at = lastSend(p, m.name);
    if (!best || (at !== null && (best.at === null || at > best.at))) best = { p, peer: m.name, at };
  }
  return best ? { project: best.p, peer: best.peer, delegated: best.at !== null } : { skipped: "this session is not a member of any project" };
}

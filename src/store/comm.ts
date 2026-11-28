// Communication between the sessions of a project: the Creator may message anyone and be messaged by anyone; every other session of the project
// (an "invited" session) may only message the Creator and be messaged by the Creator, unless the human opens a direction A -> B in the Web UI.
// The rules live in ONE file that the hooks read OFFLINE (no server at run time): comm-rules.json, written atomically by this store.
// Kept next to the registry, never inside a project database, so a copied database never carries permissions.
import fs from "node:fs";

export type MemberKind = "claude_code_local" | "claude_code_cloud" | "research_peer";
export interface Member { name: string; session_id: string | null; location: "local" | "cloud" | null; invited_at: string; legacy: boolean; kind?: MemberKind; science?: { project: string } }
/** A member's kind. Members saved before kinds existed take it from where they run. */
export const kindOf = (m: Pick<Member, "kind" | "location">): MemberKind | null => m.kind ?? (m.location === "cloud" ? "claude_code_cloud" : m.location === "local" ? "claude_code_local" : null);
export interface ProjectComm { alias: string; legacy_migrated?: boolean; creator: { session_id: string | null; name: string | null } | null; members: Member[]; allow: { from: string; to: string }[]; authority?: { ruler: string; ruled: string }[] }
export interface CommFile { version: 1; hook_installed_at: string | null; updated_at: string; projects: Record<string, ProjectComm> }

/** A restarted session shows as "name (3)": the role name is the part before it. */
/** A name as ListAgents shows it carries a restart suffix " (2)" and/or a short id " [1e0a74]" (live run 11: "dmmy [1e0a74]" matched no Creator, so a delegation was not recorded). Both are removed. */
export const canonicalName = (n: string): string => n.replace(/ \[[0-9a-f]{4,12}\]$/i, "").replace(/ \(\d+\)$/, "").trim();

/** The visibility rule the Stacks apply (see CommStore.visibility). */
export interface Visible { isCreator(name: string): boolean; coder(name: string): boolean; delegator(name: string): boolean; key: string }

export const emptyFile = (): CommFile => ({ version: 1, hook_installed_at: null, updated_at: new Date(0).toISOString(), projects: {} });

export interface Decision { allow: boolean; reason?: string; project?: string }

/** PURE and dependency-free (the hooks and the session-host daemon carry the same rule; comm-cases.json holds the shared test vectors).
 *  fromId is the sending session's id (a hook knows it), toRef the recipient as typed (a name, a name with (N), or a session id).
 *  A message is checked only when the sender or the recipient is an invited (non-Creator) member of a project; then it passes when the sender is that
 *  project's Creator, the recipient is that project's Creator, or the human opened exactly that direction. Anything else is free. */
export function decide(file: CommFile, fromId: string | null, toRef: string): Decision {
  const to = toRef.trim();
  const toCanon = canonicalName(to).toLowerCase();
  let involved = false;
  let firstDeny: Decision | undefined;
  for (const p of Object.values(file.projects ?? {})) {
    if (!p.members?.length) continue;
    const idName = (id: string): string | null => {
      if (p.creator?.session_id === id) return p.creator.name ? canonicalName(p.creator.name) : "creator";
      return p.members.find((m) => m.session_id === id)?.name ?? null;
    };
    const fromName = fromId ? idName(fromId) : null;
    const toName = idName(to) ?? canonicalName(to);
    const isMember = (n: string | null) => !!n && p.members.some((m) => m.name.toLowerCase() === n.toLowerCase());
    const fromIsCreator = !!fromId && p.creator?.session_id === fromId;
    const toIsCreator = p.creator?.session_id === to || (!!p.creator?.name && canonicalName(p.creator.name).toLowerCase() === toCanon);
    if (!isMember(fromName) && !isMember(toName)) continue;   // this project does not involve either end
    involved = true;
    const opened = !!fromName && p.allow.some((a) => a.from.toLowerCase() === fromName.toLowerCase() && a.to.toLowerCase() === toName.toLowerCase());
    if (fromIsCreator || toIsCreator || opened) return { allow: true, project: p.alias };
    firstDeny ??= { allow: false, project: p.alias, reason: `project ${p.alias}: ${fromName ?? "this session"} may message only the Creator${p.creator?.name ? ` (${canonicalName(p.creator.name)})` : ""} until the human opens this direction in the Communication bubble of the Web UI.` };
  }
  return involved ? firstDeny! : { allow: true };
}

/** Which tag a peer message carries. "Creator" when the sender is a project's Creator and the recipient one of its invited members; "Authority" when the sender
 *  rules the recipient (set in the Communication bubble; not transitive); otherwise null, and the message carries no tag. PURE; the session-host daemon carries the same rule. */
export function authorityTag(file: CommFile, fromId: string | null, toRef: string): "Creator" | "Authority" | null {
  if (!fromId) return null;
  const to = toRef.trim();
  const toCanon = canonicalName(to).toLowerCase();
  for (const p of Object.values(file.projects ?? {})) {
    if (!p.members?.length) continue;
    const memberOf = (id: string) => p.members.find((m) => m.session_id === id)?.name ?? null;
    const toName = (p.members.find((m) => m.session_id === to)?.name ?? toCanon).toLowerCase();
    if (!p.members.some((m) => m.name.toLowerCase() === toName)) continue;
    if (p.creator?.session_id === fromId) return "Creator";
    const from = memberOf(fromId);
    if (from && (p.authority ?? []).some((a) => a.ruler.toLowerCase() === from.toLowerCase() && a.ruled.toLowerCase() === toName)) return "Authority";
  }
  return null;
}

// Every spelling of a tag: the text is NFKC-normalised and its format characters (zero-width, soft hyphen, BOM) removed BEFORE matching, so full-width letters and
// invisible characters cannot hide a tag. Text without a forged tag is returned unchanged.
// The OPENER is always neutralised (padding past any bound cannot hide a tag,; after the name, ANY characters up to a closing ">" within 200 go with it: the receiving model reads malformed tags (x=y=z, "boss", (from boss)) as tags too. Over-stripping a prose
// fragment is accepted; letting a forged tag through is not.
const FORGED = /<\s*(\/?)\s*(creator|authority)[\s_-]*message\b(?:[^>]{0,200}>)?/giu;
/** A sender cannot forge the tags: any Creator or Authority tag in the text is replaced before the real one is added. */
export function stripTags(text: string): string {
  const norm = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  let hit = false;
  const out = norm.replace(FORGED, (_m, slash: string, kind: string) => { hit = true; return `[${slash ? "closing " : ""}${kind.toLowerCase()}-message tag removed]`; });
  return hit ? out : text;
}
export function wrapTag(tag: "Creator" | "Authority" | null, text: string): string { return tag ? `<${tag}-message>\n${text}\n</${tag}-message>` : text; }

export class CommStore {
  constructor(readonly file: string) {}

  load(): CommFile {
    try { const j = JSON.parse(fs.readFileSync(this.file, "utf8")) as CommFile; return j && j.version === 1 && j.projects ? j : emptyFile(); } catch { return emptyFile(); }
  }

  private save(f: CommFile): void {
    f.updated_at = new Date().toISOString();
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(f, null, 1), { mode: 0o644 });
    fs.renameSync(tmp, this.file);   // atomic: a hook never reads half a file
  }

  private edit<T>(fn: (f: CommFile) => T): T { const f = this.load(); const r = fn(f); this.save(f); return r; }

  private proj(f: CommFile, projectId: string, alias: string): ProjectComm {
    return (f.projects[projectId] ??= { alias, creator: null, members: [], allow: [] });
  }

  /** Drops a deleted project's entry (its Creator, members and allow rules). Returns false when the file had none. */
  dropProject(projectId: string): boolean { return this.edit((f) => { const had = projectId in f.projects; delete f.projects[projectId]; return had; }); }

  members(projectId: string): Member[] { return this.load().projects[projectId]?.members ?? []; }
  forProject(projectId: string): ProjectComm | undefined { return this.load().projects[projectId]; }
  enabled(projectId: string): boolean { return (this.load().projects[projectId]?.members.length ?? 0) > 0; }

  /** What the Stacks of a project may show. A coder is visible when it is not the Creator (also under a restart suffix or a "(recovery)"
   *  variant) and, once sessions are invited, is one of them. A delegator (the sender of a digest) is visible when it is the Creator or an invited session. `key` is for caches. */
  visibility(projectId: string): Visible {
    const p = this.load().projects[projectId];
    const creator = p?.creator?.name ? canonicalName(p.creator.name).toLowerCase() : null;
    const members = new Set((p?.members ?? []).map((m) => m.name.toLowerCase()));
    const isCreator = (n: string): boolean => creator !== null && (canonicalName(n).toLowerCase() === creator || n.toLowerCase().startsWith(`${creator} (`));
    const member = (n: string): boolean => members.has(canonicalName(n).toLowerCase());
    return {
      isCreator,
      coder: (n) => !isCreator(n) && (members.size === 0 || member(n)),
      delegator: (n) => members.size === 0 || isCreator(n) || member(n),
      key: `${creator ?? "-"}|${[...members].sort().join(",")}`,
    };
  }

  setCreator(projectId: string, alias: string, creator: { session_id: string | null; name: string | null } | null): void {
    this.edit((f) => { const p = this.proj(f, projectId, alias); p.alias = alias; p.creator = creator; });
  }

  invite(projectId: string, alias: string, m: { name: string; session_id: string | null; location: "local" | "cloud" | null; legacy?: boolean; kind?: MemberKind; science?: { project: string } }): Member {
    return this.edit((f) => {
      const p = this.proj(f, projectId, alias);
      const name = canonicalName(m.name);
      if (name.trim().toLowerCase() === "page") throw new Error("the name page is reserved: it is the Web UI page's own name in the by-human system of references");
      if (p.members.some((x) => x.name.toLowerCase() === name.toLowerCase() || (m.session_id && x.session_id === m.session_id))) throw new Error(`${name} is already invited to this project`);
      const member: Member = { name, session_id: m.session_id, location: m.location, invited_at: new Date().toISOString(), legacy: m.legacy === true, ...(m.kind ? { kind: m.kind } : {}), ...(m.science ? { science: m.science } : {}) };
      p.members.push(member);
      return member;
    });
  }

  remove(projectId: string, name: string): boolean {
    return this.edit((f) => { const p = f.projects[projectId]; if (!p) return false; const n = p.members.length; p.members = p.members.filter((m) => m.name.toLowerCase() !== name.toLowerCase()); p.allow = p.allow.filter((a) => a.from.toLowerCase() !== name.toLowerCase() && a.to.toLowerCase() !== name.toLowerCase()); if (p.authority) p.authority = p.authority.filter((a) => a.ruler.toLowerCase() !== name.toLowerCase() && a.ruled.toLowerCase() !== name.toLowerCase()); return p.members.length < n; });
  }

  /** The human opens or closes a direction A -> B between two invited members. The Creator is never an option (it already has every permission). */
  allow(projectId: string, from: string, to: string, on: boolean): void {
    this.edit((f) => {
      const p = f.projects[projectId];
      if (!p) throw new Error("this project has no invited sessions");
      const a = canonicalName(from), b = canonicalName(to);
      if (a.toLowerCase() === b.toLowerCase()) throw new Error("a session cannot message itself");
      const isMember = (n: string) => p.members.some((m) => m.name.toLowerCase() === n.toLowerCase());
      if (!isMember(a) || !isMember(b)) throw new Error("both ends must be invited sessions of the project (the Creator already has every permission)");
      p.allow = p.allow.filter((x) => !(x.from.toLowerCase() === a.toLowerCase() && x.to.toLowerCase() === b.toLowerCase()));
      if (on) p.allow.push({ from: a, to: b });
    });
  }

  /** The human sets or removes "ruler rules ruled" between two invited sessions. Setting it also opens a two-way Communication (ruler -> ruled and ruled -> ruler);
   *  removing it leaves that direction for the human to close. The Creator is never an option (it always has authority); two sessions cannot rule each other. */
  rule(projectId: string, ruler: string, ruled: string, on: boolean): void {
    this.edit((f) => {
      const p = f.projects[projectId];
      if (!p || !p.members.length) throw new Error("this project has no invited sessions");
      const a = canonicalName(ruler), b = canonicalName(ruled);
      const creator = p.creator?.name ? canonicalName(p.creator.name).toLowerCase() : null;
      if (creator && (a.toLowerCase() === creator || b.toLowerCase() === creator)) throw new Error("the Creator always has authority and is not an option");
      if (a.toLowerCase() === b.toLowerCase()) throw new Error("a session cannot rule itself");
      const isMember = (n: string) => p.members.some((m) => m.name.toLowerCase() === n.toLowerCase());
      if (!isMember(a) || !isMember(b)) throw new Error("both ends must be invited sessions of the project");
      const list = (p.authority ??= []);
      if (on && list.some((x) => x.ruler.toLowerCase() === b.toLowerCase() && x.ruled.toLowerCase() === a.toLowerCase())) throw new Error(`${b} already rules ${a}: two sessions cannot rule each other`);
      p.authority = list.filter((x) => !(x.ruler.toLowerCase() === a.toLowerCase() && x.ruled.toLowerCase() === b.toLowerCase()));
      if (on) {
        const m = (n: string) => p.members.find((x) => x.name.toLowerCase() === n.toLowerCase())!.name;
        p.authority.push({ ruler: m(a), ruled: m(b) });
        // Two-way Communication: the Authority and the Obeyer can message each other.
        for (const [from, to] of [[a, b], [b, a]] as const) if (!p.allow.some((x) => x.from.toLowerCase() === from.toLowerCase() && x.to.toLowerCase() === to.toLowerCase())) p.allow.push({ from: m(from), to: m(to) });
      }
    });
  }

  /** Fills the session id and location of members known only by name (the migrated legacy ones), from the live sessions. Returns whether anything changed. */
  fillIds(projectId: string, agents: { id: string; name: string; location: "local" | "cloud" }[]): boolean {
    const f = this.load();
    const p = f.projects[projectId];
    if (!p) return false;
    let changed = false;
    for (const m of p.members) {
      const hit = agents.find((a) => canonicalName(a.name).toLowerCase() === m.name.toLowerCase());
      if (hit && (m.session_id !== hit.id || m.location !== hit.location)) { m.session_id = hit.id; m.location = hit.location; changed = true; }
    }
    if (changed) this.save(f);
    return changed;
  }

  /** Marks a project as migrated: every session its history knows became an invited member (as legacy) exactly once. */
  migrateLegacy(projectId: string, alias: string, names: string[], creatorName: string | null): string[] {
    return this.edit((f) => {
      const p = this.proj(f, projectId, alias);
      if (p.legacy_migrated || p.members.length) { p.legacy_migrated = true; return []; }
      const skip = (creatorName ? canonicalName(creatorName) : "").toLowerCase();
      const added: string[] = [];
      for (const raw of names) {
        const name = canonicalName(raw);
        if (!name || name.toLowerCase() === skip || p.members.some((m) => m.name.toLowerCase() === name.toLowerCase())) continue;
        p.members.push({ name, session_id: null, location: null, invited_at: new Date().toISOString(), legacy: true });
        added.push(name);
      }
      p.legacy_migrated = true;
      return added;
    });
  }

  markHookInstalled(at = new Date().toISOString()): void { this.edit((f) => { f.hook_installed_at ??= at; }); }
}

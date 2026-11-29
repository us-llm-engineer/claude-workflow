// allow_worker, permission by permission: a Worker session only codes until the HUMAN grants it one permission (one tool class of the mode table)
// in the desktop app's Worker permissions tab. The Creator only asks; it can neither grant nor revoke.
//
// Trust: a permission holds only when its file exists in the root-owned folder the human's grant writes (/etc/claude-worker-perm.d/<project uuid>__<session id>__<class>),
// owned by root and not writable by anyone else. Agents run as the user and have no sudo without the human's password, so a permission cannot be forged; the database
// keeps only the history of what the Creator asked for. Revoking removes the file (the human's `claude-manage workers revoke`, from the same Relay tab).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { TOOL_CLASS } from "./modes.js";

export const WORKER_PERMISSIONS = ["note", "plan", "research"] as const;   // "execute" held the delegation tools, which this edition does not register
export type WorkerPermission = (typeof WORKER_PERMISSIONS)[number];
export const SESSION_RE = /^[A-Za-z0-9._-]{8,80}$/;
/** A queued request waits this long in the Relay (the harness's own queue time); after that the Creator asks again. */
export const RELAY_TTL_S = 3600;

// Where permissions are read from. Production: the root-owned folder, trusted owner uid 0. Tests swap it IN-PROCESS only (no environment variable), so a server
// started with a crafted environment still reads the real folder and trusts only root.
let source = { dir: "/etc/claude-worker-perm.d", uid: 0 };
export function setPermissionSourceForTests(dir: string, uid: number): () => void { const old = source; source = { dir, uid }; return () => { source = old; }; }
export const permissionDir = (): string => source.dir;
export const permissionFile = (projectUuid: string, session: string, cls: string): string => path.join(source.dir, `${projectUuid}__${session}__${cls}`);

/** The folder is trusted only when it is owned by the trusted uid and nobody else can write into it. */
function folderTrusted(): boolean {
  try { const st = fs.statSync(source.dir); return st.isDirectory() && st.uid === source.uid && (st.mode & 0o022) === 0; } catch { return false; }
}

/** Whether a human grant gives this session this permission in this project. */
export function workerHasPermission(projectUuid: string, session: string, cls: string): boolean {
  if (!(WORKER_PERMISSIONS as readonly string[]).includes(cls) || !SESSION_RE.test(session) || !folderTrusted()) return false;
  try { const st = fs.lstatSync(permissionFile(projectUuid, session, cls)); return st.isFile() && st.uid === source.uid && (st.mode & 0o022) === 0; } catch { return false; }
}

/** Every granted permission of a project, by session (read from the trusted folder). */
export function grantedPermissions(projectUuid: string): Record<string, WorkerPermission[]> {
  const out: Record<string, WorkerPermission[]> = {};
  if (!folderTrusted()) return out;
  let names: string[] = [];
  try { names = fs.readdirSync(source.dir); } catch { return out; }
  for (const n of names.sort()) {
    const [p, session, cls] = n.split("__");
    if (p !== projectUuid || !session || !cls || !workerHasPermission(projectUuid, session, cls)) continue;
    (out[session] ??= []).push(cls as WorkerPermission);
  }
  return out;
}

/** The tools a permission opens, for the request text and the reply (the class table is the one source). */
export const toolsOf = (cls: WorkerPermission): string[] => Object.entries(TOOL_CLASS).filter(([, c]) => c === cls).map(([t]) => t).sort();

/** Lines of at most `max` words (the harness refuses a reason line over 40 words). */
function wrap(text: string, max = 30): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" "), out: string[] = [];
  for (let i = 0; i < words.length; i += max) out.push(words.slice(i, i + max).join(" "));
  return out;
}

export const claudeManage = (): string => process.env.CW_CLAUDE_MANAGE ?? "/usr/local/bin/claude-manage";

export interface PermissionRequestResult { session: string; permission: WorkerPermission; relay_id: string; status: "queued"; next: string }

/** The Creator asks the human for ONE permission of one Worker session. The request goes into the desktop app's queue (claude-manage grants request worker_permission ...);
 *  nothing is granted here. Refused when the permission is already granted or the same request still waits. */
export function requestWorkerPermission(s: Store, alias: string, session: string, cls: string, reason: string, requestedBy: string): PermissionRequestResult {
  if (!(WORKER_PERMISSIONS as readonly string[]).includes(cls)) throw new UserError(`permission is one tool class: ${WORKER_PERMISSIONS.join(", ")} (read, mode and peer tools need no permission)`);
  if (!SESSION_RE.test(session)) throw new UserError("session: the Worker's exact session id (8 to 80 letters, digits, '.', '_' or '-')");
  const why = String(reason ?? "").trim();
  if (why.length < 15) throw new UserError("reason: at least 15 characters: what the Worker will do with these tools (the human reads it in the desktop app)");
  if (workerHasPermission(s.uuid, session, cls)) throw new UserError(`session ${session.slice(0, 8)} already holds the ${cls} permission; only the human revokes it, in the desktop app`);
  const waiting = s.db.prepare("SELECT relay_id, requested_at FROM worker_permission_request WHERE project_id = ? AND session_id = ? AND permission = ? AND outcome = 'queued' ORDER BY id DESC LIMIT 1")
    .get(s.projectId, session, cls) as { relay_id: string; requested_at: string } | undefined;
  if (waiting && Date.now() - Date.parse(waiting.requested_at) < RELAY_TTL_S * 1000) throw new UserError(`the same request (${waiting.relay_id}) is still waiting for the human in the desktop app; do not ask twice`);
  const tools = toolsOf(cls as WorkerPermission);
  const text = [
    ...wrap(`The Creator of the Workflow project ${alias} asks to let the Worker session ${session} use the ${cls} tools of that project: ${tools.join(", ")}.`),
    "",
    ...wrap(`The Creator's reason: ${why}`),
    "",
    ...wrap("Granting writes one root-owned permission file for this project, session and class only. It lasts until you revoke it in the Worker permissions tab of the desktop app. The hand-over tools (delegate, release, reassign, allow) stay with the Creator."),
  ].join("\n");
  const value = `${s.uuid}/${session}/${cls}`;
  const record = (outcome: "queued" | "refused", relay: string | null, detail: string) =>
    s.db.prepare("INSERT INTO worker_permission_request (project_id, session_id, permission, reason, requested_by, relay_id, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(s.projectId, session, cls, why.slice(0, 2000), requestedBy, relay, outcome, detail.slice(0, 2000));
  let out = "";
  try {
    out = execFileSync(claudeManage(), ["grants", "request", "worker_permission", value, "--reason", text], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    const said = `${err.stdout ?? ""}${err.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "").trim() || err.message;
    record("refused", null, said);
    throw new UserError(`the desktop app did not take the request: ${said.slice(0, 600)}`);
  }
  const clean = out.replace(/\x1b\[[0-9;]*m/g, "");
  const rid = /queued ([0-9]{6}-[0-9a-f]{4})/.exec(clean)?.[1];
  if (!rid) { record("refused", null, clean); throw new UserError(`the desktop app answered without queueing the request: ${clean.slice(0, 600)}`); }
  record("queued", rid, clean.trim());
  return { session, permission: cls as WorkerPermission, relay_id: rid, status: "queued", next: "The human grants or rejects it in the desktop app (Worker permissions tab). Call allow_worker with the session and no permission to see where it stands; do not ask again while it waits." };
}

export interface PermissionView { session: string; granted: WorkerPermission[]; waiting: { permission: WorkerPermission; relay_id: string; requested_at: string }[] }

/** What each Worker session holds and what still waits for the human (a request older than the Relay's queue time has expired and is not listed). */
export function permissionsView(s: Store, only?: string): PermissionView[] {
  const granted = grantedPermissions(s.uuid);
  const rows = s.db.prepare("SELECT session_id, permission, relay_id, requested_at FROM worker_permission_request WHERE project_id = ? AND outcome = 'queued' ORDER BY id").all(s.projectId) as { session_id: string; permission: WorkerPermission; relay_id: string; requested_at: string }[];
  const sessions = new Set<string>([...Object.keys(granted), ...rows.map((r) => r.session_id)]);
  const out: PermissionView[] = [];
  for (const session of [...sessions].sort()) {
    if (only && session !== only) continue;
    const g = granted[session] ?? [];
    const latest = new Map<string, (typeof rows)[number]>();
    for (const r of rows.filter((x) => x.session_id === session)) latest.set(r.permission, r);
    const waiting = [...latest.values()].filter((r) => !g.includes(r.permission) && Date.now() - Date.parse(r.requested_at) < RELAY_TTL_S * 1000).map((r) => ({ permission: r.permission, relay_id: r.relay_id, requested_at: r.requested_at }));
    out.push({ session, granted: g, waiting });
  }
  return out;
}

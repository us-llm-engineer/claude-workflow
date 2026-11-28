// The headless Creator: the back-end starts and stops the Creator's Claude Code session in tmux, and the page shows its terminal READ-ONLY.
//  * Nothing here sends a key to the terminal. The human reads; "let Claude fix" does not type into it, it restarts the session with edit permission turned on.
//  * Bypass-permission mode lets Claude edit files and run commands without asking. It needs the human's typed phrase (BYPASS_PHRASE) every time; the database repeats the rule.
//  * tmux is driven through an injectable runner, so tests never start a real session.
import { execFile } from "node:child_process";
import fs from "node:fs";
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { logSystem } from "./modes.js";

export const BYPASS_PHRASE = "BYPASS PERMISSIONS";
export const CAPTURE_LINES = 200;
export type Run = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;
export const realRun: Run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 10_000, maxBuffer: 2_000_000 }, (err, out, errOut) => resolve({ code: err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0, out: String(out || errOut || "") }));
});

/** One argument for a POSIX shell: single quotes, with each single quote written as '\'' . */
export const shq = (t: string): string => `'${t.replace(/'/g, `'\\''`)}'`;
/** Every back-end push (drive reminders, escalation, work orders) reaches a session through the development channel, which only a session started with this flag has. Live run 2 (2026-11-17): the headless Creator was started WITHOUT it, so it could never be driven. */
export const CHANNEL_FLAG = "--dangerously-load-development-channels server:peer-channel";
/** With the flag, Claude Code stops at a one-time startup confirmation. The page never types into the session, so the human confirms it in tmux (the drawer says how). */
export const waitingForChannelConfirmation = (text: string): boolean => /Loading development channels/.test(text) && /Enter to confirm/.test(text);
/** The ONE key the server ever types into the Creator's tmux session: the one-time channel question, option 1 ("I am using this for local development") is pre-selected. Only when the screen shows exactly that question, once per run, never for anything else. */
const confirmedRuns = new Set<number>();
export async function autoConfirmChannel(s: Store, run: Run = realRun): Promise<boolean> {
  const r = live(s);
  if (!r || confirmedRuns.has(r.id)) return false;
  const cap = await run("tmux", ["capture-pane", "-p", "-t", r.tmux_name]);
  if (cap.code !== 0 || !waitingForChannelConfirmation(stripAnsi(cap.out))) return false;
  confirmedRuns.add(r.id);
  const sent = await run("tmux", ["send-keys", "-t", r.tmux_name, "Enter"]);
  logSystem(s, sent.code === 0 ? "note" : "alert", "system", sent.code === 0 ? "the channel question of the Creator session was confirmed" : "the channel question could not be confirmed", `${r.tmux_name}: one Enter key, option 1 (local development)`);
  return sent.code === 0;
}
export const tmuxName = (alias: string): string => `cw-${alias.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40)}`;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[@-_]/g;
export const stripAnsi = (t: string): string => t.replace(ANSI, "");
export const creatorPrompt = (alias: string, uuid: string): string =>
  `You are the Creator of the project ${alias} (internal id ${uuid}). Call get_mode and get_cs_budget, read your open questions, then resume the build from the next Work node that next_work lists. Report your actions with report_action_trace.`;

export interface Status { running: boolean; tmux: boolean; tmux_name: string | null; mode: "default" | "bypass" | null; folder: string | null; since: string | null; last_stop: { at: string; reason: string } | null }
interface RunRow { id: number; tmux_name: string; folder: string; permission_mode: "default" | "bypass"; started_at: string; stopped_at: string | null; stop_reason: string | null }
const live = (s: Store): RunRow | undefined => s.db.prepare("SELECT * FROM creator_run WHERE project_id = ? AND stopped_at IS NULL").get(s.projectId) as RunRow | undefined;
const markStopped = (s: Store, id: number, reason: "human" | "restart" | "exited"): void => { s.db.prepare("UPDATE creator_run SET stopped_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), stop_reason = ? WHERE id = ? AND stopped_at IS NULL").run(reason, id); };

let tmuxSeen: { at: number; ok: boolean } | null = null;
/** `tmux -V` once per 30 s on the real runner (the page asks for the status every few seconds; a fake runner in a test is never cached). */
async function tmuxThere(run: Run): Promise<boolean> {
  if (run === realRun && tmuxSeen && Date.now() - tmuxSeen.at < 30_000) return tmuxSeen.ok;
  const ok = (await run("tmux", ["-V"]).catch(() => ({ code: 1, out: "" }))).code === 0;
  if (run === realRun) tmuxSeen = { at: Date.now(), ok };
  return ok;
}

/** The state of the session. A run whose tmux session is gone (Claude exited, tmux was killed) is closed here as 'exited'. */
export async function creatorStatus(s: Store, run: Run = realRun): Promise<Status> {
  const hasTmux = await tmuxThere(run);
  let r = live(s);
  if (r && hasTmux && (await run("tmux", ["has-session", "-t", r.tmux_name])).code !== 0) { markStopped(s, r.id, "exited"); logSystem(s, "note", "system", "the Creator session ended on its own", r.tmux_name); r = undefined; }
  const last = s.db.prepare("SELECT stopped_at AS at, stop_reason AS reason FROM creator_run WHERE project_id = ? AND stopped_at IS NOT NULL ORDER BY id DESC LIMIT 1").get(s.projectId) as { at: string; reason: string } | undefined;
  return { running: !!r, tmux: hasTmux, tmux_name: r?.tmux_name ?? null, mode: r?.permission_mode ?? null, folder: r?.folder ?? null, since: r?.started_at ?? null, last_stop: last ?? null };
}

export async function startCreator(s: Store, a: { folder: string; bypass: boolean; confirm?: string }, run: Run = realRun, exists: (p: string) => boolean = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory()): Promise<Status> {
  if (live(s)) throw new UserError("the Creator session is already running: stop it first (or toggle the intervention to restart it)");
  if (!a.folder.startsWith("/") || a.folder.length > 500 || /[\0\n]/.test(a.folder)) throw new UserError("folder: an absolute path of an existing folder, the Creator's working directory");
  if (!exists(a.folder)) throw new UserError(`folder ${a.folder} does not exist`);
  // "Always open Claude with bypass-permission." The page never starts the Creator in default permission mode: nobody could answer its permission questions (the drawer is read-only). `a.bypass` and the phrase are accepted and ignored.
  const bypass = true;
  if (!(await tmuxThere(run))) throw new UserError("tmux is not installed on this computer: the Creator session runs inside tmux");
  const name = tmuxName(s.alias());
  if ((await run("tmux", ["has-session", "-t", name])).code === 0) throw new UserError(`a tmux session named ${name} already exists (not started by this page): attach to it with \`tmux attach -t ${name}\`, or kill it, then start again`);
  // The channel flag takes MANY values: placed before the prompt it swallowed the prompt as a channel name and Claude exited at once (live run 2, finding F10). It goes LAST.
  const cmd = `claude --permission-mode ${bypass ? "bypassPermissions" : "default"} ${shq(creatorPrompt(s.alias(), s.uuid))} ${CHANNEL_FLAG}`;
  const made = await run("tmux", ["new-session", "-d", "-s", name, "-c", a.folder, cmd]);
  if (made.code !== 0) throw new UserError(`tmux could not start the session: ${made.out.slice(0, 300)}`);
  s.db.prepare("INSERT INTO creator_run (project_id, tmux_name, folder, permission_mode, started_by, bypass_confirmed_at) VALUES (?, ?, ?, ?, 'human', ?)").run(s.projectId, name, a.folder, bypass ? "bypass" : "default", bypass ? new Date().toISOString() : null);
  logSystem(s, bypass ? "alert" : "note", "human", `the Creator session started in ${bypass ? "BYPASS-PERMISSION" : "default permission"} mode`, `${name} in ${a.folder}`);
  if (run === realRun) void (async () => { for (let i = 0; i < 30; i++) { await new Promise<void>((r) => { setTimeout(r, 1000); }); try { if (await autoConfirmChannel(s, run)) return; if (!live(s)) return; } catch { return; } } })();   // the question appears a few seconds after the start
  return creatorStatus(s, run);
}

export async function stopCreator(s: Store, reason: "human" | "restart" = "human", run: Run = realRun): Promise<Status> {
  const r = live(s);
  if (!r) throw new UserError("no Creator session is running from this page");
  if (await tmuxThere(run)) await run("tmux", ["kill-session", "-t", r.tmux_name]);   // a session that is already gone is fine: the run is closed either way
  markStopped(s, r.id, reason);
  logSystem(s, "note", "human", "the Creator session stopped", r.tmux_name);
  return creatorStatus(s, run);
}

/** "Let Claude fix": the same session restarted with edit permission on (bypass) or off (default). Turning it ON needs the typed phrase; turning it OFF never does. Returns the new status. */
export async function setIntervention(s: Store, on: boolean, _confirm: string | undefined, run: Run = realRun, exists?: (p: string) => boolean): Promise<Status> {
  const r = live(s);
  if (!r) throw new UserError("the Creator session is not running: start it first");
  // "Always open Claude with bypass-permission." The Creator always runs in bypass mode, so the page has nothing to turn on, and turning it off would leave a session whose permission questions nobody can answer (the drawer is read-only).
  if (!on) throw new UserError("the Creator session always runs in bypass-permission mode: it cannot be switched to default permission here, because nobody can answer its permission questions in a read-only drawer");
  if (r.permission_mode === "bypass") throw new UserError("the Creator session already runs in bypass-permission mode");
  const folder = r.folder;
  await stopCreator(s, "restart", run);
  return startCreator(s, { folder, bypass: true }, run, exists);
}

/** The latest lines of the terminal, plain text. Read-only: capture-pane prints, nothing is typed. */
export async function captureTerminal(s: Store, run: Run = realRun, lines = CAPTURE_LINES): Promise<{ running: boolean; text: string; needs_confirmation: boolean; attach: string | null }> {
  const st = await creatorStatus(s, run);
  if (!st.running) return { running: false, text: "", needs_confirmation: false, attach: null };
  const n = Math.min(Math.max(Math.trunc(lines) || CAPTURE_LINES, 10), 1000);
  const r = await run("tmux", ["capture-pane", "-p", "-t", st.tmux_name!, "-S", `-${n}`]);
  const text = stripAnsi(r.out).replace(/\s+$/, "").split("\n").slice(-n).join("\n"), wait = waitingForChannelConfirmation(text);
  return { running: true, text, needs_confirmation: wait, attach: wait ? `tmux attach -t ${st.tmux_name}` : null };   // the empty rows below the cursor are padding: cut them before counting
}

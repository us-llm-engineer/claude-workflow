// The Creator's transcript for the drawer and the one typed message the human can send (Chat, enabled by "let Claude fix").
// Read-only on the transcript file; incremental by byte offset, so a beat costs only the new lines. Typing goes through tmux send-keys, the way a keyboard does; it needs a tmux-hosted session.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { logSystem } from "./modes.js";
import { realRun, type Run } from "./creator-session.js";
import { normalizeLine, type TEvent } from "../transcript/normalize.js";

const root = (): string => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
export function transcriptFile(sessionId: string): string | null {
  try { for (const d of fs.readdirSync(root())) { const f = path.join(root(), d, `${sessionId}.jsonl`); if (fs.existsSync(f)) return f; } } catch { /* none */ }
  return null;
}
interface Cache { file: string; offset: number; events: TEvent[]; seq: number; carry: string }
const caches = new Map<string, Cache>();
const TAIL_BYTES = 1_500_000, MAX_KEPT = 3000, FIRST_PAGE = 300;

export function readTranscript(sessionId: string, since: number): { events: TEvent[]; next: number; found: boolean } {
  const file = transcriptFile(sessionId);
  if (!file) return { events: [], next: since, found: false };
  let c = caches.get(sessionId);
  const size = fs.statSync(file).size;
  if (!c || c.file !== file || size < c.offset) { c = { file, offset: 0, events: [], seq: 0, carry: "" }; caches.set(sessionId, c); }
  if (c.offset === 0 && size > TAIL_BYTES) {   // a long session (tens of MB): start from its last 1.5 MB, at a line start, never parse the whole file on the main thread
    const fd = fs.openSync(file, "r");
    try { const probe = Buffer.alloc(1 << 16); const n = fs.readSync(fd, probe, 0, probe.length, size - TAIL_BYTES); const nl = probe.subarray(0, n).indexOf(10); c.offset = size - TAIL_BYTES + (nl < 0 ? n : nl + 1); } finally { fs.closeSync(fd); }
  }
  if (size > c.offset) {
    const fd = fs.openSync(file, "r");
    try { const buf = Buffer.alloc(size - c.offset); fs.readSync(fd, buf, 0, buf.length, c.offset); c.offset = size; const lines = (c.carry + buf.toString("utf8")).split("\n"); c.carry = lines.pop() ?? "";
      for (const line of lines) { if (!line.trim()) continue; let j: unknown; try { j = JSON.parse(line); } catch { continue; } const ts = typeof (j as { timestamp?: unknown }).timestamp === "string" ? (j as { timestamp: string }).timestamp : ""; c.events.push(...normalizeLine(j, () => ++c!.seq, ts)); }
    } finally { fs.closeSync(fd); }
    if (c.events.length > MAX_KEPT) c.events.splice(0, c.events.length - MAX_KEPT);
  }
  const events = since > 0 ? c.events.filter((e) => e.seq > since) : c.events.slice(-FIRST_PAGE);
  return { events, next: c.seq, found: true };
}

const MAX_CHAT = 4000;
/** One human message into the Creator's tmux session: the text as typed (send-keys -l, so no key names are read out of it), then Enter. */
/** A session that is not in the page's tmux (dmmy in its own terminal) is typed into by the human-level driver `claude-terminal`, exactly as the keyboard would (it waits until the session is idle, verifies the text on screen, then presses Enter). */
export type Typist = (sessionId: string, text: string) => Promise<{ code: number; out: string }>;
/** The service runs under systemd with a short PATH and no WSL variables, so the driver could not find powershell.exe. Give it the Windows folders and the newest WSL interop socket. */
export function typistEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const win = ["/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0", "/mnt/c/WINDOWS/system32", "/mnt/c/WINDOWS"];
  const path = [...(base.PATH ?? "").split(":").filter(Boolean), ...win.filter((d) => !(base.PATH ?? "").split(":").includes(d))].join(":");
  let interop = base.WSL_INTEROP;
  if (!interop) { try { interop = fs.readdirSync("/run/WSL").filter((n) => n.endsWith("_interop")).map((n) => `/run/WSL/${n}`).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]; } catch { /* not WSL */ } }
  return { ...base, PATH: path, ...(interop ? { WSL_INTEROP: interop } : {}) };
}
export const realTypist: Typist = (sessionId, text) => new Promise((resolve) => {
  execFile("claude-terminal", [sessionId.slice(0, 8), "--prompt", text], { timeout: 180_000, maxBuffer: 1_000_000, env: typistEnv() }, (err, out, errOut) => resolve({ code: err ? 1 : 0, out: `${out}${errOut}`.trim().slice(-400) }));
});
export async function chatToCreator(s: Store, tmuxName: string | null, text: string, run: Run = realRun, sessionId: string | null = null, typist: Typist = realTypist): Promise<{ sent: true }> {
  const t = text.replace(/\r/g, "").trim();
  if (!t) throw new UserError("type a message first");
  if (t.length > MAX_CHAT) throw new UserError(`the message is longer than ${MAX_CHAT} characters`);
  if (!tmuxName) {
    if (!sessionId) throw new UserError("no session is shown, so there is nothing to type into. Pick a running session above.");
    const one = t.replace(/\n+/g, " "), r = await typist(sessionId, one);
    if (r.code !== 0) throw new UserError(`the terminal driver could not type into that session (${r.out || "no output"}). Is its terminal open on this machine?`);
    logSystem(s, "note", "human", "the human typed a message into a session through its terminal", `${sessionId.slice(0, 8)}: ${one.slice(0, 300)}`);
    return { sent: true };
  }
  if ((await run("tmux", ["has-session", "-t", tmuxName])).code !== 0) throw new UserError("the Creator session is not running");
  const one = t.replace(/\n+/g, " ");
  const a = await run("tmux", ["send-keys", "-t", tmuxName, "-l", one]);
  const b = a.code === 0 ? await run("tmux", ["send-keys", "-t", tmuxName, "Enter"]) : a;
  if (b.code !== 0) throw new UserError("tmux refused the keys");
  logSystem(s, "note", "human", "the human typed a message into the Creator session", one.slice(0, 300));
  return { sent: true };
}

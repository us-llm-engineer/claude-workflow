// The durable spool: a qr touch that finds the Web UI down is kept by qr as one line in
// <key>__<project id>.spool.jsonl beside the subscription. Two drainers exist and neither polls: qr drains on its next touch that the page answers, and the
// SERVER drains once when it starts (this file). A file is claimed by an atomic rename to <file>.draining.<pid>, so no event is replayed twice; a claim whose
// owner died is recovered. An event the page answers 2xx is done; a 4xx is dropped (a permanent refusal: an unknown project, a skipped read); a 5xx or an
// unreachable page keeps the rest for the next drain.
import fs from "node:fs";
import path from "node:path";
import { subscriptionsDir } from "./qr-systems.js";

export interface Replay { statusCode: number }
export type Inject = (projectId: string, route: string, body: unknown) => Promise<Replay>;
export interface DrainResult { replayed: number; dropped: number; kept: number; files: number }

const SPOOL = /^([0-9a-f]{16})__([0-9a-f-]{36})\.spool\.jsonl$/;
const CLAIM = /^([0-9a-f]{16})__([0-9a-f-]{36})\.spool\.jsonl\.draining\.(\d+)$/;
const STALE_CLAIM_MS = 10 * 60_000;   // a claim older than this is taken over even if its pid is alive (a reused pid must not hide events forever)
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

function appendBack(file: string, lines: string[]): void {
  if (!lines.length) return;
  const fd = fs.openSync(file, "a", 0o600);
  try { fs.writeSync(fd, lines.map((l) => l + "\n").join("")); } finally { fs.closeSync(fd); }
}

/** Replays every spool (and every claim whose drainer is gone) of the given projects through `inject`, oldest first. Never throws. */
export async function drainSpools(inject: Inject, projectIds: ReadonlySet<string>, dir = subscriptionsDir()): Promise<DrainResult> {
  const out: DrainResult = { replayed: 0, dropped: 0, kept: 0, files: 0 };
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!SPOOL.test(name) && !CLAIM.test(name)) continue;
    const sp = SPOOL.exec(name), cl = CLAIM.exec(name);
    const m = sp ?? cl;
    if (!m || !projectIds.has(m[2]!)) continue;
    if (cl && alive(Number(cl[3])) && Date.now() - fs.statSync(path.join(dir, name), { throwIfNoEntry: false })!.mtimeMs < STALE_CLAIM_MS) continue;   // a live drainer (possibly this process) is working on it
    const home = path.join(dir, `${m[1]}__${m[2]}.spool.jsonl`), mine = `${home}.draining.${process.pid}`;
    try { fs.renameSync(path.join(dir, name), mine); } catch { continue; }   // somebody else claimed it first
    out.files++;
    let lines: string[] = [];
    try { lines = fs.readFileSync(mine, "utf8").split("\n").filter(Boolean); } catch { /* unreadable: nothing to replay */ }
    let rest: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      let ev: { path?: unknown; body?: unknown };
      try { ev = JSON.parse(lines[i]!); } catch { out.dropped++; continue; }
      if (typeof ev.path !== "string" || !/^[a-z-]{1,40}$/.test(ev.path) || typeof ev.body !== "object" || ev.body === null) { out.dropped++; continue; }
      let status: number;
      try { status = (await inject(m[2]!, ev.path, ev.body)).statusCode; } catch { status = 599; }
      if (status >= 200 && status < 300) out.replayed++;
      else if (status >= 400 && status < 500) out.dropped++;
      else { rest = lines.slice(i); break; }
    }
    out.kept += rest.length;
    try { appendBack(home, rest); } catch { /* the events stay in the claim file, which the next start recovers */ continue; }
    try { fs.rmSync(mine); } catch { /* ignored */ }
  }
  return out;
}

/** The spool of ONE subscription (this system key and project) goes with it; the project's spools for other systems stay. */
export function dropSpool(key: string, projectId: string, dir = subscriptionsDir()): number {
  let n = 0;
  try { for (const name of fs.readdirSync(dir)) { const m = SPOOL.exec(name) ?? CLAIM.exec(name); if (m && m[1] === key && m[2] === projectId) { fs.rmSync(path.join(dir, name)); n++; } } } catch { /* nothing to drop */ }
  return n;
}

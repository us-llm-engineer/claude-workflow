// The product's event log.
// One JSON object per line, one file per day: data/logs/events-YYYY-MM-DD.jsonl (CW_EVENT_LOG_DIR moves it). Every line carries the release that served it, the process,
// the time and an id; a reply that failed carries the same id, so a bug the human reports ("internal error ... log id mx3...") is found with `node scripts/logs.mjs show <id>`.
// What is logged (the volume is budgeted): every MCP tool call (tool, project, calling session, duration, outcome, scrubbed arguments, the stack of an internal error),
// every HTTP write and every failed or slow read, every Web UI error the page reports, bridge reconnects and hook failures.
// Never throws: logging must not break the work it observes. Files older than KEEP_DAYS are deleted on the first write of a day; a day's file stops growing at MAX_FILE_BYTES.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { SERVER_ROOT } from "../paths.js";
import { scrub } from "../errlog.js";

export const KEEP_DAYS = 14;
const RESERVED = new Set(["ts", "id", "kind", "release", "pid"]);
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export type EventKind = "mcp" | "http" | "ui" | "bridge" | "hook" | "quickread" | "server";
export type Outcome = "ok" | "refused" | "bad_input" | "error";

export const logDir = (): string => process.env.CW_EVENT_LOG_DIR || path.join(SERVER_ROOT, "data", "logs");
/** The release that serves this process: the folder name under releases/ (a 12-hex sha), or "dev" when it runs from a working tree. */
export const release = (): string => /\/releases\/([0-9a-f]{12})\/?$/.exec(SERVER_ROOT)?.[1] ?? "dev";
export const newId = (now = new Date()): string => `${now.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
const day = (d: Date): string => d.toISOString().slice(0, 10);

let prunedDay = "", fullDay = "";
function prune(dir: string, today: string): void {
  if (prunedDay === today) return;
  prunedDay = today;
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  try { for (const n of fs.readdirSync(dir)) { const m = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n); if (m && Date.parse(m[1]!) < cutoff) fs.rmSync(path.join(dir, n), { force: true }); } } catch { /* nothing to prune */ }
}

/** Shortens every string in a value (for an ok call's arguments, which are kept small); secrets are redacted by scrub. Pure. */
export function brief(v: unknown, max = 300): unknown {
  const s = scrub(v);
  const walk = (x: unknown): unknown => typeof x === "string" ? (x.length > max ? `${x.slice(0, max)}...[${x.length} chars]` : x) : Array.isArray(x) ? x.slice(0, 50).map(walk) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)])) : x;
  return walk(s);
}

/** Appends one event and returns its id (also when the write failed: the caller can still quote it). */
export function logEvent(kind: EventKind, fields: Record<string, unknown>, now = new Date()): string {
  const id = typeof fields.id === "string" ? fields.id : newId(now);
  try {
    const dir = logDir(), today = day(now), file = path.join(dir, `events-${today}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    prune(dir, today);
    if (fullDay === today) return id;
    try { if (fs.statSync(file).size > MAX_FILE_BYTES) { fullDay = today; fs.appendFileSync(file, JSON.stringify({ ts: now.toISOString(), id: newId(now), kind: "server", event: "log-full", note: `the day's log reached ${MAX_FILE_BYTES} bytes; later events of the day are dropped` }) + "\n"); return id; } } catch { /* a new file */ }
    // The line's own keys come first and are never overridden by a field of the same name (a page report once carried its own `kind`).
    const rest = Object.fromEntries(Object.entries(fields).filter(([k]) => !RESERVED.has(k)));
    const line = JSON.stringify({ ts: now.toISOString(), id, kind, release: release(), pid: process.pid, ...rest });
    fs.appendFileSync(file, line.length > 200_000 ? JSON.stringify({ ts: now.toISOString(), id, kind, release: release(), pid: process.pid, truncated: true, head: line.slice(0, 20_000) }) + "\n" : line + "\n");
  } catch { /* never let logging fail the work */ }
  return id;
}

/** For tests: forget the per-day state. */
export function resetEventLogForTests(): void { prunedDay = ""; fullDay = ""; }

// The replayable error log. One JSON line per failure in data/errors.jsonl:
// the route, the request body (secrets redacted, long text cut), the error and its stack. `scripts/replay-error.mjs <id>` re-runs the failing step on a copy of the database.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { SERVER_ROOT } from "./paths.js";

/** Read at each write, so a test can point it at a temporary file (CW_ERROR_LOG). */
export const errorLogPath = (): string => process.env.CW_ERROR_LOG || path.join(SERVER_ROOT, "data", "errors.jsonl");
export const MAX_BODY = 20 * 1024;
const SECRET_KEY = /token|secret|passw|credential|api[_-]?key|authorization|cookie/i;
const MAX_TEXT = 4000;

/** A copy of a value with secret-looking keys redacted, long strings and long arrays cut, and nesting bounded. Pure. */
export function scrub(v: unknown, depth = 0): unknown {
  if (depth > 8) return "[too deep]";
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEY.test(k) ? "[redacted]" : scrub(x, depth + 1);
    return o;
  }
  if (typeof v === "string") return v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}...[cut ${v.length - MAX_TEXT} chars]` : v;
  return v;
}

export interface ErrorEntry { route: string; method: string; error: string; stack?: string; body?: unknown; project?: string | null }

/** One log line (no newline). The body is kept whole up to MAX_BODY characters of JSON; a larger one is kept as its head, marked truncated. Pure. */
export function errorLine(e: ErrorEntry, id: string, at: string): string {
  const json = JSON.stringify(scrub(e.body ?? null) ?? null);
  const body = json.length <= MAX_BODY ? { body: JSON.parse(json) } : { body_truncated: true, body_head: json.slice(0, MAX_BODY) };
  return JSON.stringify({ id, at, route: e.route, method: e.method, project: e.project ?? null, error: String(e.error).slice(0, MAX_TEXT), stack: (e.stack ?? "").slice(0, MAX_TEXT), ...body });
}

/** Appends one error to the log and returns its id. Never throws: a logging failure must not hide the original error. */
export function logError(e: ErrorEntry, file = errorLogPath(), now = new Date()): string | null {
  const id = `${now.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, errorLine(e, id, now.toISOString()) + "\n");
    return id;
  } catch { return null; }
}

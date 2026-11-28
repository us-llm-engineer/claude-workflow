#!/usr/bin/env node
// One event-log line when a Workflow hook could not do its check: the back-end did not answer, timed out, answered with an error
// or with something unreadable. The hooks fail open on purpose (they never block by accident), so without this line such a failure was silent.
// Same folder and line shape as the server's event log (src/obs/eventlog.ts): <release>/data/logs/events-YYYY-MM-DD.jsonl, kind "hook". CW_EVENT_LOG_DIR moves it.
// At most one line a minute per hook, project and session, so a back-end that is down for a while leaves a few lines, not one per tool call. Never throws.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = (() => { try { return fs.realpathSync(path.dirname(fileURLToPath(import.meta.url))); } catch { return path.dirname(fileURLToPath(import.meta.url)); } })();
const DIR = process.env.CW_EVENT_LOG_DIR || path.join(here, "..", "data", "logs");
const RELEASE = /\/releases\/([0-9a-f]{12})\//.exec(here + "/")?.[1] ?? "hooks";
const EVERY_MS = 60_000;

export function hookFailed(hook, what, fields = {}) {
  try {
    const key = `${hook}-${process.env.CW_PROJECT ?? "none"}-${String(fields.session ?? "none").slice(0, 8)}`.replace(/[^A-Za-z0-9._-]/g, "_");
    const mark = path.join(os.tmpdir(), `cw-hooklog-${typeof process.getuid === "function" ? process.getuid() : "u"}`, key);
    try { if (Date.now() - fs.statSync(mark).mtimeMs < EVERY_MS) return; } catch { /* first one */ }
    fs.mkdirSync(path.dirname(mark), { recursive: true }); fs.writeFileSync(mark, "");
    const now = new Date(), id = `${now.getTime().toString(36)}-${Math.random().toString(16).slice(2, 8).padEnd(6, "0")}`;
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(path.join(DIR, `events-${now.toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ ts: now.toISOString(), id, kind: "hook", release: RELEASE, pid: process.pid, hook, project: process.env.CW_PROJECT ?? null, what, ...fields }) + "\n");
  } catch { /* logging never changes what the hook decides */ }
}

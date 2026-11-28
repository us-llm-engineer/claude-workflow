// Counting a session's actions by reading its Claude Code transcript: every tool call the assistant made since the session's last action-trace report.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const projectsDir = (): string => process.env.CW_CLAUDE_PROJECTS ?? path.join(os.homedir(), ".claude", "projects");
const TAIL_BYTES = 4_000_000;
const found = new Map<string, string>();

/** The transcript file of a session: ~/.claude/projects/<any folder>/<session id>.jsonl. Null when this computer has none (a cloud session, a bad id). */
export function findTranscript(sessionId: string): string | null {
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(sessionId)) return null;
  const cached = found.get(sessionId); if (cached && fs.existsSync(cached)) return cached;
  try {
    for (const d of fs.readdirSync(projectsDir(), { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const f = path.join(projectsDir(), d.name, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) { found.set(sessionId, f); return f; }
    }
  } catch { /* no projects folder */ }
  return null;
}

/** Tool calls after the last report. A report that is the very last call counts as the call being made now, so the number then is what came before it (the actions of the interval being reported). */
export function actionsSinceReport(file: string, isReport: RegExp = /report_action_trace$/): number | null {
  let text: string;
  try {
    const size = fs.statSync(file).size, start = Math.max(0, size - TAIL_BYTES), fd = fs.openSync(file, "r");
    try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString("utf8"); } finally { fs.closeSync(fd); }
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);          // the cut may fall inside a line
  } catch { return null; }
  let count = 0, beforeLast = 0;
  for (const line of text.split("\n")) {
    if (!line.includes("tool_use")) continue;
    let e: { type?: string; message?: { content?: unknown } };
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    for (const c of e.message!.content as { type?: string; name?: string }[]) {
      if (c?.type !== "tool_use") continue;
      if (c.name && isReport.test(c.name)) { beforeLast = count; count = 0; } else count += 1;
    }
  }
  return count === 0 ? beforeLast : count;
}

/** The times (ms) of the session's tool calls after `sinceMs`, in call order: actions since a reference was last read). Null when it cannot be read. */
export function toolCallTimes(file: string, sinceMs: number): number[] | null {
  let text: string;
  try {
    const size = fs.statSync(file).size, start = Math.max(0, size - TAIL_BYTES), fd = fs.openSync(file, "r");
    try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString("utf8"); } finally { fs.closeSync(fd); }
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  } catch { return null; }
  const out: number[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("tool_use")) continue;
    let e: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "assistant" || !Array.isArray(e.message?.content) || !e.timestamp) continue;
    const t = Date.parse(e.timestamp); if (!(t > sinceMs)) continue;
    for (const c of e.message!.content as { type?: string }[]) if (c?.type === "tool_use") out.push(t);
  }
  return out;
}

/** Read the tail of a transcript as a list of tool names in call order (assistant tool_use entries). Null when it cannot be read. */
export function toolNames(file: string, sinceMs = 0): string[] | null {
  let text: string;
  try {
    const size = fs.statSync(file).size, start = Math.max(0, size - TAIL_BYTES), fd = fs.openSync(file, "r");
    try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString("utf8"); } finally { fs.closeSync(fd); }
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  } catch { return null; }
  const names: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("tool_use")) continue;
    let e: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    if (sinceMs && e.timestamp && Date.parse(e.timestamp) < sinceMs) continue;   // only the actions after the session's first Work order
    for (const c of e.message!.content as { type?: string; name?: string }[]) if (c?.type === "tool_use" && c.name) names.push(c.name);
  }
  return names;
}

/** The a research tool rule: a research tool's answer is a lead, so something must be CHECKED between an answer and the next question. A check is a WebSearch, a WebFetch or a Playwright page
 *  visit (the human: "PlayWright/Web Searches both count as ways to verify a research tool claims"). The count restarts when an ANSWER arrives (ask_result), not when a send is attempted, so a refused send cannot erase the checks.
 *  `names` is the session's tool calls in order; `sends` counts the earlier ask_send calls (the call being checked now, the final tool_use, is not one); `searches` is the number of checks since the last answer. */
export function geminiSendCheck(names: string[], isSend: RegExp = /ask_send$/, isCheck: RegExp = /^(WebSearch|WebFetch|mcp__playwright__browser_navigate)$/, isAnswer: RegExp = /ask_result$/): { sends: number; searches: number } {
  const list = names.length && isSend.test(names[names.length - 1]!) ? names.slice(0, -1) : names;
  let sends = 0, searches = 0;
  for (const n of list) { if (isSend.test(n)) sends += 1; else if (isAnswer.test(n)) searches = 0; else if (isCheck.test(n)) searches += 1; }
  return { sends, searches };
}

/** Actions COMPLETED since the session's last report, for the gate of a call that is being made now. Found by the first live test (2026-11-17): the transcript may or may not already hold the pending call (a
 *  report made one second earlier then looked like "the last call" and its own interval, 8, was read as "8 actions since the report"). Rules: a trailing report means 0; a trailing entry that is the pending
 *  tool itself is the call being made and is not counted; everything else after the last report counts. Null when the file cannot be read. */
export function actionsBeforeCall(file: string, pendingTool: string, isReport: RegExp = /report_action_trace$/, sinceMs = 0): number | null {
  const names = toolNames(file, sinceMs);
  if (!names) return null;
  let last = -1;
  for (let i = names.length - 1; i >= 0; i--) if (isReport.test(names[i]!)) { last = i; break; }
  const after = names.slice(last + 1);
  if (after.length && (after[after.length - 1] === pendingTool || after[after.length - 1]!.endsWith(`__${pendingTool}`))) after.pop();
  return after.length;
}

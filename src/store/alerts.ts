// The alert envelope: one shape for the Code, Timing and Document alert families, one renderer, one budget.
// Alert text carries only enum codes, ids, counts, ranges, durations and shortened paths: never coder-written prose (indirect prompt injection:
// Greshake et al. 2302.12173, OWASP LLM01), and the standing rules for deciding live in the skills, not in each alert (Governance Decay, arXiv 2606.22528).
export type Family = "CODE" | "TIME" | "DOC";
export type Severity = "act-now" | "decide" | "note";
export const SEVERITY_RANK: Record<Severity, number> = { "act-now": 0, decide: 1, note: 2 };

/** Every code with its family, default severity and the positive action verb the manager is paired with. */
export const CODES = {
  SILENT_NO_PROGRESS: { family: "TIME", severity: "act-now", action: "CHECK_STUCK" },
  SILENT_WITH_PROGRESS: { family: "TIME", severity: "decide", action: "SEND_ONE_CHECKPOINT" },
  SHARED_STALL: { family: "TIME", severity: "act-now", action: "CHECK_SHARED_DEPENDENCY" },
  TOO_INDEPENDENT: { family: "TIME", severity: "decide", action: "SPLIT_NEXT_TICKET" },
  TOO_DEPENDENT: { family: "TIME", severity: "decide", action: "BUNDLE_NEXT_TICKET" },
  INTERFERENCE: { family: "TIME", severity: "decide", action: "HOLD_CHANNEL" },
  SUPERVISOR_SLOW: { family: "TIME", severity: "note", action: "ANSWER_CODERS_SOONER" },
  UNREAD_ON_EDIT: { family: "DOC", severity: "act-now", action: "SEND_READ_REQUEST" },
  REREAD_PASSAGES: { family: "DOC", severity: "decide", action: "SEND_REREAD_REQUEST" },
  UNREAD_ASSIGNED: { family: "DOC", severity: "decide", action: "ASK_FOR_READING" },
  READ_UNASSIGNED: { family: "DOC", severity: "note", action: "REVIEW_SCOPE" },
  EMPTY_REFS: { family: "DOC", severity: "decide", action: "ATTACH_TRACES" },
  REMINDERS_IGNORED: { family: "DOC", severity: "act-now", action: "STOP_BUILDING_ON_TRACES" },
  ATTEMPT: { family: "CODE", severity: "decide", action: "DEAL_WITH_MISMATCH" },
  NO_FINAL_REPORT: { family: "CODE", severity: "decide", action: "CHECK_FINAL_REPORT" },
  WRONG_END: { family: "CODE", severity: "decide", action: "CHECK_FINAL_REPORT" },
  NO_COMMIT: { family: "CODE", severity: "decide", action: "CHECK_COMMITS" },
  DELEGATION_FORCE_CLOSED: { family: "CODE", severity: "act-now", action: "RESOLVE_DELEGATION" },
  COMMIT_RULE_BROKEN: { family: "CODE", severity: "decide", action: "REVIEW_COMMIT" },
  // The human decided on a held add_commits in the desktop app (2026-11-28): ids, a decision word and counts only.
  COMMIT_DECIDED: { family: "CODE", severity: "decide", action: "READ_COMMIT_DECISION" },
  // research peer peers on an Experiment graph. `*_OVERUSE`, REPORT_INVALID and REPORT_FAILED come back inside the MCP response; the others are raised by the sweep.
  PEER_WRONG_IDLE: { family: "TIME", severity: "decide", action: "RESUME_GRAPH" },
  PEER_STALLED: { family: "TIME", severity: "act-now", action: "CHECK_PEER" },
  // The peer ignored every idle nudge.
  PEER_IDLE_IGNORED: { family: "TIME", severity: "act-now", action: "CHECK_PEER" },
  PEER_UNREACHABLE: { family: "TIME", severity: "act-now", action: "START_VM" },
  REPORT_STALLED: { family: "TIME", severity: "decide", action: "READ_EXEC_LOG" },
  REPORT_FAILED: { family: "CODE", severity: "decide", action: "FIX_REQUIRED_SECTIONS" },
  RUN_OVERUSE: { family: "CODE", severity: "decide", action: "STOP_RERUNNING" },
  REPORT_OVERUSE: { family: "CODE", severity: "decide", action: "STOP_REPORTING" },
  REPORT_INVALID: { family: "CODE", severity: "decide", action: "FIX_THE_RUN_REQUEST" },
  PEER_DONE: { family: "CODE", severity: "decide", action: "READ_OBSERVATIONS" },
  REPORT_READY: { family: "CODE", severity: "note", action: "READ_RESULT" },
  // A human reference the human pushed from the page: ids and counts only; the Creator reads the words with get_human_reference or its qr address.
  HUMAN_REFERENCE: { family: "DOC", severity: "decide", action: "READ_HUMAN_REFERENCE" },
} as const satisfies Record<string, { family: Family; severity: Severity; action: string }>;
export type Code = keyof typeof CODES;

export interface AlertLine { id?: number; family: Family; code: string; severity: Severity; action: string; coder: string | null; fields: Record<string, string | number>; resolved?: boolean; text?: string }

/** A value safe to place in an alert line: no markup, quotes, backticks, control characters or line breaks; at most `max` characters. */
export function sanitize(value: unknown, max = 80): string {
  const s = String(value).replace(/[<>`"'\\\u0000-\u001f\u007f\u2028\u2029]/g, "_").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The last three path segments: enough to find the file. */
export function pathTail(file: string): string { return sanitize(file.split("/").filter(Boolean).slice(-3).join("/")); }

export function severityOf(code: Code, fields: Record<string, unknown> = {}): Severity {
  return fields["_severity"] ? (fields["_severity"] as Severity) : CODES[code].severity;
}

/** `[act-now] ACTION=SEND_ONE_CHECKPOINT | TIME:SILENT_WITH_PROGRESS | coder=c2 | silent_min=8.4 | band=3-7`. */
export function renderLine(a: AlertLine): string {
  const tag = a.resolved ? `[${a.severity}, resolved]` : `[${a.severity}]`;
  const f = Object.entries(a.fields).filter(([k]) => !k.startsWith("_")).map(([k, v]) => `${sanitize(k, 24)}=${sanitize(v)}`);
  return [`${tag} ACTION=${sanitize(a.action, 40)}`, `${a.family}:${sanitize(a.code, 40)}`, ...(a.coder ? [`coder=${sanitize(a.coder)}`] : []), ...f].join(" | ");
}

export const MAX_LINES = 16;

/** Highest severity first, then oldest. The first `max` alerts are rendered in full; every other alert is listed inline as a compact tuple (nothing is dropped, nothing waits behind a tool call). */
export function renderBlock(alerts: AlertLine[], counts: { actNow: number; decide: number; note: number }, max = MAX_LINES): string {
  const sorted = [...alerts].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (a.id ?? 0) - (b.id ?? 0));
  const shown = sorted.slice(0, max), rest = sorted.slice(max);
  const lines = shown.map((a, i) => `${i + 1}. ${a.text ?? renderLine(a)}`);
  if (rest.length) lines.push(`+${rest.length} more: ${rest.map((a) => `${a.severity}:${a.code}:${a.coder ?? "-"}`).map((t) => sanitize(t, 60)).join(", ")}`);
  const total = counts.actNow + counts.decide + counts.note;
  lines.push(`Open alerts: ${total} (act-now ${counts.actNow}, decide ${counts.decide}, note ${counts.note}). list_open_alerts shows every one.`);
  return lines.join("\n");
}

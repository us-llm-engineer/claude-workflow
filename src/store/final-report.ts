// The final-report rule. Within a delegation the pool is {Commit, send_message} and the pattern is: Commit (optional), Action 1, ..., send_message.
// The last pool action must be a send_message to the Creator; when the delegation requires commits (requires_no_commits = false) at least one commit must come before it.
import { renderLine, sanitize } from "./alerts.js";

export type PoolEvent = { kind: "commit" | "message"; at: string };
export type EndVerdict = "ok" | "no_message" | "wrong_end" | "no_commit";

/** Pure. A commit and a message at the same instant count as commit first (commit, then report). wrong_end needs a message that a commit follows. */
export function endPattern(requiresNoCommits: boolean, events: PoolEvent[]): EndVerdict {
  if (!events.some((e) => e.kind === "message")) return "no_message";   // commits without any report: the report is missing, not misplaced
  const sorted = [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.kind === b.kind ? 0 : a.kind === "commit" ? -1 : 1));
  if (sorted[sorted.length - 1]!.kind === "commit") return "wrong_end";
  if (!requiresNoCommits && !sorted.some((e) => e.kind === "commit")) return "no_commit";
  return "ok";
}

const CODE_OF = { no_message: "NO_FINAL_REPORT", wrong_end: "WRONG_END", no_commit: "NO_COMMIT" } as const;

export interface IdleFault { verdict: Exclude<EndVerdict, "ok">; creator: string; requiresNoCommits: boolean; n: number; max: number; recorded?: boolean }

/** One open delegation's fault, written on its own: the envelope line (its code and its own count), what is wrong, and the one call that fixes it. */
function faultBlock(i: number, coder: string, f: IdleFault): string {
  const who = sanitize(f.creator, 60);
  const line = renderLine({ family: "CODE", code: CODE_OF[f.verdict], severity: "act-now", action: "SEND_FINAL_REPORT", coder, fields: { delegation: who, alerts: `${f.n}/${f.max}` } });
  // The commit line states the brief's rule. Whether a commit exists is checked only where commit recording is active is unknown, not none).
  const commit = f.requiresNoCommits ? "" : f.recorded === false ? "This delegation's brief requires a commit; commit recording is not active here, so the commit is not checked. " : "This delegation requires a commit: commit your work first, then send the report. ";
  const fault = f.verdict === "no_message"
    ? `Fault: no send_message(closed=true) of yours has reached ${who} since the delegation began. ${commit}Send your final report to ${who} now.`
    : f.verdict === "wrong_end"
      ? `Fault: your last action was a commit that came after any report you sent, so the report does not count as the end. Send your final report to ${who} now.`
      : `Fault: this delegation requires a commit and none of yours was seen since it began. Commit your work, then send your final report to ${who}.`;
  const call = `Do: send_message(to="${who}", closed=true, message=your final report), with the session name exactly as written between the quotes (a shortened name is refused). A plain text answer, or closed=false, does not close it. If a send_message was refused, do what its refusal asked and send it again.`;
  const last = f.n >= f.max ? ` LAST ALERT for this delegation: if you go idle again with it open, ${who} is alerted and the system closes this channel without your report.` : "";
  return `${i}. ${line}\n   ${fault} ${call}${last}`;
}

/** What project-alert-system tells an idle coder: one message for ALL its open delegations, each with its own fault and its own count. Only enum codes, counts and sanitised names; never the coder's own words. */
export function coderAlerts(coderName: string, faults: IdleFault[]): string {
  const coder = sanitize(coderName, 60);
  const head = `ACT NOW. Otherwise your team stays stuck: you are idle with ${faults.length} open delegation${faults.length === 1 ? "" : "s"} unresolved (one idle fault each).`;
  return [head, ...faults.map((f, i) => faultBlock(i + 1, coder, f))].join("\n");
}

/** A single delegation (the common case). */
export function coderAlert(verdict: Exclude<EndVerdict, "ok">, o: { coder: string; creator: string; requiresNoCommits: boolean; n: number; max: number }): string {
  return coderAlerts(o.coder, [{ verdict, creator: o.creator, requiresNoCommits: o.requiresNoCommits, n: o.n, max: o.max }]);
}

export const CODE_OF_VERDICT = CODE_OF;

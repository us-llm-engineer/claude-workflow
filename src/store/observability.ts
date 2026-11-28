// The observation rule engine behind the Stacks (its messages are sent by project-alert-system only).
// Inputs are events: a delegation, a coder's reply, a qr touch. Outputs are the warnings a send_message returns and the reminders the 20-second check sends.
// Every rule counts events rather than clock windows, because a coder produces only a few events an hour (REGISTER row 5).
// Every transaction is IMMEDIATE: one that reads and then writes cannot wait for another process's write and fails at once (found by the stress test).
import { releaseHoldsDb } from "./task-hold.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../db/database.js";
import { UserError } from "../util/errors.js";
import { readSection } from "./qrref.js";
/** Who may see which rows: the Creator sees all; a coder or a delegator sees their own. */
export interface Visible { isCreator(name: string): boolean; coder(name: string): boolean; delegator(name: string): boolean; key: string }
import { endPattern, coderAlerts, type PoolEvent, type EndVerdict } from "./final-report.js";
import { CODES, pathTail, renderBlock, renderLine, sanitize, type AlertLine, type Code, type Severity } from "./alerts.js";

export const DEFAULTS = {
  cap_min_s: 180, // define_coder_cap: at least 3 minutes
  cap_max_s: 420, // at most 7 minutes
  early_below_s: 360, // in-band replies under 6 minutes are "early"; 6 minutes is close enough to the cap (human)
  early_window: 5, // "too often": early_count of the last early_window intervals
  early_count: 3,
  oob_run: 2, // consecutive intervals on the same side of the band before the delegator hears about it; a single one is only logged
  clear_after: 2, // consecutive good intervals before an alert clears, so it cannot flap
  ddd_limit: 3, // Delegator, Delegator, Delegator with no coder reply
  empty_limit: 3, // consecutive delegations to one peer with an empty reference list
  grace_s: 60, // a peer gets this long to start reading before the first reminder
  reminder_repeat_s: 300,
  reminder_max: 2, // then the delegator is told and the peer is left alone
  type2_every: 2, // Unmatched Type II digest: every 2 delegations, per delegator (human)
  type1_every: 3, // Unmatched Type I digest: every 3 delegations, per delegator (human)
  silent_floor_s: 1200, // a coder is only SILENT after this long, however tight its band: on the real history 46% of delegations took longer than 7+1 minutes (median 6.8, p75 15.8, p90 35 min), so the band alone would alert on almost every other delegation
  silent_grace_s: 60, // a delegated coder may stay silent this long beyond the band maximum before SILENT alerts
  shared_stall_window_s: 120, // two or more coders going silent within this window are one SHARED_STALL
  reread_edit_lines: 150, // UNCALIBRATED: edited lines since a passage was last read before a re-read is asked for
  reread_rearm_lines: 50, // after an alert, this many further edited lines before it can fire again
  supervisor_slow_run: 2, // consecutive supervisor reaction times over the band maximum before SUPERVISOR_SLOW
} as const;
export type SettingKey = keyof typeof DEFAULTS;

export interface Ref { doc: string; uuid: string; box?: number; box_desc?: string; desrc?: string }
export interface SendResult { send_id: number; send_ids: number[]; code_send_ids: number[]; warnings: string[] }
/** The most sets one message may carry per kind: three Code attempts and three Research Readings. */
export const MAX_SETS_PER_KIND = 3;
/** What a person can see of a text (zero-width characters, word joiner, BOM and Hangul fillers removed, then trimmed); a description made only of those is blank. */
export const visibleText = (t: string | undefined): string => (t ?? "").replace(/[\u200B-\u200D\u2060\uFEFF\u3164\u115F\u1160]/g, "").trim();
export const hasText = (t: string | undefined, min: number): boolean => { const v = visibleText(t); return v.length >= min && /[\p{L}\p{N}]/u.test(v); };
export const isCodeDoc = (doc: string): boolean => doc.startsWith("code:");
export interface Reminder { peer: string; text: string; refs: Ref[] }

const TYPE2_WARNING = "Watch out of any Solution which are based on these Traces. Unread Extraction meaning the Peers are in progress or completely neglect the Traces. While a coder has unread assigned passages, the send_message it sends you is refused until it has read them (and so is a commit on its registered branch), and it gets its own alert.";
const TYPE1_WARNING = "Either the assigned Peers are reading wrong Context or the Delegator is missing an assignment.";
const LIST_MAX = 8;
/** How many alerts an idle coder with an unresolved delegation gets before the Creator is told and the channel is closed. */
const IDLE_ALERTS = 2;
const ATTEMPT_TOOLS = "Tools (on manage-coding-workflow, the former visualize-coding-workflow; each takes project and read_attempt_id): fetch_diagnosis returns \"good enough\" or verdicts with a line for your next prompt to the Receiver; fetch_read_attempt_details shows the Matched, Mismatched and Unread sections with their code; deal_with_mismatch(read_attempt_id, action reject|replay, reason of at least 15 characters, brief_change none|over_assigned|under_assigned|both) approves the attempt (verified) or sends the unread and outside-assignment lines, each unread range with its own trace, to the same Receiver again (resent). The reason is required for both actions.";
const ALERT_TITLES: Record<string, string> = {
  type2: "Assigned passages not read",
  type1: "Reading with no assignment",
  reminders_ignored: "Reminders ignored",
  empty_refs: "Delegations with no reading",
  ddd: "Too many messages in a row",
  out_of_band: "Outside the target time",
  early_often: "Reporting early too often",
  attempt: "Code attempt closed",
  attempt_note: "Code attempt update",
};

const iso = (at?: string) => at ?? new Date().toISOString();
const seconds = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 1000;
const short = (r: Ref) => `${sanitize(r.doc, 60)}~${sanitize(r.uuid.slice(0, 8), 8)}`;
const minutes = (s: number) => `${(s / 60).toFixed(1)} min`;

function listed(items: string[]): string {
  return items.length <= LIST_MAX ? items.join(", ") : `${items.slice(0, LIST_MAX).join(", ")} and ${items.length - LIST_MAX} more`;
}

interface OpenAssignment extends Ref { id: number; peer: string; at: string; reminders_sent: number; last_reminded_at: string | null; escalated_at: string | null; digested_at: string | null }

/** A new alert wakes the delivery daemon at once. Best effort. */
export function wakeDelivery(): void {
  try {
    const dir = process.env.CIG_RUN_DIR ?? path.join(os.homedir(), ".claude", "mcp-servers", "session-host", "run");
    if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, "wake-alerts"), String(Date.now()));
  } catch { /* the 5-minute fallback still delivers */ }
}

export class Observability {
  constructor(private readonly db: Db, private readonly projectId: number) {}

  setting(key: SettingKey): number {
    const row = this.db.prepare("SELECT value FROM obs_setting WHERE project_id = ? AND key = ?").get(this.projectId, key) as { value: number } | undefined;
    return row?.value ?? DEFAULTS[key];
  }

  setSetting(key: SettingKey, value: number): void {
    this.db.prepare("INSERT INTO obs_setting (project_id, key, value) VALUES (?, ?, ?) ON CONFLICT (project_id, key) DO UPDATE SET value = excluded.value").run(this.projectId, key, value);
  }

  /** define_coder_cap: a coder's band, or the project default when no coder is named. */
  defineCoderCap(minSeconds: number, maxSeconds: number, peer?: string): { peer: string; min_s: number; max_s: number } {
    if (!(minSeconds > 0) || !(maxSeconds > minSeconds)) throw new UserError("the cap needs 0 < minimum < maximum");
    if (peer) {
      this.ensurePeer(peer);
      this.db.prepare("UPDATE obs_peer SET cap_min_s = ?, cap_max_s = ? WHERE project_id = ? AND name = ?").run(minSeconds, maxSeconds, this.projectId, peer);
    } else {
      this.setSetting("cap_min_s", minSeconds);
      this.setSetting("cap_max_s", maxSeconds);
    }
    return { peer: peer ?? "(default)", min_s: minSeconds, max_s: maxSeconds };
  }

  private ensurePeer(name: string): void {
    this.db.prepare("INSERT OR IGNORE INTO obs_peer (project_id, name) VALUES (?, ?)").run(this.projectId, name);
  }

  /** The page is told a peer's work-hash exists, in masked form only. */
  notifyWorkHash(peer: string, masked: string, at?: string): void {
    this.ensurePeer(peer);
    this.db.prepare("UPDATE obs_peer SET work_hash_masked = ?, hash_notified_at = ? WHERE project_id = ? AND name = ?").run(masked, iso(at), this.projectId, peer);
  }

  private capOf(peer: string): { min: number; max: number } {
    const row = this.db.prepare("SELECT cap_min_s AS min, cap_max_s AS max FROM obs_peer WHERE project_id = ? AND name = ?").get(this.projectId, peer) as { min: number | null; max: number | null } | undefined;
    return { min: row?.min ?? this.setting("cap_min_s"), max: row?.max ?? this.setting("cap_max_s") };
  }

  /** A pushed human reference (the plan): fields are ids, the qr address, the intent label and the word count; never the human's text. */
  fireHumanReference(creator: string, fields: Record<string, string | number>, at: string): void { this.fireEnv("human_reference", "HUMAN_REFERENCE", creator, "human", fields, at); }

  /** The totals message the Creator gets after every reply (a digest: closed once delivered). */
  fireAttempt(delegator: string, peer: string, body: string, at: string, rule: "attempt" | "attempt_note" = "attempt", severity: Severity = "decide"): void { this.fire(rule, delegator, peer, body, at, { code: "ATTEMPT", severity }); }

  private fire(rule: string, delegator: string | null, peer: string | null, body: string, at: string, meta?: { code: Code; severity?: Severity; fields?: Record<string, string | number> }): void {
    const m = meta ? CODES[meta.code] : null;
    this.db.prepare("INSERT INTO obs_alert (project_id, rule, delegator, peer, body, at, family, code, severity, action, fields_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(this.projectId, rule, delegator, peer, body, at, m?.family ?? null, meta?.code ?? null, m ? (meta!.severity ?? m.severity) : null, m?.action ?? null, meta?.fields ? JSON.stringify(meta.fields) : null);
  }

  /** An envelope alert: the body is the rendered one-line text and the fields are stored for re-rendering and the Web UI. */
  private fireEnv(rule: string, code: Code, delegator: string | null, peer: string | null, fields: Record<string, string | number>, at: string, severity?: Severity): void {
    if (this.isHeld(peer) || this.isHeld(delegator)) return;   // held: the pause is a person's word; level-triggered checks fire again after the release
    const c = CODES[code], sev = severity ?? c.severity;
    this.fire(rule, delegator, peer, renderLine({ family: c.family, code, severity: sev, action: c.action, coder: peer, fields }), at, { code, severity: sev });
    this.db.prepare("UPDATE obs_alert SET fields_json = ? WHERE id = last_insert_rowid()").run(JSON.stringify(fields));
    wakeDelivery();
  }

  /** Hold mode (set by the human or the delegator): while a hold is open for the project or for a named session, reminders, the digest and the timing/reading checks for that session are paused, and the queue is marked paused. */
  hold(scope: "project" | "peer", peer: string | null, reason: string, at = new Date().toISOString()): { hold_id: number; already: boolean } {
    if (scope === "peer" && !peer) throw new UserError("a peer hold needs the session name");
    if (reason.trim().length < 15) throw new UserError("the reason needs at least 15 characters: why the work is paused");
    const open = this.db.prepare("SELECT id FROM obs_hold WHERE project_id = ? AND released_at IS NULL AND scope = ? AND (peer IS ? )").get(this.projectId, scope, scope === "peer" ? peer : null) as { id: number } | undefined;
    if (open) return { hold_id: open.id, already: true };
    const r = this.db.prepare("INSERT INTO obs_hold (project_id, scope, peer, reason, since) VALUES (?, ?, ?, ?, ?)").run(this.projectId, scope, scope === "peer" ? peer : null, reason.trim().slice(0, 500), at);
    return { hold_id: Number(r.lastInsertRowid), already: false };
  }

  /** Ends a hold. Timing clocks restart from the release, so the held period never counts as silence. */
  release(scope: "project" | "peer", peer: string | null, at = new Date().toISOString()): { released: number } {
    const r = this.db.prepare("UPDATE obs_hold SET released_at = ? WHERE project_id = ? AND released_at IS NULL AND scope = ? AND (peer IS ?)").run(at, this.projectId, scope, scope === "peer" ? peer : null);
    return { released: r.changes };
  }

  openHolds(): { scope: string; peer: string | null; reason: string; since: string }[] {
    return this.db.prepare("SELECT scope, peer, reason, since FROM obs_hold WHERE project_id = ? AND released_at IS NULL ORDER BY id").all(this.projectId) as never;
  }

  /** True while the project or the named session is held. */
  isHeld(name?: string | null): boolean {
    return this.db.prepare("SELECT 1 FROM obs_hold WHERE project_id = ? AND released_at IS NULL AND (scope = 'project' OR (scope = 'peer' AND peer = ?)) LIMIT 1").get(this.projectId, name ?? null) !== undefined;
  }

  /** The latest release of a hold covering the session (or the project), or null: clocks start from it. */
  private lastRelease(name: string): string | null {
    const r = this.db.prepare("SELECT MAX(released_at) AS at FROM obs_hold WHERE project_id = ? AND released_at IS NOT NULL AND (scope = 'project' OR peer = ?)").get(this.projectId, name) as { at: string | null };
    return r.at;
  }

  private isOpen(rule: string, peer: string): boolean {
    return this.db.prepare("SELECT 1 FROM obs_alert WHERE project_id = ? AND rule = ? AND peer = ? AND status = 'open'").get(this.projectId, rule, peer) !== undefined;
  }

  private clear(rule: string, peer: string, at: string): void {
    this.db.prepare("UPDATE obs_alert SET status = 'cleared', cleared_at = ? WHERE project_id = ? AND rule = ? AND peer = ? AND status = 'open'").run(at, this.projectId, rule, peer);
  }

  /** One message in a coder's conversation: writes the typed interval and runs the interval rules. */
  private message(coder: string, role: "D" | "C", delegator: string, at: string, closed = true): void {
    const prev = this.db.prepare("SELECT role, at FROM obs_message WHERE project_id = ? AND coder = ? ORDER BY id DESC LIMIT 1").get(this.projectId, coder) as { role: "D" | "C"; at: string } | undefined;
    this.db.prepare("INSERT INTO obs_message (project_id, coder, role, delegator, at, closed) VALUES (?, ?, ?, ?, ?, ?)").run(this.projectId, coder, role, delegator, at, closed ? 1 : 0);
    if (role === "D" && prev?.role === "D") { // no interval: Delegator, Delegator is ignored, but a longer run is interference
      const recent = this.db.prepare("SELECT role FROM obs_message WHERE project_id = ? AND coder = ? ORDER BY id DESC LIMIT 64").all(this.projectId, coder) as { role: string }[];
      const firstC = recent.findIndex((m) => m.role === "C");
      const run = firstC === -1 ? recent.length : firstC;
      if (run >= this.setting("ddd_limit") && !this.isOpen("ddd", coder)) {
        this.fireEnv("ddd", "INTERFERENCE", delegator, coder, { messages_in_a_row: run }, at);
      }
      return;
    }
    if (prev && Date.parse(at) >= Date.parse(prev.at)) this.interval(coder, delegator, `${prev.role}-${role}` as "D-C" | "C-C" | "C-D", prev.at, at);   // a message recorded out of order has no meaningful timing
    if (role === "C") { this.clear("ddd", coder, at); this.clear("silent", coder, at); }
  }

  private interval(coder: string, delegator: string, kind: "D-C" | "C-C" | "C-D", start: string, end: string): void {
    const s = seconds(start, end);
    if (kind === "C-D") { // the delegator's reaction time: logged and charted, not judged against the coder's band
      this.db.prepare("INSERT INTO obs_interval (project_id, coder, delegator, kind, started_at, ended_at, seconds) VALUES (?, ?, ?, ?, ?, ?, ?)").run(this.projectId, coder, delegator, kind, start, end, s);
      const capNow = this.capOf(coder), runN = this.setting("supervisor_slow_run");
      const lastReactions = this.db.prepare("SELECT seconds FROM obs_interval WHERE project_id = ? AND coder = ? AND kind = 'C-D' ORDER BY id DESC LIMIT ?").all(this.projectId, coder, runN) as { seconds: number }[];
      if (lastReactions.length === runN && lastReactions.every((r) => r.seconds > capNow.max)) { if (!this.isOpen("supervisor_slow", coder)) this.fireEnv("supervisor_slow", "SUPERVISOR_SLOW", delegator, coder, { reactions_over_band: runN, latest_min: +(s / 60).toFixed(1), band_max_min: +(capNow.max / 60).toFixed(1) }, end); }
      else this.clear("supervisor_slow", coder, end);
      return;
    }
    const cap = this.capOf(coder);
    const band = s < cap.min ? "below" : s > cap.max ? "above" : "in";
    const early = band === "in" && s < this.setting("early_below_s") ? 1 : 0;
    const inhibited = this.isOpen("ddd", coder) ? 1 : 0; // same coder, this window only: the delegator's interference explains the timing (REGISTER row 9)
    this.db.prepare("INSERT INTO obs_interval (project_id, coder, delegator, kind, started_at, ended_at, seconds, band, early, inhibited) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(this.projectId, coder, delegator, kind, start, end, s, band, early, inhibited);
    if (inhibited) return;

    const recent = this.db.prepare(`SELECT band, early, seconds FROM obs_interval WHERE project_id = ? AND coder = ? AND band IS NOT NULL AND inhibited = 0 ORDER BY id DESC LIMIT ?`)
      .all(this.projectId, coder, Math.max(this.setting("early_window"), this.setting("oob_run"), this.setting("clear_after"))) as { band: string; early: number; seconds: number }[];
    const run = this.setting("oob_run");
    const last = recent.slice(0, run);
    if (band !== "in" && last.length === run && last.every((r) => r.band === band) && !this.isOpen("out_of_band", coder) && !(band === "above" && (this.isOpen("silent", coder) || this.isOpen("supervisor_slow", coder)))) {   // a silent coder or a slow supervisor already explains a late reply
      this.fireEnv("out_of_band", band === "above" ? "TOO_INDEPENDENT" : "TOO_DEPENDENT", delegator, coder, { intervals_in_a_row: run, latest_min: +(s / 60).toFixed(1), band: `${+(cap.min / 60).toFixed(1)}-${+(cap.max / 60).toFixed(1)}m` }, end);
    }
    const window = recent.slice(0, this.setting("early_window"));
    const earlyCount = window.filter((r) => r.early === 1).length;
    if (earlyCount >= this.setting("early_count") && !this.isOpen("early_often", coder)) {
      this.fireEnv("early_often", "TOO_DEPENDENT", delegator, coder, { early_reports: earlyCount, of_last: window.length }, end);
    }
    const settled = recent.slice(0, this.setting("clear_after"));
    if (settled.length === this.setting("clear_after")) {
      if (settled.every((r) => r.band === "in")) this.clear("out_of_band", coder, end);
      if (settled.every((r) => r.early === 0)) this.clear("early_often", coder, end);
    }
  }

  /** A delegation through send_message. The returned warnings are the send_message tool result, one merged block rather than one alert each. */
  recordSend(input: { delegator: string; peer: string; refs: Ref[]; at?: string; requires_no_commits?: boolean }): SendResult {
    const at = iso(input.at);
    const { delegator, peer } = input;
    const refs = [...new Map(input.refs.map((r) => [`${r.doc}\u0000${r.uuid}`, r])).values()]; // a passage listed twice is one assignment
    const boxes = this.checkSets(refs);
    const run = this.db.transaction((): SendResult => {
      this.ensurePeer(peer);
      const warnings: string[] = [];
      const groups: { no: number | null; desc: string | null; kind: string; items: Ref[] }[] = boxes.length ? boxes.map((b) => ({ no: b.no, desc: b.desc, kind: b.kind, items: refs.filter((r) => r.box === b.no) })) : [{ no: null, desc: null, kind: "flat", items: refs }];
      const sendIds: number[] = [], codeIds: number[] = [];
      for (const g of groups) {
        // Every set is its own send, tied to the first one by group_id.
        const send = this.db.prepare("INSERT INTO obs_send (project_id, delegator, peer, ref_count, at, box_no, box_desc, group_id, requires_no_commits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(this.projectId, delegator, peer, g.items.length, at, g.no, g.desc, sendIds[0] ?? null, input.requires_no_commits === false ? 0 : 1);
        const sendId = Number(send.lastInsertRowid);
        if (!sendIds.length) this.db.prepare("UPDATE obs_send SET group_id = ? WHERE id = ?").run(sendId, sendId);
        sendIds.push(sendId);
        if (g.kind === "code") codeIds.push(sendId);
        for (const r of g.items) {
          const prior = this.db.prepare("SELECT at FROM obs_assignment WHERE project_id = ? AND peer = ? AND doc = ? AND uuid = ? ORDER BY id ASC LIMIT 1").get(this.projectId, peer, r.doc, r.uuid) as { at: string } | undefined;
          if (prior) {
            this.db.prepare("UPDATE obs_assignment SET superseded_at = ? WHERE project_id = ? AND peer = ? AND doc = ? AND uuid = ? AND matched_read_id IS NULL AND superseded_at IS NULL").run(at, this.projectId, peer, r.doc, r.uuid);
            warnings.push(`Re-assigned ${short(r)} to ${peer} (first assigned ${prior.at}): ${peer} must re-read it; earlier reads do not count.`);
          }
          this.db.prepare("INSERT INTO obs_assignment (project_id, send_id, delegator, peer, doc, uuid, at, desrc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(this.projectId, sendId, delegator, peer, r.doc, r.uuid, at, r.desrc ?? null);
        }
      }
      this.message(peer, "D", delegator, at);
      for (const r of ["no_final_report", "wrong_end", "no_commit"]) this.clear(r, peer, at);
      this.db.prepare("UPDATE obs_peer SET idle_alert_at = NULL WHERE project_id = ? AND name = ?").run(this.projectId, peer);   // a new delegation is a new chance for the coder to end it
      this.emptyStreak(delegator, peer, refs.length, at);
      const count = (this.db.prepare("SELECT COUNT(DISTINCT COALESCE(group_id, id)) AS n FROM obs_send WHERE project_id = ? AND delegator = ?").get(this.projectId, delegator) as { n: number }).n;
      // The digests and the rule alerts reach the delegator as a peer message (pendingAlerts); only the re-assignment warnings stay in this tool result.
      if (count % this.setting("type2_every") === 0) { const d = this.type2Digest(delegator, at); if (d) this.fire("type2", delegator, null, d, at, { code: "UNREAD_ASSIGNED", fields: { assignment_ids: this.lastDigestIds.join(",") } }); }
      if (count % this.setting("type1_every") === 0) { const d = this.type1Digest(delegator, at); if (d) this.fire("type1", delegator, null, d, at, { code: "READ_UNASSIGNED" }); }
      return { send_id: sendIds[0]!, send_ids: sendIds, code_send_ids: codeIds, warnings };
    });
    return run.immediate();
  }

  /** The sets of one message: every reference of a set carries its number and description; a set is all code sections or all research passages; at most three of each kind; a description of at least 15 characters and a desrc of at least 5 on every item. No set at all is the old flat list. */
  private checkSets(refs: Ref[]): { no: number; desc: string; kind: "code" | "research" }[] {
    const by = new Map<number, Ref[]>();
    for (const r of refs) if (r.box !== undefined) by.set(r.box, [...(by.get(r.box) ?? []), r]);
    if (by.size && refs.some((r) => r.box === undefined)) throw new UserError("a message lists its references either in sets or flat, not both: every reference needs its set");
    const out: { no: number; desc: string; kind: "code" | "research" }[] = [];
    for (const [no, items] of [...by].sort((a, b) => a[0] - b[0])) {
      const desc = visibleText(items[0]!.box_desc);
      if (!hasText(desc, 15)) throw new UserError(`set ${no} needs a description of at least 15 characters: what this set of references is for`);
      if (items.some((r) => visibleText(r.box_desc) !== desc)) throw new UserError(`set ${no} has two different descriptions`);
      for (const r of items) if (!hasText(r.desrc, 5)) throw new UserError(`reference ${short(r)} in set ${no} needs a desrc of at least 5 characters: why this passage`);
      const kinds = new Set(items.map((r) => (isCodeDoc(r.doc) ? "code" : "research")));
      if (kinds.size > 1) throw new UserError(`set ${no} mixes code sections and research passages: a set is one Code attempt or one Research Reading`);
      out.push({ no, desc, kind: [...kinds][0] as "code" | "research" });
    }
    for (const kind of ["code", "research"] as const) if (out.filter((o) => o.kind === kind).length > MAX_SETS_PER_KIND) throw new UserError(`a message may carry at most ${MAX_SETS_PER_KIND} ${kind === "code" ? "Code attempts (sets of code sections)" : "Research Readings (sets of research passages)"}`);
    return out;
  }

  private emptyStreak(delegator: string, peer: string, refCount: number, at: string): void {
    if (refCount > 0) { this.clear("empty_refs", peer, at); return; }
    const recent = this.db.prepare("SELECT ref_count FROM obs_send WHERE project_id = ? AND peer = ? ORDER BY id DESC LIMIT 64").all(this.projectId, peer) as { ref_count: number }[];
    const firstFull = recent.findIndex((s) => s.ref_count > 0);
    const streak = firstFull === -1 ? recent.length : firstFull;
    if (streak >= this.setting("empty_limit") && !this.isOpen("empty_refs", peer)) {
      this.fireEnv("empty_refs", "EMPTY_REFS", delegator, peer, { delegations_in_a_row: streak }, at);
    }
  }

  private lastDigestIds: number[] = [];
  private type2Digest(delegator: string, at: string): string | null {
    const open = this.db.prepare(`SELECT id, peer, doc, uuid, at, escalated_at, digested_at FROM obs_assignment WHERE project_id = ? AND delegator = ? AND matched_read_id IS NULL AND superseded_at IS NULL ORDER BY id`).all(this.projectId, delegator) as OpenAssignment[];
    if (open.length === 0) return null;
    // A re-assignment creates a new row for the same passage: it is not news, and a message must not list a passage twice.
    const key = (a: { peer: string; doc: string; uuid: string }) => `${a.peer}\u0000${a.doc}\u0000${a.uuid}`;
    const seen = new Set((this.db.prepare("SELECT DISTINCT peer, doc, uuid FROM obs_assignment WHERE project_id = ? AND delegator = ? AND digested_at IS NOT NULL").all(this.projectId, delegator) as { peer: string; doc: string; uuid: string }[]).map(key));
    const fresh = open.filter((a) => { if (a.digested_at !== null || seen.has(key(a))) return false; seen.add(key(a)); return true; });
    if (fresh.length === 0 && this.db.prepare("SELECT 1 FROM obs_alert WHERE project_id = ? AND delegator = ? AND rule = 'type2' AND sent_at IS NULL").get(this.projectId, delegator)) return null; // the unsent digest already says it
    const parts: string[] = [];
    for (const peer of new Set(fresh.map((a) => a.peer))) {
      const mine = fresh.filter((a) => a.peer === peer);
      const wait = Math.max(...mine.map((a) => seconds(a.at, at)));
      parts.push(`${peer}: ${listed(mine.map(short))} (${wait < 60 ? "just assigned" : `waiting up to ${minutes(wait)}`})`);
    }
    const unchanged = open.length - fresh.length;
    if (unchanged > 0) parts.push(`${unchanged} still unread from earlier digests`);
    const ignored = open.filter((a) => a.escalated_at !== null);
    for (const peer of new Set(ignored.map((a) => a.peer))) parts.push(`${peer} did not read after its reminders (${ignored.filter((a) => a.peer === peer).length})`);
    const mark = this.db.prepare("UPDATE obs_assignment SET digested_at = ? WHERE id = ?");
    for (const a of open) if (a.digested_at === null) mark.run(at, a.id);
    this.lastDigestIds = open.map((a) => a.id);
    return `Unmatched Type II, assigned but unread. ${parts.join("; ")}. ${TYPE2_WARNING}`;
  }

  private type1Digest(delegator: string, at: string): string | null {
    const rows = this.db.prepare("SELECT id, peer, doc, uuid FROM obs_read WHERE project_id = ? AND unassigned = 1 AND reported_at IS NULL AND (delegator = ? OR (delegator IS NULL AND peer IN (SELECT peer FROM obs_send WHERE project_id = ? AND delegator = ?))) ORDER BY id").all(this.projectId, delegator, this.projectId, delegator) as { id: number; peer: string; doc: string; uuid: string }[];
    if (rows.length === 0) return null;
    const parts: string[] = [];
    for (const peer of new Set(rows.map((r) => r.peer))) parts.push(`${peer}: ${listed([...new Set(rows.filter((r) => r.peer === peer).map(short))])}`);
    const mark = this.db.prepare("UPDATE obs_read SET reported_at = ?, delegator = ? WHERE id = ?");
    for (const r of rows) mark.run(at, delegator, r.id);
    return `Unmatched Type I, read with no assignment. ${parts.join("; ")}. ${TYPE1_WARNING}`;
  }

  /** Every alert waiting to reach its delegator, whether it is still open or has cleared since (a cleared one is delivered once, marked resolved), merged into one numbered block per delegator: most severe first, at most 16 shown in full, the rest listed inline. */
  /** A Type II digest was raised while passages were unread; at delivery it is "resolved" when every passage it listed has been read (or replaced) since (live finding 2026-11-14). */
  private digestResolved(rule: string, fieldsJson: string | null): boolean {
    if (rule !== "type2" || !fieldsJson) return false;
    let ids: number[] = [];
    try { ids = String((JSON.parse(fieldsJson) as { assignment_ids?: string }).assignment_ids ?? "").split(",").filter(Boolean).map(Number); } catch { return false; }
    if (!ids.length) return false;
    const open = this.db.prepare(`SELECT COUNT(*) AS n FROM obs_assignment WHERE id IN (${ids.map(() => "?").join(",")}) AND matched_read_id IS NULL AND superseded_at IS NULL`).get(...ids) as { n: number };
    return open.n === 0;
  }

  pendingAlerts(): { delegator: string; ids: number[]; text: string }[] {
    const rows = this.db.prepare("SELECT id, rule, delegator, peer, body, status, family, code, severity, action, fields_json FROM obs_alert WHERE project_id = ? AND delegator IS NOT NULL AND sent_at IS NULL AND rule NOT LIKE 'pb\\_%' ESCAPE '\\' ORDER BY id").all(this.projectId) as { id: number; rule: string; delegator: string; peer: string | null; body: string; status: string; family: string | null; code: string | null; severity: string | null; action: string | null; fields_json: string | null }[];
    const counts = this.openCounts();
    const out: { delegator: string; ids: number[]; text: string }[] = [];
    for (const delegator of new Set(rows.map((r) => r.delegator))) {
      const mine = rows.filter((r) => r.delegator === delegator);
      const lines: AlertLine[] = mine.map((r) => {
        const sev = (r.severity as Severity | null) ?? "decide";
        const structured = r.family && r.code && r.action && r.fields_json && !["attempt", "attempt_note", "type1", "type2"].includes(r.rule);
        if (structured) return { id: r.id, family: r.family as AlertLine["family"], code: r.code!, severity: sev, action: r.action!, coder: r.peer, fields: JSON.parse(r.fields_json!), resolved: r.status === "cleared" };
        const title = ALERT_TITLES[r.rule] ?? r.rule;
        return { id: r.id, family: (r.family as AlertLine["family"]) ?? "DOC", code: r.code ?? r.rule, severity: sev, action: r.action ?? "READ", coder: r.peer, fields: {}, text: (r.status === "cleared" || this.digestResolved(r.rule, r.fields_json)) ? `[${sev}, resolved] ${title}${r.peer ? ` (${sanitize(r.peer)})` : ""}\nThis has cleared since it was raised; it is listed once so nothing is hidden.\n${r.body}` : `[${sev}] ${title}${r.peer ? ` (${sanitize(r.peer)})` : ""}\n${r.body}` };
      });
      const tools = mine.some((r) => r.rule === "attempt" || r.rule === "attempt_note") ? `\n\n${ATTEMPT_TOOLS}` : "";
      out.push({ delegator, ids: mine.map((r) => r.id), text: `Project alert for ${sanitize(delegator)}, ${mine.length} item${mine.length > 1 ? "s" : ""}\n\n${renderBlock(lines, counts)}${tools}` });
    }
    return out;
  }

  /** Open alerts per severity: the workflow alerts here plus the Code attempts still waiting for a decision. */
  openCounts(): { actNow: number; decide: number; note: number } {
    const rows = this.db.prepare("SELECT severity, COUNT(*) AS n FROM obs_alert WHERE project_id = ? AND status = 'open' AND severity IS NOT NULL GROUP BY severity").all(this.projectId) as { severity: Severity; n: number }[];
    const c = { actNow: 0, decide: 0, note: 0 };
    for (const r of rows) { if (r.severity === "act-now") c.actNow += r.n; else if (r.severity === "decide") c.decide += r.n; else c.note += r.n; }
    const att = this.db.prepare("SELECT COUNT(*) AS n FROM code_attempt WHERE project_id = ? AND ended_at IS NOT NULL AND superseded_by IS NULL AND verdict = 'in_queue' AND NOT (a_lines > 0 AND u_lines = 0 AND x_lines = 0) AND (a_lines > 0 OR x_lines > 0)").get(this.projectId) as { n: number };
    c.decide += att.n;
    return c;
  }

  /** The open workflow alerts (Timing and Document families, plus anything not yet acknowledged), most urgent first. */
  openAlerts(): { id: number; family: string | null; code: string | null; severity: string | null; action: string | null; coder: string | null; text: string; at: string; fields: unknown }[] {
    const rank = (v: string | null) => (v === "act-now" ? 0 : v === "decide" ? 1 : 2);
    const rows = this.db.prepare("SELECT id, family, code, severity, action, peer, body, at, fields_json FROM obs_alert WHERE project_id = ? AND status = 'open' AND rule NOT IN ('attempt', 'attempt_note') AND rule NOT LIKE 'pb\\_%' ESCAPE '\\' ORDER BY id").all(this.projectId) as { id: number; family: string | null; code: string | null; severity: string | null; action: string | null; peer: string | null; body: string; at: string; fields_json: string | null }[];
    return rows.map((r) => ({ id: r.id, family: r.family, code: r.code, severity: r.severity, action: r.action, coder: r.peer, text: r.body, at: r.at, fields: r.fields_json ? JSON.parse(r.fields_json) : {} })).sort((a, b) => rank(a.severity) - rank(b.severity) || a.id - b.id);
  }

  /** The manager closes a workflow alert and says why and what it did. */
  ackAlert(id: number, reason: string, actionTaken: string, at?: string): { id: number; result: string } {
    if (reason.trim().length < 15) throw new UserError("give the reason in at least 15 characters: what you checked and why you decided so");
    const row = this.db.prepare("SELECT id, status, acked_at, sent_at, at, rule FROM obs_alert WHERE project_id = ? AND id = ?").get(this.projectId, id) as { id: number; status: string; acked_at: string | null; sent_at: string | null; at: string; rule: string } | undefined;
    if (!row) throw new UserError(`no alert ${id} in this project`);
    if (row.acked_at) return { id, result: "already acknowledged" };
    // Every alert reaches the Creator through the Development channel: an alert not yet delivered cannot be closed from another source, such as a database poll.
    // After ten minutes undelivered (the channel is down) it can be closed anyway.
    if (at === undefined && row.sent_at === null && !row.rule.startsWith("pb_") && row.status === "open" && Date.now() - Date.parse(row.at) < 10 * 60_000) throw new UserError(`alert ${id} has not reached you through the Development channel yet (raised ${Math.round((Date.now() - Date.parse(row.at)) / 1000)} s ago); its message is on the way. Close it when the message arrives. An undelivered alert can be closed after 10 minutes.`);
    const when = iso(at);
    this.db.prepare("UPDATE obs_alert SET status = 'cleared', cleared_at = COALESCE(cleared_at, ?), acked_at = ?, ack_reason = ?, action_taken = ? WHERE project_id = ? AND id = ?").run(when, when, reason.trim().slice(0, 1000), actionTaken.slice(0, 200), this.projectId, id);
    return { id, result: row.status === "open" ? "closed with your reason" : "already cleared by the system; your reason is recorded" };
  }

  /** What each coder has been assigned and not read, and what it read without an assignment: shown with the queue so nothing about reading is hidden. */
  readingState(): { coder: string; unread_assigned: number; read_unassigned: number }[] {
    return this.db.prepare(`SELECT p.name AS coder,
      (SELECT COUNT(*) FROM obs_assignment a WHERE a.project_id = p.project_id AND a.peer = p.name AND a.matched_read_id IS NULL AND a.superseded_at IS NULL) AS unread_assigned,
      (SELECT COUNT(*) FROM obs_read r WHERE r.project_id = p.project_id AND r.peer = p.name AND r.unassigned = 1) AS read_unassigned
      FROM obs_peer p WHERE p.project_id = ? ORDER BY p.name`).all(this.projectId) as never;
  }

  /** Called only after the message was delivered, so a failed send is retried. A digest has nothing to clear later, so it closes here. */
  markAlertsDelivered(ids: number[], at?: string): void {
    const when = iso(at);
    const mark = this.db.prepare("UPDATE obs_alert SET sent_at = ?, status = CASE WHEN rule IN ('type1', 'type2', 'attempt', 'attempt_note') THEN 'cleared' ELSE status END, cleared_at = CASE WHEN rule IN ('type1', 'type2', 'attempt', 'attempt_note') THEN ? ELSE cleared_at END WHERE project_id = ? AND id = ?");
    this.db.transaction(() => { for (const id of ids) mark.run(when, when, this.projectId, id); }).immediate();
  }

  /** A coder's message back to the delegator that last sent it work. Messages between coders are not part of the delegation conversation. */
  recordReply(input: { from: string; to: string; at?: string; closed?: boolean }): boolean {
    const at = iso(input.at);
    // One channel per Authority and Obeyer pair: a reply is recorded for any Authority that has sent to this coder, not only the latest.
    const last = this.db.prepare("SELECT delegator FROM obs_send WHERE project_id = ? AND peer = ? AND delegator = ? ORDER BY id DESC LIMIT 1").get(this.projectId, input.from, input.to) as { delegator: string } | undefined;
    if (!last) return false;
    const closed = input.closed !== false;
    this.db.transaction(() => { this.message(input.from, "C", last.delegator, at, closed); if (closed) this.clear("no_final_report", input.from, at); }).immediate();
    return true;
  }

  /** A peer was compacted (compact_after_usage_limit, or any compaction of it): everything it had read is unread again. For each assigned reference that is currently read and has no open assignment, a fresh open assignment is added; history is kept. Returns how many references went back to unread. Idempotent. */
  resetReads(peer: string, at?: string): number {
    const when = iso(at);
    return Number(this.db.prepare(`INSERT INTO obs_assignment (project_id, send_id, delegator, peer, doc, uuid, at, desrc)
      SELECT a.project_id, a.send_id, a.delegator, a.peer, a.doc, a.uuid, ?, a.desrc FROM obs_assignment a
      WHERE a.project_id = ? AND a.peer = ? AND a.superseded_at IS NULL AND a.matched_read_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM obs_assignment b WHERE b.project_id = a.project_id AND b.peer = a.peer AND b.doc = a.doc AND b.uuid = a.uuid AND b.matched_read_id IS NULL AND b.superseded_at IS NULL)
      GROUP BY a.doc, a.uuid`).run(when, this.projectId, peer).changes);
  }

  /** The coder's assigned readings that nothing has read yet (open, not replaced by a newer assignment), oldest first. An assignment whose reminders ran out is still unread, so it is listed too. The send gate refuses every message from a coder while this is not empty. */
  /** True when DOC~UUID was assigned to this peer by a delegation (read or not, not replaced). A UUID cut to 8 or more characters matches the start of the assigned one. */
  isAssigned(peer: string, doc: string, uuid: string): boolean {
    if (uuid.length < 8) return false;
    return !!this.db.prepare("SELECT 1 FROM obs_assignment WHERE project_id = ? AND peer = ? AND doc = ? AND superseded_at IS NULL AND (lower(uuid) = ? OR substr(lower(uuid), 1, ?) = ?) LIMIT 1")
      .get(this.projectId, peer, doc, uuid, uuid.length, uuid);
  }

  unreadAssignments(peer: string): { doc: string; uuid: string; at: string }[] {
    return this.db.prepare("SELECT doc, uuid, at FROM obs_assignment WHERE project_id = ? AND peer = ? AND matched_read_id IS NULL AND superseded_at IS NULL ORDER BY id").all(this.projectId, peer) as { doc: string; uuid: string; at: string }[];
  }

  /** Every qr touch. A read and a verify on an assigned extraction are the touches that count; only a READ closes the assignment, a verify is recorded and leaves it open; a read of something never assigned is Type I. */
  recordRead(input: { peer?: string | null; verb: string; doc?: string | null; uuid?: string | null; ok: boolean; source: "cloud" | "local"; at?: string }): { id: number; matched: number; type1: boolean } {
    const at = iso(input.at);
    const peer = input.peer || null;
    const counts = peer !== null && input.ok && (input.verb === "read" || input.verb === "verify") && !!input.doc && !!input.uuid;
    const run = this.db.transaction(() => {
      if (peer) this.ensurePeer(peer);
      const delegator = peer ? (this.db.prepare("SELECT delegator FROM obs_send WHERE project_id = ? AND peer = ? ORDER BY id DESC LIMIT 1").get(this.projectId, peer) as { delegator: string } | undefined)?.delegator ?? null : null;
      const inserted = this.db.prepare("INSERT INTO obs_read (project_id, peer, verb, doc, uuid, ok, source, at, delegator) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(this.projectId, peer, input.verb, input.doc ?? null, input.uuid ?? null, input.ok ? 1 : 0, input.source, at, delegator);
      const id = Number(inserted.lastInsertRowid);
      if (!counts) return { id, matched: 0, type1: false };
      const open = this.db.prepare("SELECT id FROM obs_assignment WHERE project_id = ? AND peer = ? AND doc = ? AND uuid = ? AND matched_read_id IS NULL AND superseded_at IS NULL AND at <= ? ORDER BY id").all(this.projectId, peer, input.doc, input.uuid, at) as { id: number }[];
      if (open.length > 0) {
        // a passing verify is a read for the activity and for red, but only `qr read` is the EXACT read that closes an assigned Reading reference.
        if (input.verb !== "read") return { id, matched: 0, type1: false };
        const mark = this.db.prepare("UPDATE obs_assignment SET matched_read_id = ? WHERE id = ?");
        for (const a of open) mark.run(id, a.id);
        this.db.prepare("UPDATE obs_read SET matched_assignment_id = ? WHERE id = ?").run(open[0]!.id, id);
        return { id, matched: open.length, type1: false };
      }
      const any = this.db.prepare("SELECT id FROM obs_assignment WHERE project_id = ? AND peer = ? AND doc = ? AND uuid = ? ORDER BY id DESC LIMIT 1").get(this.projectId, peer, input.doc, input.uuid) as { id: number } | undefined;
      if (any) { // a repeat read of something it was assigned: matched, nothing new to close
        this.db.prepare("UPDATE obs_read SET matched_assignment_id = ? WHERE id = ?").run(any.id, id);
        return { id, matched: 0, type1: false };
      }
      this.db.prepare("UPDATE obs_read SET unassigned = 1 WHERE id = ?").run(id);
      return { id, matched: 0, type1: true };
    });
    const result = run.immediate();
    if (peer) this.rereadCheck(peer, at);
    return result;
  }

  /** The delegation of a coder: it begins with the first Authority message after the last CLOSING reply and is open until the Receiver's next closing reply (send_message closed=true). A coder whose last delegation was closed returns that one (closed: true). */
  private windowOf(peer: string, delegator: string): { begun: string; delegator: string; closed: boolean } | null {
    // Ordered by the time each message was SENT, then by insertion: a queued closing report that is recorded after the Authority's next delegation still belongs before it.
    const rows = (this.db.prepare("SELECT id, role, closed, at FROM obs_message WHERE project_id = ? AND coder = ? AND delegator = ?").all(this.projectId, peer, delegator) as { id: number; role: "D" | "C"; closed: number; at: string }[])
      .sort((x, y) => Date.parse(x.at) - Date.parse(y.at) || x.id - y.id);
    let lastD = -1;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.role === "D") { lastD = i; break; }
    if (lastD < 0) return null;
    const closed = rows.slice(lastD + 1).some((r) => r.role === "C" && r.closed === 1);
    let start = 0;
    for (let i = lastD - 1; i >= 0; i--) if (rows[i]!.role === "C" && rows[i]!.closed === 1) { start = i + 1; break; }
    const first = rows.slice(start).find((r) => r.role === "D");
    return first ? { begun: first.at, delegator, closed } : null;
  }

  /** Every Authority that has delegated to the coder, each with its own window (one channel per pair). */
  private windowsOf(peer: string): { begun: string; delegator: string; closed: boolean }[] {
    const ds = this.db.prepare("SELECT DISTINCT delegator FROM obs_message WHERE project_id = ? AND coder = ? AND role = 'D' ORDER BY delegator").all(this.projectId, peer) as { delegator: string }[];
    return ds.map((d) => this.windowOf(peer, d.delegator)).filter((w): w is NonNullable<typeof w> => w !== null);
  }

  /** The open delegation of a coder, or null when its channel is closed: who opened it and when. With `delegator` the answer is for that Authority's channel only; without it, the oldest open one. The daemon asks this before it lets a Receiver's send_message through. */
  openDelegation(peer: string, delegator?: string): { delegator: string; since: string } | null {
    const open = (delegator ? [this.windowOf(peer, delegator)] : this.windowsOf(peer)).filter((w): w is NonNullable<typeof w> => !!w && !w.closed).sort((x, y) => Date.parse(x.begun) - Date.parse(y.begun))[0];
    return open ? { delegator: open.delegator, since: open.begun } : null;
  }

  /** Whether commits of this coder are recorded here: a git branch is registered for it (the git gate records them). Without it, a missing commit is UNKNOWN, not none, and no NO_COMMIT is raised. */
  private commitRecording(peer: string): boolean {
    void peer; return false;
  }

  /**
   * The final-report rule for coders that are idle: Commit (optional), Action 1, ..., send_message must hold within the delegation (from its first message
   * until the coder's report; never across the whole transcript). A wrong end is told to the coder by project-alert-system (up to three times, 300 s apart, the first after 30 s
   * of idleness) and once to the Creator. A coder idle for more than 30 minutes is on hold and is not woken.
   */
  private finalReportCheck(idle: { peer: string; since: string }[], now: string): Reminder[] {
    const out: Reminder[] = [];
    for (const { peer, since } of idle) {
      // A held session is paused: no coder-side alert and no force-close while its hold is open. Its idle instant is answered after the release, because nothing is stamped here.
      if (this.isHeld(peer)) continue;
      if (seconds(since, now) > 1800) continue;
      const wins = this.windowsOf(peer);
      const open = wins.filter((x) => !x.closed).sort((x, y) => Date.parse(x.begun) - Date.parse(y.begun));
      // Every OPEN delegation (one per Authority) is owed; a closed delegation is owed nothing. Its channel is closed, so a coder alert telling it to send closed=true would be refused ("no open delegation"), and the alert would repeat.
      const cands = open;
      const bad: { w: (typeof cands)[number]; verdict: Exclude<EndVerdict, "ok">; flag: boolean; last: number }[] = [];
      const recording = this.commitRecording(peer);
      for (const w of cands) {
        const begun = w.begun;
        const flag = (this.db.prepare("SELECT requires_no_commits AS r FROM obs_send WHERE project_id = ? AND peer = ? AND delegator = ? ORDER BY id DESC LIMIT 1").get(this.projectId, peer, w.delegator) as { r: number } | undefined)?.r !== 0;
        // The delegation ends at its closing reply: a commit made afterwards belongs to no delegation.
        const closeAt = w.closed ? (this.db.prepare("SELECT MIN(at) AS at FROM obs_message WHERE project_id = ? AND coder = ? AND delegator = ? AND role = 'C' AND closed = 1 AND at >= ?").get(this.projectId, peer, w.delegator, begun) as { at: string | null }).at : null;
        const events: PoolEvent[] = [
          ...(this.db.prepare("SELECT committed_at AS at FROM code_commit WHERE project_id = ? AND author_session = ? AND committed_at >= ? AND (? IS NULL OR committed_at <= ?)").all(this.projectId, peer, begun, closeAt, closeAt) as { at: string }[]).map((c) => ({ kind: "commit" as const, at: c.at })),
          ...(this.db.prepare("SELECT at FROM obs_message WHERE project_id = ? AND coder = ? AND delegator = ? AND role = 'C' AND closed = 1 AND at >= ?").all(this.projectId, peer, w.delegator, begun) as { at: string }[]).map((m) => ({ kind: "message" as const, at: m.at })),
        ];
        const verdict = endPattern(flag, events);
        if (verdict === "ok") continue;
        bad.push({ w, verdict, flag, last: events.reduce((m, e) => Math.max(m, Date.parse(e.at)), Date.parse(begun)) });
      }
      // C2: the coder's channel is closed, so it gets no alert; the DELEGATOR is told once that the latest closed delegation required a commit and got none.
      // Only the latest closed window is checked (no backlog flood on deploy); a window is announced once (its begun instant is part of the rule name).
      const latestClosed = wins.filter((x) => x.closed).sort((x, y) => Date.parse(y.begun) - Date.parse(x.begun))[0];
      if (latestClosed) {
        const flagC = (this.db.prepare("SELECT requires_no_commits AS r FROM obs_send WHERE project_id = ? AND peer = ? AND delegator = ? ORDER BY id DESC LIMIT 1").get(this.projectId, peer, latestClosed.delegator) as { r: number } | undefined)?.r !== 0;
        const closeAtC = (this.db.prepare("SELECT MIN(at) AS at FROM obs_message WHERE project_id = ? AND coder = ? AND delegator = ? AND role = 'C' AND closed = 1 AND at >= ?").get(this.projectId, peer, latestClosed.delegator, latestClosed.begun) as { at: string | null }).at;
        const commitsC = (this.db.prepare("SELECT COUNT(*) AS n FROM code_commit WHERE project_id = ? AND author_session = ? AND committed_at >= ? AND (? IS NULL OR committed_at <= ?)").get(this.projectId, peer, latestClosed.begun, closeAtC, closeAtC) as { n: number }).n;
        const messagesC = (this.db.prepare("SELECT COUNT(*) AS n FROM obs_message WHERE project_id = ? AND coder = ? AND delegator = ? AND role = 'C' AND closed = 1 AND at >= ?").get(this.projectId, peer, latestClosed.delegator, latestClosed.begun) as { n: number }).n;
        const ruleC = `closed_no_commit:${latestClosed.begun}`;
        if (!flagC && messagesC > 0 && commitsC === 0 && recording && !this.isOpen(ruleC, peer)) {
          this.fireEnv(ruleC, "NO_COMMIT", latestClosed.delegator, peer, { delegation: sanitize(latestClosed.delegator, 60), closed: 1 }, now);
        }
      }
      if (!bad.length) { for (const r of ["no_final_report", "wrong_end", "no_commit"]) this.clear(r, peer, now); continue; }
      // Event-driven: an alert is the answer to an idle EVENT, never to a duration. `since` is the instant the coder went idle; it counts only when it lies after
      // everything the delegation has seen (the delegation, the coder's own messages and commits), and each idle instant is answered once.
      const lastEvent = Math.max(...bad.map((x) => x.last));
      if (!(Date.parse(since) > lastEvent)) continue;
      const st = this.db.prepare("SELECT idle_alert_at AS at FROM obs_peer WHERE project_id = ? AND name = ?").get(this.projectId, peer) as { at: string | null } | undefined;
      if (st?.at && Date.parse(since) <= Date.parse(st.at)) continue;   // this idle was already answered
      this.ensurePeer(peer);
      this.db.prepare("UPDATE obs_peer SET idle_alert_at = ? WHERE project_id = ? AND name = ?").run(since, this.projectId, peer);
      // One tracker per open delegation; every one of them moves by one on this idle fault. A tracker at its end (IDLE_ALERTS alerts sent) is escalated: the Creator is told, the channel is
      // closed at once (the coder can no longer answer it; its Code attempts stay for the Creator) and the tracker is dropped. The coder keeps being alerted while any tracker is still running.
      const items: { w: (typeof bad)[number]["w"]; verdict: Exclude<EndVerdict, "ok">; flag: boolean; n: number }[] = [];
      for (const x of bad) {
        const t = this.db.prepare("SELECT alerts AS n FROM obs_idle_tracker WHERE project_id = ? AND peer = ? AND delegator = ? AND begun = ?").get(this.projectId, peer, x.w.delegator, x.w.begun) as { n: number } | undefined;
        const n = t?.n ?? 0;
        if (n >= IDLE_ALERTS) {
          this.db.prepare("DELETE FROM obs_idle_tracker WHERE project_id = ? AND peer = ? AND delegator = ? AND begun = ?").run(this.projectId, peer, x.w.delegator, x.w.begun);
          this.db.prepare("INSERT INTO obs_message (project_id, coder, role, delegator, at, closed) VALUES (?, ?, 'C', ?, ?, 1)").run(this.projectId, peer, x.w.delegator, now);
          releaseHoldsDb(this.db, this.projectId, peer, "stopped", now);   // the delegation is closed: the coder's atomic tasks float again
          this.fireEnv("delegation_force_closed", "DELEGATION_FORCE_CLOSED", x.w.delegator, peer, { closed_without_report: 1, alerts_sent: IDLE_ALERTS }, now);
          continue;
        }
        this.db.prepare("INSERT INTO obs_idle_tracker (project_id, peer, delegator, begun, alerts) VALUES (?, ?, ?, ?, ?) ON CONFLICT (project_id, peer, delegator, begun) DO UPDATE SET alerts = excluded.alerts").run(this.projectId, peer, x.w.delegator, x.w.begun, n + 1);
        items.push({ w: x.w, verdict: x.verdict, flag: x.flag, n: n + 1 });
      }
      if (!items.length) continue;
      // One message for every open delegation, oldest first, each with its own fault and its own count.
      out.push({ peer, refs: [], text: coderAlerts(peer, items.map((x) => ({ verdict: x.verdict, creator: x.w.delegator, requiresNoCommits: x.flag, n: x.n, max: IDLE_ALERTS, recorded: recording }))) });
    }
    return out;
  }

  // ---- Laboratory alerts: the Laboratory decides WHEN; these methods only store and read the envelope alerts. Rules starting `pb_` are for the peer, not the Creator. ----
  /** One envelope alert from the Laboratory. `extra` is trusted static guidance (never peer text) appended under the envelope line. Returns the alert id, or null when the pause (hold) swallowed it. */
  raiseLab(i: { rule: string; code: Code; delegator: string; peer: string | null; fields: Record<string, string | number>; at: string; extra?: string; severity?: Severity }): number | null {
    if (this.isHeld(i.peer) || this.isHeld(i.delegator)) return null;
    // One open PEER_UNREACHABLE per peer is a schema rule (unique index): a second writer racing the first is told no, not an error.
    try { this.fireEnv(i.rule, i.code, i.delegator, i.peer, i.fields, i.at, i.severity); } catch (e) { if (i.rule === "lab_peer_unreachable" && /UNIQUE constraint failed: obs_alert/.test((e as Error).message)) return null; throw e; }
    const id = Number((this.db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
    if (i.extra) this.db.prepare("UPDATE obs_alert SET body = body || char(10) || ? WHERE id = ?").run(i.extra, id);
    return id;
  }
  /** A refusal the peer already received in a tool response, kept as a closed alert so the Web UI can show it inside its Experiment attempt. */
  logLabDenial(i: { peer: string; code: string; attempt: number; message: string; at: string }): void {
    const c = (CODES as Record<string, { family: string; severity: string; action: string }>)[i.code];
    if (!c) return;
    this.db.prepare("INSERT INTO obs_alert (project_id, rule, delegator, peer, body, at, status, cleared_at, sent_at, family, code, severity, action, fields_json) VALUES (?, 'pb_refusal', ?, ?, ?, ?, 'cleared', ?, ?, ?, ?, ?, ?, ?)")
      .run(this.projectId, i.peer, i.peer, i.message.slice(0, 4000), i.at, i.at, i.at, c.family, i.code, c.severity, c.action, JSON.stringify({ attempt: i.attempt }));
  }
  isLabOpen(rule: string, peer: string): boolean { return this.isOpen(rule, peer); }
  clearLab(rule: string, peer: string, at: string): void { this.clear(rule, peer, at); }
  /** The open alerts addressed to one peer (pull path: my_alerts). */
  peerAlerts(peer: string): { id: number; code: string | null; text: string; at: string; delivered: boolean }[] {
    return (this.db.prepare("SELECT id, code, body, at, sent_at FROM obs_alert WHERE project_id = ? AND rule LIKE 'pb\\_%' ESCAPE '\\' AND peer = ? AND status = 'open' ORDER BY id").all(this.projectId, peer) as { id: number; code: string | null; body: string; at: string; sent_at: string | null }[])
      .map((r) => ({ id: r.id, code: r.code, text: r.body, at: r.at, delivered: r.sent_at !== null }));
  }
  /** Peer-bound alerts not yet sent into the peer's frame (push path, read by peer-mcp). */
  undeliveredPeerAlerts(): { id: number; peer: string; text: string }[] {
    return this.db.prepare("SELECT id, peer, body AS text FROM obs_alert WHERE project_id = ? AND rule LIKE 'pb\\_%' ESCAPE '\\' AND status = 'open' AND sent_at IS NULL ORDER BY id").all(this.projectId) as { id: number; peer: string; text: string }[];
  }
  markPeerAlertsDelivered(ids: number[], at: string): void {
    const m = this.db.prepare("UPDATE obs_alert SET sent_at = ? WHERE project_id = ? AND id = ? AND rule LIKE 'pb\\_%' ESCAPE '\\'");
    this.db.transaction(() => { for (const id of ids) m.run(at, this.projectId, id); }).immediate();
  }

  /** The shared parent layer: one row per delegation (obs_send) with its reading tasks and its Code attempt side by side. Read from the view, never stored; newest first. */
  delegations(peer?: string, limit = 50): { send_id: number; delegator: string; peer: string; at: string; reading_tasks: number; reading_matched: number; reading_unread: number; attempt_id: number | null; attempt_no: number | null; attempt_verdict: string | null; attempt_open: boolean | null; lines: { assigned: number; matched: number; unassigned_touched: number; assigned_untouched: number } }[] {
    const rows = this.db.prepare("SELECT * FROM v_delegation WHERE project_id = ? AND (? IS NULL OR peer = ?) ORDER BY send_id DESC LIMIT ?").all(this.projectId, peer ?? null, peer ?? null, Math.min(Math.max(limit, 1), 200)) as Record<string, number | string | null>[];
    return rows.map((r) => ({ send_id: r.send_id as number, delegator: r.delegator as string, peer: r.peer as string, at: r.at as string, reading_tasks: r.reading_tasks as number, reading_matched: r.reading_matched as number, reading_unread: r.reading_unread as number,
      attempt_id: (r.attempt_id as number | null), attempt_no: (r.attempt_no as number | null), attempt_verdict: (r.attempt_verdict as string | null), attempt_open: r.attempt_id === null ? null : r.attempt_ended_at === null,
      lines: { assigned: r.a_lines as number, matched: r.m_lines as number, unassigned_touched: r.x_lines as number, assigned_untouched: r.u_lines as number } }));
  }

  /** The authoritative commit check: a registered coder's recorded commits broke a rule of the git gate. One open alert per coder and rule; the Creator decides. */
  commitRuleAlert(delegator: string, coder: string, rule: "main" | "author" | "max_commits" | "unread" | "post_live" | "overlap", shas: string[], at: string = new Date().toISOString()): void {
    const name = `commit_rule:${rule}`;
    if (this.isOpen(name, coder) || shas.length === 0) return;
    this.fireEnv(name, "COMMIT_RULE_BROKEN", delegator, coder, { rule, count: shas.length, commits: shas.slice(0, 5).map((x) => sanitize(x.slice(0, 7), 7)).join(",") }, at);
  }

  /** The human decided on a held add_commits (the desktop app): the session that asked is told what happened. Ids and counts only. */
  commitDecision(delegator: string, coder: string, approval: string, decision: "approved" | "rejected" | "failed", recorded: number, postLiveRejected: number, at: string = new Date().toISOString()): void {
    this.fireEnv(`commit_decided:${approval.slice(0, 8)}`, "COMMIT_DECIDED", delegator, coder, { approval: sanitize(approval.slice(0, 8), 8), decision, recorded, post_live_rejected: postLiveRejected }, at);
  }

  /** The 20-second check: reminders for peers that are active right now. An idle peer gets nothing; reminders are limited per assignment (REGISTER row 2). */
  sweep(activePeers: string[], at?: string, idle: { peer: string; since: string }[] = []): Reminder[] {
    const now = iso(at);
    const grace = this.setting("grace_s");
    const repeat = this.setting("reminder_repeat_s");
    const max = this.setting("reminder_max");
    const run = this.db.transaction((): Reminder[] => {
      const out: Reminder[] = [];
      this.silentCheck(now);
      out.push(...this.finalReportCheck(idle, now));
      for (const peer of new Set(activePeers)) this.rereadCheck(peer, now);
      for (const peer of new Set(activePeers)) {
        const open = this.db.prepare("SELECT id, peer, doc, uuid, at, reminders_sent, last_reminded_at, escalated_at, digested_at FROM obs_assignment WHERE project_id = ? AND peer = ? AND matched_read_id IS NULL AND superseded_at IS NULL AND escalated_at IS NULL ORDER BY id").all(this.projectId, peer) as OpenAssignment[];
        const due: OpenAssignment[] = [];
        const exhausted: OpenAssignment[] = [];
        for (const a of open) {
          if (a.reminders_sent === 0) { if (seconds(a.at, now) >= grace) due.push(a); continue; }
          if (seconds(a.last_reminded_at!, now) < repeat) continue;
          (a.reminders_sent < max ? due : exhausted).push(a);
        }
        if (exhausted.length > 0) {
          const esc = this.db.prepare("UPDATE obs_assignment SET escalated_at = ? WHERE id = ?");
          for (const a of exhausted) esc.run(now, a.id);
          const who = (this.db.prepare("SELECT delegator FROM obs_assignment WHERE id = ?").get(exhausted[0]!.id) as { delegator: string }).delegator;
          if (!this.isOpen("reminders_ignored", peer)) this.fireEnv("reminders_ignored", "REMINDERS_IGNORED", who, peer, { reminders_ignored: max, unread: listed(exhausted.map(short)) }, now);
        }
        if (due.length > 0) {
          const mark = this.db.prepare("UPDATE obs_assignment SET reminders_sent = reminders_sent + 1, last_reminded_at = ? WHERE id = ?");
          for (const a of due) mark.run(now, a.id);
          out.push({ peer, refs: due.map((a) => ({ doc: a.doc, uuid: a.uuid })), text: `Reminder: you were assigned these extractions and no qr read of them has been seen. Read each with qr read <DOC~UUID> --work-hash <your work-hash> before you edit the code they describe, then reply with one line saying you did: ${listed(due.map((a) => { const sec = readSection(a.doc, a.uuid); return sec ? `${short(a)} (${pathTail(sec.path)})` : short(a); }))}` });
        }
      }
      return out;
    });
    return run.immediate();
  }

  /** Level-triggered timing: a coder that was delegated to and has not replied past its band maximum plus the grace is SILENT, whether or not any message arrived. Progress evidence = qr touches since the dispatch. */
  private silentCheck(now: string): void {
    const coders = this.db.prepare("SELECT DISTINCT coder FROM obs_message WHERE project_id = ?").all(this.projectId) as { coder: string }[];
    const grace = this.setting("silent_grace_s");
    for (const { coder } of coders) {
      const last = this.db.prepare("SELECT role, delegator, at FROM obs_message WHERE project_id = ? AND coder = ? ORDER BY id DESC LIMIT 1").get(this.projectId, coder) as { role: string; delegator: string; at: string };
      if (last.role !== "D") { this.clear("silent", coder, now); continue; }
      if (this.isHeld(coder) || this.isHeld(last.delegator)) continue;
      const rel = this.lastRelease(coder) ?? this.lastRelease(last.delegator);
      const cap = this.capOf(coder), waited = seconds(rel && rel > last.at ? rel : last.at, now);
      if (waited <= Math.max(cap.max + grace, this.setting("silent_floor_s")) || this.isOpen("silent", coder)) continue;
      const reads = (this.db.prepare("SELECT COUNT(*) AS n FROM obs_read WHERE project_id = ? AND peer = ? AND at > ?").get(this.projectId, coder, last.at) as { n: number }).n;
      this.fireEnv("silent", reads === 0 ? "SILENT_NO_PROGRESS" : "SILENT_WITH_PROGRESS", last.delegator, coder, { silent_min: +(waited / 60).toFixed(1), band: `${+(cap.min / 60).toFixed(1)}-${+(cap.max / 60).toFixed(1)}m`, reads_since_dispatch: reads }, now);
    }
    // Two or more coders going silent close together point at something they share: one alert for the group, the single alerts stay listed.
    const win = this.setting("shared_stall_window_s");
    const open = this.db.prepare("SELECT id, peer, delegator, at FROM obs_alert WHERE project_id = ? AND rule = 'silent' AND status = 'open' ORDER BY id").all(this.projectId) as { id: number; peer: string; delegator: string; at: string }[];
    if (open.length >= 2 && !this.db.prepare("SELECT 1 FROM obs_alert WHERE project_id = ? AND rule = 'shared_stall' AND status = 'open'").get(this.projectId)) {
      const group = open.filter((a) => Math.abs(seconds(a.at, open[open.length - 1]!.at)) <= win);
      if (group.length >= 2) this.fireEnv("shared_stall", "SHARED_STALL", group[0]!.delegator, null, { coders: group.map((g) => sanitize(g.peer, 30)).join(";"), count: group.length, within_s: win }, now);
    }
    if (open.length < 2) this.db.prepare("UPDATE obs_alert SET status = 'cleared', cleared_at = ? WHERE project_id = ? AND rule = 'shared_stall' AND status = 'open'").run(now, this.projectId);
  }

  /** Research reading while implementing. UNREAD_ON_EDIT: an assigned passage nobody read although the coder has edited lines since. REREAD_PASSAGES: a passage read earlier, then many lines edited since that read. */
  rereadCheck(peer: string, at?: string): void {
    const now = iso(at);
    const edits = this.db.prepare("SELECT ended_at, edit_lines FROM code_attempt WHERE project_id = ? AND peer = ? AND ended_at IS NOT NULL").all(this.projectId, peer) as { ended_at: string; edit_lines: number }[];
    if (edits.length === 0) { this.clear("unread_on_edit", peer, now); this.clear("reread", peer, now); return; }
    const editedSince = (t: string) => edits.filter((e) => e.ended_at > t).reduce((n, e) => n + e.edit_lines, 0);
    const delegator = (this.db.prepare("SELECT delegator FROM obs_send WHERE project_id = ? AND peer = ? ORDER BY id DESC LIMIT 1").get(this.projectId, peer) as { delegator: string } | undefined)?.delegator ?? null;
    if (delegator === null) return;
    const unread = (this.db.prepare("SELECT doc, uuid, at FROM obs_assignment WHERE project_id = ? AND peer = ? AND matched_read_id IS NULL AND superseded_at IS NULL ORDER BY id").all(this.projectId, peer) as { doc: string; uuid: string; at: string }[]).filter((a) => editedSince(a.at) > 0);
    if (unread.length === 0) this.clear("unread_on_edit", peer, now);
    else if (!this.isOpen("unread_on_edit", peer)) this.fireEnv("unread_on_edit", "UNREAD_ON_EDIT", delegator, peer, { passages: listed(unread.map(short)), count: unread.length, edited_lines_since: Math.max(...unread.map((a) => editedSince(a.at))) }, now);
    const reads = this.db.prepare("SELECT doc, uuid, MAX(at) AS at FROM obs_read WHERE project_id = ? AND peer = ? AND ok = 1 AND matched_assignment_id IS NOT NULL AND doc IS NOT NULL AND uuid IS NOT NULL GROUP BY doc, uuid").all(this.projectId, peer) as { doc: string; uuid: string; at: string }[];
    const limit = this.setting("reread_edit_lines");
    const stale = reads.map((r) => ({ r, n: editedSince(r.at) })).filter((x) => x.n >= limit);
    const total = edits.reduce((n, e) => n + e.edit_lines, 0);
    if (stale.length === 0) { this.clear("reread", peer, now); return; }
    if (this.isOpen("reread", peer)) return;
    const prev = this.db.prepare("SELECT fields_json FROM obs_alert WHERE project_id = ? AND rule = 'reread' AND peer = ? ORDER BY id DESC LIMIT 1").get(this.projectId, peer) as { fields_json: string | null } | undefined;
    const prevTotal = prev?.fields_json ? Number((JSON.parse(prev.fields_json) as { _edits_total?: number })._edits_total ?? 0) : null;
    if (prevTotal !== null && total - prevTotal < this.setting("reread_rearm_lines")) return;   // it was dealt with a moment ago: wait for more edits
    this.fireEnv("reread", "REREAD_PASSAGES", delegator, peer, { passages: listed(stale.map((x) => short(x.r))), count: stale.length, edited_lines_since: Math.max(...stale.map((x) => x.n)), threshold: limit, _edits_total: total }, now);
  }

  /** Stack 1: per-peer Matched against Unmatched (Type I and Type II), all peers in one data set. */
  /** Red, loosened: every reading behaviour that is not a plain exact read of an assigned passage, so the Creator can adjust the scope. One reason per touch, first match wins:
   *  blocked (a refused direct access to a registered folder), failed (a read or verify that did not pass), unattributed (a passed read or verify nobody can be named for), unassigned (a passage the peer was never assigned: Type I),
   *  verify_only (a passing verify of an assigned passage: it is recorded and leaves the assignment open). Counts are for the whole project; `recent` is the last 50. */
  redEvents(vis: Visible | null = null): { counts: Record<string, number>; recent: { id: number; reason: string; peer: string | null; verb: string; doc: string | null; uuid: string | null; at: string }[] } {
    const reason = `CASE WHEN verb = 'blocked' THEN 'blocked' WHEN verb IN ('read', 'verify') AND ok = 0 THEN 'failed' WHEN verb IN ('read', 'verify') AND peer IS NULL THEN 'unattributed'
      WHEN unassigned = 1 THEN 'unassigned' WHEN verb = 'verify' AND matched_assignment_id IS NULL AND doc IS NOT NULL THEN 'verify_only' END`;
    const counts: Record<string, number> = { blocked: 0, failed: 0, unattributed: 0, unassigned: 0, verify_only: 0 };
    for (const r of this.db.prepare(`SELECT reason, peer, COUNT(*) AS n FROM (SELECT ${reason} AS reason, peer FROM obs_read WHERE project_id = ?) WHERE reason IS NOT NULL GROUP BY reason, peer`).all(this.projectId) as { reason: string; peer: string | null; n: number }[]) if (!vis || r.peer === null || vis.coder(r.peer)) counts[r.reason] = (counts[r.reason] ?? 0) + r.n;   // once sessions are invited, another coder's red events are not shown
    const recent = this.db.prepare(`SELECT id, reason, peer, verb, doc, uuid, at FROM (SELECT id, ${reason} AS reason, peer, verb, doc, uuid, at FROM obs_read WHERE project_id = ?) WHERE reason IS NOT NULL ORDER BY id DESC LIMIT 50`).all(this.projectId) as { peer: string | null }[];
    return { counts, recent: (vis ? recent.filter((r) => r.peer === null || vis.coder(r.peer)) : recent) as never };
  }

  readingData(selected?: string, live: { name: string; location: string; status: string }[] = [], vis: Visible | null = null): unknown {
    const peers = this.db.prepare(`
      SELECT p.name AS peer, p.work_hash_masked AS work_hash,
        (SELECT COUNT(*) FROM obs_read r WHERE r.project_id = p.project_id AND r.peer = p.name AND r.matched_assignment_id IS NOT NULL) AS matched,
        (SELECT COUNT(*) FROM obs_read r WHERE r.project_id = p.project_id AND r.peer = p.name AND r.unassigned = 1) AS unmatched_type1,
        (SELECT COUNT(*) FROM obs_assignment a WHERE a.project_id = p.project_id AND a.peer = p.name AND a.matched_read_id IS NULL AND a.superseded_at IS NULL) AS unmatched_type2,
        (SELECT COUNT(*) FROM obs_send s WHERE s.project_id = p.project_id AND s.peer = p.name) AS sends,
        (SELECT COUNT(*) FROM obs_send s WHERE s.project_id = p.project_id AND s.peer = p.name AND s.ref_count = 0) AS empty_sends
      FROM obs_peer p WHERE p.project_id = ? ORDER BY unmatched_type1 + unmatched_type2 DESC, p.name`).all(this.projectId);
    const open = this.db.prepare(`SELECT a.peer, a.delegator, a.doc, a.uuid, a.at, a.reminders_sent, a.escalated_at FROM obs_assignment a WHERE a.project_id = ? AND a.matched_read_id IS NULL AND a.superseded_at IS NULL ORDER BY a.id DESC LIMIT 200`).all(this.projectId);
    const unassigned = this.db.prepare("SELECT peer, doc, uuid, at, delegator FROM obs_read WHERE project_id = ? AND unassigned = 1 ORDER BY id DESC LIMIT 200").all(this.projectId);
    // Sessions that are live right now are listed even before any delegation names them; a session with data keeps its numbers and gains where it runs.
    const byName = new Map(live.map((l) => [l.name, l]));
    const shown = (peers as { peer: string }[]).map((p) => ({ ...p, location: byName.get(p.peer)?.location ?? null, live_status: byName.get(p.peer)?.status ?? null }));
    const known = new Set(shown.map((p) => p.peer));
    for (const l of live) if (!known.has(l.name)) shown.push({ peer: l.name, work_hash: null, matched: 0, unmatched_type1: 0, unmatched_type2: 0, sends: 0, empty_sends: 0, location: l.location, live_status: l.status } as never);
    if (vis) for (let i = shown.length - 1; i >= 0; i--) if (!vis.coder(shown[i]!.peer)) shown.splice(i, 1);   // the Creator is never observed, and once sessions are invited only they are
    const names = shown.map((p) => p.peer);
    const peer = selected && names.includes(selected) ? selected : names[0] ?? null;
    return { peers: shown, peer, red: this.redEvents(vis), detail: peer === null ? null : this.readingDetail(peer), open_assignments: vis ? (open as { peer: string }[]).filter((o) => vis.coder(o.peer)) : open, unassigned_reads: vis ? (unassigned as { peer: string }[]).filter((o) => vis.coder(o.peer)) : unassigned, alerts: this.alerts(["reminders_ignored", "empty_refs", "unread_on_edit", "reread", "type1", "type2"], vis) };
  }

  /** One coder's delegations with their references and read state, its matched reads, and what is unmatched. */
  private readingDetail(peer: string): unknown {
    const refs = this.db.prepare(`SELECT a.id, a.send_id, a.desrc, a.doc, a.uuid, a.at AS assigned_at, a.superseded_at, a.reminders_sent, a.escalated_at, r.at AS read_at, r.verb AS read_verb
      FROM obs_assignment a LEFT JOIN obs_read r ON r.id = a.matched_read_id WHERE a.project_id = ? AND a.peer = ? ORDER BY a.id`).all(this.projectId, peer) as { id: number; send_id: number; desrc: string | null; doc: string; uuid: string; assigned_at: string; superseded_at: string | null; reminders_sent: number; escalated_at: string | null; read_at: string | null; read_verb: string | null }[];
    const shaped = refs.map((r) => ({ ...r, state: r.read_at ? "read" : r.superseded_at ? "replaced" : "unread", seconds_to_read: r.read_at ? Math.max(0, seconds(r.assigned_at, r.read_at)) : null }));
    const sends = (this.db.prepare("SELECT id, delegator, at, ref_count, box_no, box_desc, group_id FROM obs_send WHERE project_id = ? AND peer = ? ORDER BY id DESC LIMIT 300").all(this.projectId, peer) as { id: number; delegator: string; at: string; ref_count: number; box_no: number | null; box_desc: string | null; group_id: number | null }[]).map((s) => {
      const items = shaped.filter((r) => r.send_id === s.id);
      const read = items.filter((r) => r.state === "read").length;
      return { ...s, kind: s.box_no === null ? null : items[0]?.doc.startsWith("code:") ? "code" : "research", refs: items, read, replaced: items.filter((r) => r.state === "replaced").length, unread: items.filter((r) => r.state === "unread").length, percent: items.length ? Math.round((100 * read) / items.length) : null };
    });
    const matched = (this.db.prepare(`SELECT r.verb, r.doc, r.uuid, r.at AS read_at, r.source, a.at AS assigned_at, a.delegator FROM obs_read r JOIN obs_assignment a ON a.id = r.matched_assignment_id WHERE r.project_id = ? AND r.peer = ? ORDER BY r.id DESC LIMIT 300`).all(this.projectId, peer) as { read_at: string; assigned_at: string }[]).map((m) => ({ ...m, seconds_to_read: Math.max(0, seconds(m.assigned_at, m.read_at)) }));
    const type2 = shaped.filter((r) => r.state === "unread").reverse();
    const type1 = this.db.prepare("SELECT doc, uuid, delegator, COUNT(*) AS times, MIN(at) AS first_at, MAX(at) AS last_at FROM obs_read WHERE project_id = ? AND peer = ? AND unassigned = 1 GROUP BY doc, uuid ORDER BY times DESC, last_at DESC").all(this.projectId, peer);
    const attempts = this.db.prepare("SELECT verb, COUNT(*) AS n FROM obs_read WHERE project_id = ? AND peer = ? GROUP BY verb ORDER BY n DESC").all(this.projectId, peer);
    return { sends, matched, type2, type1, attempts, reminders_limit: this.setting("reminder_max") };
  }

  /** Stack 2: every typed interval per coder since a time, with each coder's band. */
  independenceData(sinceIso: string, live: { name: string; location: string; status: string }[] = [], vis: Visible | null = null): unknown {
    const names = this.db.prepare("SELECT DISTINCT coder FROM obs_message WHERE project_id = ? ORDER BY coder").all(this.projectId) as { coder: string }[];
    const byName = new Map(live.map((l) => [l.name, l]));
    const all = [...names.map((n) => n.coder)];
    for (const l of live) if (!all.includes(l.name)) all.push(l.name);
    if (vis) for (let i = all.length - 1; i >= 0; i--) if (!vis.coder(all[i]!)) all.splice(i, 1);
    const coders = all.map((coder) => ({
      coder,
      cap: this.capOf(coder),
      location: byName.get(coder)?.location ?? null,
      live_status: byName.get(coder)?.status ?? null,
      intervals: this.db.prepare("SELECT kind, started_at, ended_at, seconds, band, early, inhibited FROM obs_interval WHERE project_id = ? AND coder = ? AND ended_at >= ? ORDER BY id").all(this.projectId, coder, sinceIso),
    }));
    return { since: sinceIso, early_below_s: this.setting("early_below_s"), defaults: { min_s: this.setting("cap_min_s"), max_s: this.setting("cap_max_s") }, coders, alerts: this.alerts(["out_of_band", "early_often", "ddd", "empty_refs", "silent", "shared_stall", "supervisor_slow"], vis) };
  }

  private alerts(rules: string[], vis: Visible | null = null): unknown[] {
    const marks = rules.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT id, rule, delegator, peer, body, at, status, cleared_at, sent_at, outcome, family, code, severity, action, fields_json, acked_at, ack_reason, action_taken FROM obs_alert WHERE project_id = ? AND rule IN (${marks}) ORDER BY id DESC${vis ? "" : " LIMIT 100"}`).all(this.projectId, ...rules) as { peer: string | null; delegator: string | null }[];
    // A row about a coder is visible when that coder is; the Type I / II digests have no coder (they address the delegator), so they follow the delegator (the Creator is a visible delegator).
    // The limit comes AFTER the filter, so visible alerts are never pushed out by hidden newer ones.
    return vis ? rows.filter((r) => (r.peer === null ? r.delegator !== null && vis.delegator(r.delegator) : vis.coder(r.peer))).slice(0, 100) : rows;
  }

  /** Rows the live-update stream watches. */
  fingerprint(): unknown {
    return this.db.prepare(`SELECT (SELECT COALESCE(MAX(id),0) FROM obs_send) AS s, (SELECT COALESCE(MAX(id),0) FROM obs_read) AS r, (SELECT COALESCE(MAX(id),0) FROM obs_interval) AS i, (SELECT COALESCE(MAX(id),0) FROM obs_alert) AS a, (SELECT COUNT(*) FROM obs_assignment WHERE matched_read_id IS NOT NULL) AS m`).get();
  }
}

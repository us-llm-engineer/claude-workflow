// Delegation passes: the temporary right of a Receiver to the delegated extractions and the FULL original
// source of each. Granted when send_message(optional_refs=) is recorded; ends early when everything on it was read and loaded, at the Receiver's closing message, or after 20 minutes.
// Manual and event-driven: every step is an explicit call made by the component that knows the event (the send, the read, the reply, the sweep). Nothing listens in the background.
import type { Store } from "./store.js";

type Db = Store["db"];
export const PASS_TTL_MS = 20 * 60_000;
export type PassReason = "all-read" | "closed" | "expired";
export interface PassRow { send_id: number; delegator: string; peer: string; granted_at: string; expires_at: string; closed_at: string | null; closed_reason: PassReason | null }
export type Fetch = { ok: true; source: string; send_id: number } | { ok: false; reason: string };

const iso = (at?: string): string => at ?? new Date().toISOString();

export class Passes {
  constructor(private readonly db: Db, private readonly projectId: number) {}

  /** The peer's open pass (not closed; it may be past its clock until the sweep closes it), or null. */
  open(peer: string): PassRow | null {
    return (this.db.prepare("SELECT send_id, delegator, peer, granted_at, expires_at, closed_at, closed_reason FROM delegation_pass WHERE project_id = ? AND peer = ? AND closed_at IS NULL").get(this.projectId, peer) as PassRow | undefined) ?? null;
  }

  /** Opens the pass of one delegation. `docs` are the DOCs of its extractions (duplicates collapse). Refused when the peer already holds an open pass from ANOTHER delegator (a Worker takes delegations from one Creator at a time);
   *  a new delegation from the same delegator replaces its own earlier open pass (the earlier one is closed 'closed'). An empty list opens nothing. */
  grant(input: { send_id: number; delegator: string; peer: string; docs: string[]; at?: string }): { granted: boolean; expires_at?: string; sources?: string[]; refused?: string } {
    const docs = [...new Set(input.docs.filter(Boolean))];
    if (!docs.length) return { granted: false };
    const at = iso(input.at), prev = this.open(input.peer);
    if (prev && prev.delegator !== input.delegator) return { granted: false, refused: `${input.peer} already works for ${prev.delegator} (an open delegation): a Worker takes delegations from one Creator at a time` };
    const expires = new Date(Date.parse(at) + PASS_TTL_MS).toISOString();
    this.db.transaction(() => {
      if (prev) this.db.prepare("UPDATE delegation_pass SET closed_at = ?, closed_reason = 'closed' WHERE send_id = ?").run(at, prev.send_id);
      this.db.prepare("INSERT INTO delegation_pass (send_id, project_id, delegator, peer, granted_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(input.send_id, this.projectId, input.delegator, input.peer, at, expires);
      const ins = this.db.prepare("INSERT INTO pass_source (send_id, source) VALUES (?, ?)");
      for (const d of docs) ins.run(input.send_id, d);
    })();
    return { granted: true, expires_at: expires, sources: docs };
  }

  /** The sources of the peer's open pass that are not loaded yet (the second stage of the read gate). Empty when there is no open pass or the pass is past its clock. */
  sourcesToLoad(peer: string, at?: string): string[] {
    const p = this.open(peer); if (!p || Date.parse(p.expires_at) <= Date.parse(iso(at))) return [];
    return (this.db.prepare("SELECT source FROM pass_source WHERE send_id = ? AND loaded_at IS NULL ORDER BY source").all(p.send_id) as { source: string }[]).map((r) => r.source);
  }

  /** May the peer fetch this source now? Only a source on its open, unexpired pass. Marks it loaded (once) and settles the pass. */
  fetch(peer: string, source: string, at?: string): Fetch {
    const now = iso(at), p = this.open(peer);
    if (!p) return { ok: false, reason: "you hold no pass: only a delegation with optional_references opens one" };
    if (Date.parse(p.expires_at) <= Date.parse(now)) return { ok: false, reason: `your pass ended at ${p.expires_at} (20 minutes after the grant): ask your delegator for a new send_message` };
    const row = this.db.prepare("SELECT loaded_at FROM pass_source WHERE send_id = ? AND source = ?").get(p.send_id, source) as { loaded_at: string | null } | undefined;
    if (!row) return { ok: false, reason: `${source} is not a source of your pass: only the original sources of the extractions you were delegated can be fetched` };
    if (!row.loaded_at) this.db.prepare("UPDATE pass_source SET loaded_at = ? WHERE send_id = ? AND source = ?").run(now, p.send_id, source);
    this.settle(peer, now);
    return { ok: true, source, send_id: p.send_id };
  }

  /** Closes the pass early when every extraction of its delegation was read and every source loaded. Returns true when it closed. Call after a read and after a fetch. */
  settle(peer: string, at?: string): boolean {
    const p = this.open(peer); if (!p) return false;
    const unloaded = this.db.prepare("SELECT 1 FROM pass_source WHERE send_id = ? AND loaded_at IS NULL").get(p.send_id);
    const unread = this.db.prepare("SELECT 1 FROM obs_assignment WHERE send_id = ? AND matched_read_id IS NULL AND superseded_at IS NULL").get(p.send_id);
    if (unloaded || unread) return false;
    this.close(peer, "all-read", at); return true;
  }

  /** Ends the peer's open pass for a stated reason ('closed' at the Receiver's closing message). Returns the pass it closed, or null. */
  close(peer: string, reason: PassReason, at?: string): PassRow | null {
    const p = this.open(peer); if (!p) return null;
    this.db.prepare("UPDATE delegation_pass SET closed_at = ?, closed_reason = ? WHERE send_id = ?").run(iso(at), reason, p.send_id);
    return { ...p, closed_at: iso(at), closed_reason: reason };
  }

  /** The pass that ended 'expired' while the peer has had no delegation since (plan decision 5): the peer is blocked from every tool until its next delegation. null otherwise. */
  expiredBlock(peer: string): PassRow | null {
    const last = this.db.prepare("SELECT send_id, delegator, peer, granted_at, expires_at, closed_at, closed_reason FROM delegation_pass WHERE project_id = ? AND peer = ? ORDER BY send_id DESC LIMIT 1").get(this.projectId, peer) as PassRow | undefined;
    if (!last || last.closed_reason !== "expired") return null;
    return this.db.prepare("SELECT 1 FROM obs_send WHERE project_id = ? AND peer = ? AND id > ?").get(this.projectId, peer, last.send_id) ? null : last;
  }

  /** The sweep: every open pass past its clock is closed 'expired'. Returns them, so the caller can send each peer its closing message (a hook closes the channel, tasks are not touched). */
  expireDue(at?: string): PassRow[] {
    const now = iso(at);
    const due = this.db.prepare("SELECT send_id, delegator, peer, granted_at, expires_at, closed_at, closed_reason FROM delegation_pass WHERE project_id = ? AND closed_at IS NULL AND expires_at <= ?").all(this.projectId, now) as PassRow[];
    const up = this.db.prepare("UPDATE delegation_pass SET closed_at = ?, closed_reason = 'expired' WHERE send_id = ?");
    for (const p of due) up.run(now, p.send_id);
    return due.map((p) => ({ ...p, closed_at: now, closed_reason: "expired" as const }));
  }
}

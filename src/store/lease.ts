// Leases and epochs. A session may act only while it holds a lease; the lease lasts LEASE_TTL_S and the session renews it every LEASE_RENEW_S.
// The EPOCH is the fencing token: claimEpoch raises it whenever an orchestrator takes the project over (a server start, a restoration), and a lease or an orchestrator that still carries an older epoch is refused (stale) and must re-acquire, so two orchestrators never both drive.
// The back-end only grants and checks; it never blocks on a session. Every write here is one short IMMEDIATE transaction.
import type { Store } from "./store.js";
import { logSystem } from "./modes.js";

export const LEASE_TTL_S = 120, LEASE_RENEW_S = 40;
const SESSION = /^[A-Za-z0-9._-]{8,80}$/;
export type LeaseAnswer = { ok: true; epoch: number; expires_at: string; ttl_s: number; renew_in_s: number } | { ok: false; stale: true; epoch: number; reason: string };

export function currentEpoch(s: Store): number {
  return (s.db.prepare("SELECT epoch FROM orchestrator_epoch WHERE project_id = ?").get(s.projectId) as { epoch: number } | undefined)?.epoch ?? 1;
}
/** An orchestrator takes the project over: the epoch goes up by one and every lease issued before it is stale. Returns the new epoch. */
export function claimEpoch(s: Store, now: Date = new Date()): number {
  const epoch = s.db.transaction(() => {
    const next = currentEpoch(s) + 1;
    s.db.prepare("INSERT INTO orchestrator_epoch (project_id, epoch, claimed_at) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET epoch = excluded.epoch, claimed_at = excluded.claimed_at").run(s.projectId, next, now.toISOString());
    return next;
  }).immediate();
  logSystem(s, "note", "orchestrator", `epoch ${epoch} claimed`, "every lease issued before it is stale and must be re-acquired");
  return epoch;
}

/** Grant or renew a lease. `epoch` is the epoch the session last saw: omit it to acquire fresh at the current epoch; a number that is not the current epoch is refused as stale (the session re-acquires). */
export function leaseRenew(s: Store, session: string, epoch: number | null, now: Date = new Date()): LeaseAnswer {
  if (!SESSION.test(session)) throw new Error("a lease needs the session's exact id (8 to 80 letters, digits, dot, dash or underscore)");
  const out = s.db.transaction((): LeaseAnswer => {
    const cur = currentEpoch(s);
    if (epoch !== null && epoch !== cur) return { ok: false, stale: true, epoch: cur, reason: `your epoch ${epoch} is not the current epoch ${cur}: the orchestrator was restored since you last renewed. What to do: acquire a new lease (renew without an epoch).` };
    const expires = new Date(now.getTime() + LEASE_TTL_S * 1000).toISOString();
    s.db.prepare(`INSERT INTO session_lease (project_id, session_id, epoch, issued_at, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, session_id) DO UPDATE SET epoch = excluded.epoch, renewed_at = excluded.renewed_at, expires_at = excluded.expires_at,
        issued_at = CASE WHEN session_lease.epoch = excluded.epoch AND session_lease.expires_at > excluded.renewed_at THEN session_lease.issued_at ELSE excluded.issued_at END`).run(s.projectId, session, cur, now.toISOString(), now.toISOString(), expires);
    return { ok: true, epoch: cur, expires_at: expires, ttl_s: LEASE_TTL_S, renew_in_s: LEASE_RENEW_S };
  }).immediate();
  return out;
}

export type LeaseState = "valid" | "expired" | "none" | "stale";
/** Is this session's lease valid at `now`? "stale" when it was issued under an older epoch. */
export function leaseState(s: Store, session: string, now: Date = new Date()): LeaseState {
  const r = s.db.prepare("SELECT epoch, expires_at FROM session_lease WHERE project_id = ? AND session_id = ?").get(s.projectId, session) as { epoch: number; expires_at: string } | undefined;
  if (!r) return "none";
  if (r.epoch !== currentEpoch(s)) return "stale";
  return Date.parse(r.expires_at) > now.getTime() ? "valid" : "expired";
}

// The send gate's route: closed Code attempts of one coder that are neither verified nor replayed.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18643;
const headers = { host: `127.0.0.1:${PORT}` };
const P = "00000000-0000-4000-8000-000000000001";
let fx: Fixture; let app: FastifyInstance;
beforeEach(async () => { fx = freshProject("undec"); app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.ready(); });
afterEach(async () => { await app.close(); fx.cleanup(); });
const get = (peer: string) => app.inject({ method: "GET", url: `/api/projects/${P}/observe/undecided?peer=${peer}`, headers });
const t0 = "2026-11-13T10:00:00Z";
function attempt(peer: string, reads: { file: string; ranges: [number, number][] }[]): number {
  const send = fx.store.obs.recordSend({ delegator: "mgr", peer, refs: [], at: t0 });
  fx.store.attempts.open(send.send_id, "mgr", peer, t0);
  return fx.store.attempts.close(peer, "2026-11-13T10:02:00Z", { reads, edits: [] } as never)!.id;
}

describe("GET observe/undecided", () => {
  it("no attempts: empty; a closed mismatched attempt is listed for its coder only; deciding clears it", async () => {
    expect((await get("c1")).json()).toEqual({ peer: "c1", undecided: [] });
    const id = attempt("c1", [{ file: "/w/a.py", ranges: [[1, 40]] }]);   // no assignment: 40 mismatched lines
    const r = (await get("c1")).json() as { undecided: { read_attempt_id: number }[] };
    expect(r.undecided.map((u) => u.read_attempt_id)).toEqual([id]);
    expect((await get("c2")).json()).toEqual({ peer: "c2", undecided: [] });   // another coder is not blocked
    fx.store.attempts.dealWithMismatch(id, "reject", [], { reason: "examined: the reads were needed", brief_change: "none" }, { actor: "human" });
    expect((await get("c1")).json()).toEqual({ peer: "c1", undecided: [] });
  });
  it("an open attempt (no report yet) does not block", async () => {
    const send = fx.store.obs.recordSend({ delegator: "mgr", peer: "c3", refs: [], at: t0 });
    fx.store.attempts.open(send.send_id, "mgr", "c3", t0);
    expect((await get("c3")).json()).toEqual({ peer: "c3", undecided: [] });
  });
  it("a missing peer is refused", async () => { expect((await app.inject({ method: "GET", url: `/api/projects/${P}/observe/undecided`, headers })).statusCode).toBeGreaterThanOrEqual(400); });
});

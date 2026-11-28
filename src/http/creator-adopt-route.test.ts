// Live-test finding fd-creator-lost-on-clear: after /clear a Creator became a Worker and nothing could restore it. The human adopts a running session from the Web UI.
// Claims: (1) the list shows who the Creator is and whether that session still runs; (2) adopting changes the registry, the rule file the hooks read and writes one log line; (3) every refusal changes NOTHING (registry, rule file, log);
// (4) only a running session qualifies; (5) a foreign Origin is refused; (6) the sessions file is re-read on every call (a /clear rewrites the id); (7) random attempts keep the invariants.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { runningSessions, type LiveSession } from "../store/creator-adopt.js";
import type { FastifyInstance } from "fastify";

const PORT = 18652;
const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const OLD = "fb57a674-3d68-4016-b29e-e7a9307ac0fd", NEW = "5df57150-7058-4132-b82c-6c5845946f3b", OTHER = "11111111-2222-4333-8444-555555555555", GONE = "99999999-8888-4777-8666-555555555555";
let fx: Fixture; let app: FastifyInstance; let running: LiveSession[];
beforeEach(async () => {
  fx = freshProject("adopt");
  const id = fx.hub.registry.list()[0]!.id; fx.hub.registry.setCreator(id, { session_id: OLD, name: "dmmy" }); fx.hub.syncComm(id);
  running = [{ session_id: NEW, name: "dmmy", pid: 11, cwd: "/data" }, { session_id: OTHER, name: "other", pid: 12, cwd: "/x" }];   // the old id is NOT running: that is what /clear leaves behind
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir", sessions: () => running, hooksRoot: null }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); });
const slug = () => fx.hub.registry.list()[0]!.alias;
const get = () => app.inject({ method: "GET", url: `/api/projects/${slug()}/creator/sessions`, headers });
const adopt = (body: unknown, origin = headers.origin) => app.inject({ method: "POST", url: `/api/projects/${slug()}/creator/adopt`, headers: { ...headers, origin }, payload: JSON.stringify(body) });
const state = () => {
  const pid = fx.hub.registry.list()[0]!.id;
  return { registry: JSON.stringify(fx.hub.registry.creatorOf(slug())), rules: JSON.stringify(fx.hub.comm.forProject(pid)?.creator ?? null), log: (fx.db.prepare("SELECT COUNT(*) AS n FROM system_log").get() as { n: number }).n };
};

describe("the list", () => {
  it("shows the Creator, that its session is no longer running, and the running sessions", async () => {
    const v = (await get()).json() as { creator: { session_id: string; name: string }; creator_running: boolean; sessions: LiveSession[] };
    expect(v.creator.session_id).toBe(OLD); expect(v.creator_running).toBe(false); expect(v.sessions.map((s) => s.session_id)).toEqual([NEW, OTHER]);
    running = [...running, { session_id: OLD, name: "dmmy", pid: 13, cwd: "/data" }];
    expect(((await get()).json() as { creator_running: boolean }).creator_running).toBe(true);
  });
  it("refuses an unknown project and reads the sessions on every call", async () => {
    expect((await app.inject({ method: "GET", url: `/api/projects/no-such-project/creator/sessions`, headers })).statusCode).toBeGreaterThanOrEqual(400);
    running = []; expect(((await get()).json() as { sessions: unknown[] }).sessions).toEqual([]);
  });
});

describe("adopting", () => {
  it("makes the running session the Creator in the registry AND the hooks' rule file, and logs it once", async () => {
    const before = state(); const r = await adopt({ session_id: NEW });
    expect(r.statusCode).toBe(200); expect((r.json() as { creator: { session_id: string } }).creator.session_id).toBe(NEW);
    const after = state(); expect(JSON.parse(after.registry).session_id).toBe(NEW); expect(JSON.parse(after.registry).name).toBe("dmmy"); expect(JSON.parse(after.rules).session_id).toBe(NEW);
    expect(after.log).toBe(before.log + 1);
    const row = fx.db.prepare("SELECT kind, actor, subject, detail FROM system_log ORDER BY id DESC LIMIT 1").get() as { kind: string; actor: string; subject: string; detail: string };
    expect(row.actor).toBe("human"); expect(row.subject).toContain("dmmy"); expect(row.detail).toContain("fb57a674"); expect(row.detail).toContain("5df57150");
    expect(((await get()).json() as { creator_running: boolean }).creator_running).toBe(true);
  });
  it.each([
    ["a session that is not running (valid id)", { session_id: GONE }],
    ["the old, cleared session", { session_id: OLD }],
    ["text that is not a session id", { session_id: "dmmy" }],
    ["a name prefix of a real id", { session_id: "5df57150" }],
    ["an empty id", { session_id: "" }],
    ["no body", {}],
    ["an upper-case spelling the file never holds", { session_id: NEW.toUpperCase() }],
  ])("refuses %s with a 4xx and changes nothing", async (_n, body) => {
    const before = state(); const r = await adopt(body);
    expect(r.statusCode).toBeGreaterThanOrEqual(400); expect(r.statusCode).toBeLessThan(500); expect(state()).toEqual(before);
  });
  it("says WHY: a malformed id and a dead session get different words, so the human knows what to fix", async () => {
    for (const bad of ["dmmy", "5df57150", ""]) expect(((await adopt({ session_id: bad })).json() as { error: string }).error, bad).toContain("not a session id");
    for (const gone of [GONE, OLD]) expect(((await adopt({ session_id: gone })).json() as { error: string }).error, gone).toContain("not running");
  });
  it("refuses a session that is already the Creator, and a foreign Origin, leaving everything as it was", async () => {
    expect((await adopt({ session_id: NEW })).statusCode).toBe(200);
    const before = state();
    expect((await adopt({ session_id: NEW })).statusCode).toBe(400);
    expect((await adopt({ session_id: OTHER }, "http://evil.example")).statusCode).toBeGreaterThanOrEqual(400);
    expect(state()).toEqual(before);
  });
  it("a Creator can be replaced twice in a row: the last adoption wins and each adds one log line", async () => {
    const before = state(); await adopt({ session_id: NEW }); await adopt({ session_id: OTHER });
    expect(JSON.parse(state().registry).session_id).toBe(OTHER); expect(JSON.parse(state().rules).session_id).toBe(OTHER); expect(state().log).toBe(before.log + 2);
  });
});

describe("runningSessions reads what Claude Code keeps", () => {
  let dir: string; beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-sess-")); }); afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (f: string, o: unknown) => fs.writeFileSync(path.join(dir, f), typeof o === "string" ? o : JSON.stringify(o));
  it("keeps only live interactive sessions with a real id, skips junk, sorts by name, and follows a /clear rewrite", () => {
    put("11.json", { pid: 11, sessionId: NEW, name: "zeta", cwd: "/a", kind: "interactive" });
    put("12.json", { pid: 12, sessionId: OTHER, name: "alpha", cwd: "/b" });
    put("13.json", { pid: 13, sessionId: GONE, name: "dead", cwd: "/c", kind: "interactive" });
    put("14.json", { pid: 14, sessionId: "not-a-uuid", name: "bad", cwd: "/d" });
    put("15.json", "{ half written"); put("notes.json", { pid: 16, sessionId: OLD }); put("17.json", { pid: 17, sessionId: OLD, kind: "background" });
    const alive = (pid: number) => pid !== 13;
    expect(runningSessions(dir, alive).map((s) => [s.name, s.session_id])).toEqual([["alpha", OTHER], ["zeta", NEW]]);
    put("11.json", { pid: 11, sessionId: GONE, name: "zeta", cwd: "/a", kind: "interactive" });   // /clear: same process, new id
    expect(runningSessions(dir, alive).find((s) => s.name === "zeta")!.session_id).toBe(GONE);
    expect(runningSessions(path.join(dir, "missing"), alive)).toEqual([]);
  });
});

describe("random attempts keep the invariants", () => {
  it("the Creator is always a session that was running when adopted; a refusal never changes state; each success logs once (300 steps, seeded)", async () => {
    let seed = 7; const r = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const ids = [OLD, NEW, OTHER, GONE, "22222222-3333-4444-8555-666666666666"]; let successes = 0;
    for (let i = 0; i < 300; i++) {
      running = ids.filter(() => r() < 0.5).map((id, k) => ({ session_id: id, name: r() < 0.7 ? `n${k}` : null, pid: 100 + k, cwd: "/p" }));
      const pick = r() < 0.15 ? "junk" : ids[Math.floor(r() * ids.length)]!, before = state(), res = await adopt({ session_id: pick });
      if (res.statusCode === 200) { successes++; expect(running.some((s) => s.session_id === pick), `step ${i}: adopted a session that was not running`).toBe(true); expect(JSON.parse(state().registry).session_id).toBe(pick); expect(JSON.parse(state().rules).session_id).toBe(pick); expect(state().log).toBe(before.log + 1); }
      else { expect(res.statusCode, `step ${i}`).toBe(400); expect(state(), `step ${i}: a refusal changed state`).toEqual(before); }
    }
    expect(successes, "the walk adopted something").toBeGreaterThan(20);
  });
});

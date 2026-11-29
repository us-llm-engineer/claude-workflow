// End to end: the REAL qr script, a REAL subscription file written by addSystem, a REAL listening server and an open Web UI event stream.
// A qr touch must reach the project's database and, when the UI is open, wake the stream; with the UI closed the database still gets it; a project that is not
// the coder's gets nothing. Needs python3 and the qr script of the system-of-references repository (CW_REAL_QR=/absolute/path/to/qr); skipped when either is missing.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { addSystem } from "../store/qr-systems.js";
import { drainSpools } from "../store/qr-spool.js";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const QR = process.env.CW_REAL_QR ?? "";
const have = path.isAbsolute(QR) && fs.existsSync(QR) && spawnSync("python3", ["--version"]).status === 0;
const PORT = 18655;
const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const CRE1 = "cre1-1111-0000-0001", LOC1 = "loc1-aaaa-0000-0001", LOC2 = "loc2-bbbb-0000-0002";
const TWO = "00000000-0000-4000-8000-000000000002";
const UUID0 = "00000000-0000-4000-8000-000000000000";

describe.skipIf(!have)("a real qr touch reaches the subscribed project", () => {
  let fx: Fixture, app: FastifyInstance, two: ReturnType<Fixture["hub"]["register"]>, subs: string, sys: string, cfg: string, saved: string | undefined, savedScript: string | undefined;
  beforeEach(async () => {
    saved = process.env.QR_SUBSCRIPTIONS; savedScript = process.env.CW_QR_SCRIPT; process.env.CW_QR_SCRIPT = QR;
    subs = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-subs-")); process.env.QR_SUBSCRIPTIONS = subs;
    cfg = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-cfg-")); fs.mkdirSync(path.join(cfg, "sessions"));
    // A throwaway system of references built by the one qr: one document, one line-trace extraction. The original stays outside the system folder.
    sys = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "e2e-sys-")));
    const original = path.join(cfg, "alpha.txt"); fs.writeFileSync(original, Array.from({ length: 12 }, (_, i) => `alpha line ${i + 1}`).join("\n") + "\n");
    const build = (...a: string[]) => execFileSync(QR, a, { encoding: "utf8", env: { ...process.env, QR_SOURCE: "system", QR_SYSTEM: sys, QR_SUBSCRIPTIONS: subs }, cwd: cfg });
    build("init", "--coordinators", "lead"); build("doc", "add", "alpha.chat1", original, "--as", "lead");
    build("extract", "add", "alpha.chat1", "--lines", "1-3=the first lines", "--uuid", UUID0, "--note", "n", "--as", "lead");
    fx = freshProject("qr-e2e");
    const e1 = fx.hub.registry.list()[0]!;
    fx.hub.registry.setCreator(e1.id, { session_id: CRE1, name: "boss-one" }); fx.hub.syncComm(e1.id);
    fx.hub.comm.invite(e1.id, e1.alias, { name: "coder-one", session_id: LOC1, location: "local" });
    two = fx.hub.register({ name: "Second", dir: tempDir("qr-e2e2"), id: TWO, alias: "second", creator: { session_id: "cre2-2222-0000-0002", name: "boss-two" } });
    fx.hub.syncComm(TWO); fx.hub.comm.invite(TWO, "second", { name: "coder-two", session_id: LOC2, location: "local" });
    app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.listen({ port: PORT, host: "127.0.0.1" });
    await app.inject({ method: "POST", url: `/api/projects/${e1.alias}/observe/send`, headers, payload: JSON.stringify({ delegator: "boss-one", delegator_id: CRE1, peer: "coder-one", refs: [{ doc: "alpha.chat1", uuid: UUID0 }] }) });
  });
  afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(path.dirname(two.db.name), { recursive: true, force: true }); if (saved === undefined) delete process.env.QR_SUBSCRIPTIONS; else process.env.QR_SUBSCRIPTIONS = saved; if (savedScript === undefined) delete process.env.CW_QR_SCRIPT; else process.env.CW_QR_SCRIPT = savedScript; });

  /** Runs the real qr as a child of this process; the session file names this process, so qr finds `sessionId` above it. */
  const qr = (session: string, ...args: string[]) => {
    fs.writeFileSync(path.join(cfg, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: session }));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, HOME: os.tmpdir(), QR_SYSTEM: sys, QR_SUBSCRIPTIONS: subs }; delete env.QR_SOURCE; delete env.QR_WORK_HASH;
    return spawnSync(QR, args, { encoding: "utf8", env });
  };
  /** Same as qr(), but the event loop stays free, so the in-process server can answer qr while it runs (a blocked loop looks like a timeout to qr, which then never drains). */
  const qrAsync = (session: string, ...args: string[]) => new Promise<number>((resolve) => {
    fs.writeFileSync(path.join(cfg, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: session }));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, HOME: os.tmpdir(), QR_SYSTEM: sys, QR_SUBSCRIPTIONS: subs }; delete env.QR_SOURCE; delete env.QR_WORK_HASH;
    execFile(QR, args, { env }, (err) => resolve(err ? (err as { code?: number }).code ?? 1 : 0));
  });
  const reads = (s: Fixture["store"]) => s.db.prepare("SELECT peer, verb, doc, matched_assignment_id AS m FROM obs_read ORDER BY id").all() as { peer: string | null; verb: string; doc: string; m: number | null }[];
  const alias = () => fx.hub.registry.list()[0]!;
  const waitFor = async (f: () => boolean, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await new Promise((r) => setTimeout(r, 50)); } return f(); };

  it("pushes the read into the database with the UI closed, and the assignment is matched", async () => {
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    const r = qr(LOC1, "read", `alpha.chat1~${UUID0}`); expect(r.status, r.stderr).toBe(0);
    expect(await waitFor(() => reads(fx.store).length > 0)).toBe(true);
    expect(reads(fx.store)).toMatchObject([{ peer: "coder-one", verb: "read", doc: "alpha.chat1" }]); expect(reads(fx.store)[0]!.m).not.toBeNull();
  });

  it("wakes an open Web UI stream with an update, from the same write", async () => {
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    const ctl = new AbortController(); const events: string[] = [];
    const res = await fetch(`http://127.0.0.1:${PORT}/api/projects/${alias().alias}/events`, { headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` }, signal: ctl.signal });
    const reader = res.body!.getReader(); const dec = new TextDecoder();
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) return; events.push(dec.decode(value)); } } catch { /* aborted */ } })();
    expect(await waitFor(() => events.join("").includes("event: update"))).toBe(true);   // the initial state
    const before = events.join("").split("event: update").length;
    const r = qr(LOC1, "read", `alpha.chat1~${UUID0}`); expect(r.status, r.stderr).toBe(0);
    expect(await waitFor(() => events.join("").split("event: update").length > before)).toBe(true);
    ctl.abort(); await pump;
  });

  it("two projects subscribed to one qr: the read lands in the coder's project only", async () => {
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    addSystem({ alias: "second", id: TWO }, sys, `http://127.0.0.1:${PORT}`);
    expect(fs.readdirSync(subs).filter((n) => n.endsWith(".json"))).toHaveLength(2);
    expect(qr(LOC1, "read", `alpha.chat1~${UUID0}`).status).toBe(0);
    expect(await waitFor(() => reads(fx.store).length > 0)).toBe(true);
    await new Promise((r) => setTimeout(r, 400));   // the second push has had time to arrive and be refused
    expect(reads(fx.store)).toHaveLength(1); expect(reads(two.store)).toHaveLength(0);
    expect(qr(LOC2, "read", `alpha.chat1~${UUID0}`).status).toBe(0);   // coder-two was never delegated to by 'second': skipped there, and not this project's member
    await new Promise((r) => setTimeout(r, 600));
    expect(reads(two.store)).toHaveLength(0); expect(reads(fx.store)).toHaveLength(1);
  });

  const restart = async () => { app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.listen({ port: PORT, host: "127.0.0.1" }); };
  const spools = () => fs.readdirSync(subs).filter((n) => n.includes(".spool.jsonl"));
  const inject = (id: string, route: string, body: unknown) => app.inject({ method: "POST", url: `/api/projects/${id}/observe/${route}?subscribed=1`, headers, payload: JSON.stringify(body) });

  it("a read while the server is down succeeds and is kept; the server replays it when it starts, with the time it happened", async () => {
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    await app.close();
    const before = new Date().toISOString();
    expect(qr(LOC1, "read", `alpha.chat1~${UUID0}`).status).toBe(0);
    expect(spools()).toHaveLength(1);
    await restart(); expect(reads(fx.store)).toHaveLength(0);
    const r = await drainSpools(inject, new Set([alias().id]), subs);
    expect(r).toMatchObject({ replayed: 1, dropped: 0, kept: 0 }); expect(spools()).toEqual([]);
    const row = fx.store.db.prepare("SELECT peer, at, matched_assignment_id AS m FROM obs_read").get() as { peer: string; at: string; m: number | null };
    expect(row.peer).toBe("coder-one"); expect(row.m).not.toBeNull();
    expect(row.at >= before && row.at <= new Date().toISOString()).toBe(true);   // the time of the read, not of the replay
  });

  it("without a server restart, qr's own next answered touch replays the kept ones first-hand", async () => {
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    await app.close();
    expect(qr(LOC1, "read", `alpha.chat1~${UUID0}`).status).toBe(0); expect(qr(LOC1, "read", `alpha.chat1~${UUID0}`).status).toBe(0);
    expect(spools()).toHaveLength(1); expect(fs.readFileSync(path.join(subs, spools()[0]!), "utf8").split("\n").filter(Boolean)).toHaveLength(2);
    await restart(); expect(reads(fx.store)).toHaveLength(0);
    expect(await qrAsync(LOC1, "read", `alpha.chat1~${UUID0}`)).toBe(0);
    expect(await waitFor(() => reads(fx.store).length === 3)).toBe(true);   // the live touch plus the two kept ones
    expect(spools()).toEqual([]);
  });

  it("a read with the page down while two drainers race is recorded once (qr's and the server's)", async () => {
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    await app.close(); expect(qr(LOC1, "read", `alpha.chat1~${UUID0}`).status).toBe(0);
    await restart();
    await Promise.all([drainSpools(inject, new Set([alias().id]), subs), qrAsync(LOC1, "read", `alpha.chat1~${UUID0}`)]);
    expect(await waitFor(() => reads(fx.store).length >= 2)).toBe(true); await new Promise((r) => setTimeout(r, 400));
    expect(reads(fx.store)).toHaveLength(2);   // the kept read once, the live read once
  });

  it("removing the subscription stops the pushes", async () => {
    const { removeSystem } = await import("../store/qr-systems.js");
    addSystem({ alias: alias().alias, id: alias().id }, sys, `http://127.0.0.1:${PORT}`);
    expect(removeSystem({ id: alias().id }, sys)).toBe(true);
    expect(qr(LOC1, "read", `alpha.chat1~${UUID0}`).status).toBe(0);
    await new Promise((r) => setTimeout(r, 600));
    expect(reads(fx.store)).toHaveLength(0);
  });
});

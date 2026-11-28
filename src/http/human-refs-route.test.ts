// Human references over HTTP: reading is open, every write needs the page token the HTML page sets.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18654, TOKEN = "ab".repeat(24), headers = { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` };
const page = { ...headers, cookie: `theme=dark; cw_page=${TOKEN}` };
const w = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const body = (o: Record<string, unknown> = {}) => ({ title: "Gate stuck", comment: w(25), snapshot: "edge a->b blocked", items: [{ type: "edge", from: "a", to: "b" }], source_surface: "work-graph", ...o });
let fx: Fixture, app: FastifyInstance, alias: string, ui: string, subs: string, savedSubs: string | undefined;
beforeEach(async () => {
  savedSubs = process.env.QR_SUBSCRIPTIONS; subs = fs.mkdtempSync(path.join(os.tmpdir(), "hr-subs-")); process.env.QR_SUBSCRIPTIONS = subs;   // never the real subscription folder
  fx = freshProject("human-refs-route"); alias = fx.hub.registry.list()[0]!.alias;
  ui = fs.mkdtempSync(path.join(os.tmpdir(), "hr-ui-")); fs.writeFileSync(path.join(ui, "index.html"), "<!doctype html><title>t</title>");
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: ui, pageToken: TOKEN }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(ui, { recursive: true, force: true }); fs.rmSync(subs, { recursive: true, force: true }); if (savedSubs === undefined) delete process.env.QR_SUBSCRIPTIONS; else process.env.QR_SUBSCRIPTIONS = savedSubs; });
const url = (s = "") => `/api/projects/${alias}/human-refs${s}`;
const create = (h: Record<string, string> = page, b = body()) => app.inject({ method: "POST", url: url(), headers: h, payload: b });

describe("the page token", () => {
  it("the HTML page sets it as an HttpOnly SameSite=Strict cookie; an API answer never carries it", async () => {
    const html = await app.inject({ method: "GET", url: "/", headers: { ...headers, "sec-fetch-dest": "document" } });
    expect(String(html.headers["set-cookie"])).toBe(`cw_page=${TOKEN}; HttpOnly; SameSite=Strict; Path=/`);
    expect((await app.inject({ method: "GET", url: "/", headers })).headers["set-cookie"]).toBeUndefined();   // a plain fetch (curl, a script) is not a page load
    const api = await app.inject({ method: "GET", url: url(), headers });
    expect(api.headers["set-cookie"]).toBeUndefined();
  });
  it("a write without the cookie, with a wrong one, or with one of another length is refused with 403 and writes nothing", async () => {
    for (const h of [headers, { ...headers, cookie: "cw_page=" + "cd".repeat(24) }, { ...headers, cookie: "cw_page=abab" }, { ...headers, cookie: `x_cw_page=${TOKEN}` }]) {
      const r = await create(h as Record<string, string>); expect(r.statusCode).toBe(403); expect((r.json() as { error: string }).error).toMatch(/only the Web UI page/);
    }
    expect((await app.inject({ method: "GET", url: url(), headers })).json().references).toEqual([]);
  });
  it("the same-origin check still applies before the token", async () => {
    const r = await create({ host: headers.host, cookie: page.cookie, origin: "http://evil.example" } as Record<string, string>); expect(r.statusCode).toBe(403);
  });
});

describe("routes", () => {
  it("the page creates, edits and lists; a fixed field and a short comment are 400s", async () => {
    const c = await create(); expect(c.statusCode).toBe(200); const id = (c.json() as { id: number }).id;
    expect((await create(page, body({ comment: w(10) }))).statusCode).toBe(400);
    const e = await app.inject({ method: "PATCH", url: url(`/${id}`), headers: page, payload: { title: "Renamed", intent: "Problem" } });
    expect(e.statusCode).toBe(200); expect(e.json()).toMatchObject({ title: "Renamed", intent: "Problem" });
    const fixed = await app.inject({ method: "PATCH", url: url(`/${id}`), headers: page, payload: { comment: w(30) } });
    expect(fixed.statusCode).toBe(400); expect((fixed.json() as { error: string }).error).toMatch(/comment is fixed/);
    const l = (await app.inject({ method: "GET", url: url("?intent=Problem"), headers })).json() as { intents: string[]; references: { title: string }[] };
    expect(l.intents).toEqual(["Compare", "Evidence", "Explain", "Follow up", "Problem"]); expect(l.references.map((r) => r.title)).toEqual(["Renamed"]);
    expect(((await app.inject({ method: "PATCH", url: url(`/${id}`), headers, payload: { title: "agent" } })).statusCode)).toBe(403);
  });
  it("push: with no Creator the press is cancelled and counted; with the Creator it is sent and alerts the Creator", async () => {
    const id = ((await create()).json() as { id: number }).id;
    const p1 = await app.inject({ method: "POST", url: url(`/${id}/push`), headers: page, payload: { clarification: w(30) } });
    expect(p1.json()).toMatchObject({ result: "cancelled", reason: expect.stringMatching(/no Creator/), presses: 1 });
    fx.hub.registry.setCreator(alias, { session_id: "11111111-1111-4111-8111-111111111111", name: "boss" });
    const p2 = await app.inject({ method: "POST", url: url(`/${id}/push`), headers: page, payload: { clarification: w(30) } });
    expect(p2.json()).toMatchObject({ result: "sent", delivered_to: "boss", presses: 2 });
    const p3 = await app.inject({ method: "POST", url: url(`/${id}/push`), headers: page, payload: { clarification: w(30), cancel: "changed my mind" } });
    expect(p3.json()).toMatchObject({ result: "cancelled", reason: "changed my mind", presses: 3 });
    expect((await app.inject({ method: "POST", url: url(`/${id}/push`), headers, payload: { clarification: w(30) } })).statusCode).toBe(403);
    const n = (fx.db.prepare("SELECT COUNT(*) AS n FROM obs_alert WHERE rule = 'human_reference' AND delegator = 'boss'").get() as { n: number }).n;
    expect(n).toBe(1);
  });
});

describe("the reserved name page", () => {
  it("no Creator and no member may be called page, in any case", () => {
    expect(() => fx.hub.registry.setCreator(alias, { session_id: "22222222-2222-4222-8222-222222222222", name: "Page" })).toThrow(/reserved/);
    expect(() => fx.hub.comm.invite(fx.hub.registry.get(alias).id, alias, { name: "page", session_id: null, location: "local" })).toThrow(/reserved/);
  });
  it("with a Creator, a new reference is registered in the by-human system at once (or says why not)", async () => {
    fx.hub.registry.setCreator(alias, { session_id: "11111111-1111-4111-8111-111111111111", name: "boss" });
    const r = (await create()).json() as { qr: string | null; qr_error?: string; uuid: string };
    if (r.qr_error) expect(r.qr_error).toMatch(/template|by-human/); else expect(r.qr).toBe(`qr:hr-${r.uuid.slice(0, 8)}~${r.uuid}`);
  });
});

describe("the suggest-more drawer (hr-drawer)", () => {
  it("suggestions are read openly with the reference; an add-in needs the page token, is gathered and stored, and a duplicate is refused", async () => {
    fx.store.upsertGraph("g", "G");
    for (const k of ["a", "b"]) fx.store.upsertNode({ graphKey: "g", key: k, title: `Node ${k}` } as never);
    fx.store.addEdge("g", "a", "b");
    const id = (await create(page, body({ items: [{ type: "node", key: "a" }, { type: "text", text: "see [[Overlap budget]]" }] }))).json().id as number;
    const s = (await app.inject({ method: "GET", url: url(`/${id}/suggestions`), headers })).json() as { reference: { id: number }; suggestions: { kind: string; value: string }[] };
    expect(s.reference.id).toBe(id);
    expect(s.suggestions.map((x) => `${x.kind}:${x.value}`)).toEqual(expect.arrayContaining(["node:b", "term:Overlap budget"]));
    const payload = { kind: "node", value: "b", reason: "follows a" };
    expect((await app.inject({ method: "POST", url: url(`/${id}/addins`), headers, payload })).statusCode).toBe(403);
    const ok = await app.inject({ method: "POST", url: url(`/${id}/addins`), headers: page, payload });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { addins: { value: string; gathered: unknown }[] }).addins.map((a) => a.value)).toEqual(["b"]);
    expect((await app.inject({ method: "POST", url: url(`/${id}/addins`), headers: page, payload })).statusCode).toBe(400);
    const again = (await app.inject({ method: "GET", url: url(`/${id}/suggestions`), headers })).json() as { suggestions: { value: string }[] };
    expect(again.suggestions.some((x) => x.value === "b")).toBe(false);
  });
});

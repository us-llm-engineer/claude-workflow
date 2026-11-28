// The browser view of ONE project: the browser tool is granted a single project, so the host <alias>.localhost:<port> serves only that project, read-only.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp, scopedAllows, scopedProject } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18656, normal = { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` };
let fx: Fixture, app: FastifyInstance, alias: string, id: string, ui: string, scoped: { host: string; origin: string };
beforeEach(async () => {
  fx = freshProject("scoped-host"); const p = fx.hub.registry.list()[0]!; alias = p.alias; id = p.id; scoped = { host: `${alias}.localhost:${PORT}`, origin: `http://${alias}.localhost:${PORT}` };
  ui = fs.mkdtempSync(path.join(os.tmpdir(), "sh-ui-")); fs.writeFileSync(path.join(ui, "index.html"), "<!doctype html><title>t</title>");
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: ui }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(ui, { recursive: true, force: true }); });
const get = (url: string, h: Record<string, string>) => app.inject({ method: "GET", url, headers: h });
const projectRoute = (a: string, tail = "/overview") => `/api/projects/${a}${tail}`;

describe("scopedProject and scopedAllows (pure)", () => {
  const P = { alias: "demo-platform", id: "11111111-2222-4333-8444-555555555555" }, list = [P, { alias: "other-one", id: "99999999-2222-4333-8444-555555555555" }];
  it("names a registered project only, on the right port, with a plain DNS label", () => {
    expect(scopedProject("demo-platform.localhost:18640", 18640, list)).toBe(P);
    for (const h of ["unknown.localhost:18640", "demo-platform.localhost:18641", "demo-platform.localhost", "agent_platform.localhost:18640", "demo-platform.localhost.evil.com:18640", "x.demo-platform.localhost:18640", "localhost:18640", "127.0.0.1:18640", ""]) expect(scopedProject(h, 18640, list), h).toBeNull();
  });
  it("reads and writes this project only: the page and the list are read; this project's own routes are read and written, by alias or id", () => {
    for (const u of ["/", "/assets/a.js", "/api/projects", "/api/projects?x=1", projectRoute(P.alias, ""), projectRoute(P.alias), projectRoute(P.id, "/events")]) expect(scopedAllows("GET", u, P), u).toBe(true);
    for (const u of [projectRoute("other-one"), projectRoute("other-one", ""), projectRoute(`${P.alias}x`, "/y"), "/api/other", projectRoute("99999999-2222-4333-8444-555555555555", "/x"), `/api/projects//${P.alias}/x`]) expect(scopedAllows("GET", u, P), u).toBe(false);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {   // the view reads AND writes, within its own project
      expect(scopedAllows(m, projectRoute(P.alias), P), m).toBe(true); expect(scopedAllows(m, projectRoute(P.id, "/human-references"), P), m).toBe(true);
      expect(scopedAllows(m, projectRoute("other-one"), P), `${m} another project`).toBe(false); expect(scopedAllows(m, "/api/projects", P), `${m} the project list`).toBe(false);
      expect(scopedAllows(m, "/", P), `${m} the page`).toBe(false); expect(scopedAllows(m, "/api/other", P), `${m} a global route`).toBe(false);
    }
    expect(scopedAllows("OPTIONS", projectRoute(P.alias), P)).toBe(false);
  });
});

describe("the app on a per-project host", () => {
  it("serves the page and this project's routes", async () => {
    expect((await get("/", scoped)).statusCode).toBe(200);
    expect((await get(projectRoute(alias), scoped)).statusCode).toBe(200);
    expect((await get(projectRoute(id), scoped)).statusCode).toBe(200);
  });
  it("cuts the project list down to this project", async () => {
    const all = (await get("/api/projects", normal)).json() as { projects: { alias: string }[] }, mine = (await get("/api/projects", scoped)).json() as { projects: { alias: string }[] };
    expect(all.projects.map((p) => p.alias)).toContain(alias); expect(mine.projects.map((p) => p.alias)).toEqual([alias]);
  });
  it("refuses another project's routes, and writes outside this project, with the reason; a write to this project passes the host rules", async () => {
    const other = await get(projectRoute("some-other-project"), scoped); expect(other.statusCode).toBe(403); expect(other.json().error).toMatch(/only that project/);
    const w = await app.inject({ method: "POST", url: projectRoute("some-other-project"), headers: { ...scoped, origin: `http://${scoped.host}`, "content-type": "application/json" }, payload: {} }); expect(w.statusCode).toBe(403); expect(w.json().error).toMatch(/only that project/);
    const mine = await app.inject({ method: "POST", url: projectRoute(alias), headers: { ...scoped, origin: `http://${scoped.host}`, "content-type": "application/json" }, payload: {} });
    expect(mine.json().error ?? "", "a write to this project is not refused by the host rules").not.toMatch(/only that project|read-only/);
    expect((await get("/api/other", scoped)).statusCode).toBe(403);
  });
  it("an unknown project host and a foreign host are still refused; the normal addresses are unchanged", async () => {
    expect((await get("/", { host: `nope.localhost:${PORT}` })).statusCode).toBe(403);
    expect((await get("/", { host: "evil.example.com" })).statusCode).toBe(403);
    expect((await get("/api/projects", normal)).statusCode).toBe(200); expect((await get("/api/projects", { host: `localhost:${PORT}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: projectRoute(alias), headers: { ...normal, "content-type": "application/json" }, payload: {} })).statusCode).not.toBe(403);   // a write on the normal host is not refused by the host rules
  });
});

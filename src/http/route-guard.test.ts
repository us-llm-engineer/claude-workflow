// Access audit: a forged Origin header was the only guard on the write routes, so any local process (a Worker's Bash curl) could switch the mode or adopt the Creator.
// With guardHumanRoutes the page token is required on every write route except the machine routes (hooks, qr, daemon, CI collector, lab scheduler).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp, MACHINE_ROUTE, pageTokenOk } from "./app.js";
import { getMode } from "../store/modes.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18655, TOKEN = "cd".repeat(24), headers = { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` };
const page = { ...headers, cookie: `cw_page=${TOKEN}` };
let fx: Fixture, app: FastifyInstance, alias: string, ui: string;
beforeEach(async () => {
  fx = freshProject("route-guard"); alias = fx.hub.registry.list()[0]!.alias;
  ui = fs.mkdtempSync(path.join(os.tmpdir(), "rg-ui-")); fs.writeFileSync(path.join(ui, "index.html"), "<!doctype html><title>t</title>");
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: ui, pageToken: TOKEN, guardHumanRoutes: true }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(ui, { recursive: true, force: true }); });
const post = (route: string, h: Record<string, string>, payload: object = {}) => app.inject({ method: "POST", url: `/api/projects/${alias}/${route}`, headers: h, payload });

describe("human-only write routes", () => {
  it("a forged Origin alone does not switch the mode, adopt the Creator or lift a Worker stop; the mode stays", async () => {
    const before = getMode(fx.store).mode;
    for (const [route, body] of [["mode", { mode: "build_plan", reason: "forged" }], ["creator/adopt", { session_id: "abcdefgh" }], ["worker-stops/lift", { session: "abcdefgh" }], ["comm/allow", {}], ["cs-budget", {}]] as [string, object][]) {
      const r = await post(route, headers, body);
      expect(r.statusCode, route).toBe(403);
      expect((r.json() as { error: string }).error, route).toMatch(/belongs to the Web UI page/);
    }
    expect(getMode(fx.store).mode).toBe(before);
  });
  it("with the page token the same request goes through to the route", async () => {
    const r = await post("mode", page, { mode: "nonsense" });
    expect(r.statusCode).toBe(400);   // past the guard: the route itself says the mode is unknown
  });
  it("a wrong token is as good as none, and the Origin check still comes first", async () => {
    expect((await post("mode", { ...headers, cookie: `cw_page=${"ab".repeat(24)}` }, { mode: "build_plan" })).statusCode).toBe(403);
    expect((await post("mode", { host: headers.host, cookie: page.cookie, origin: "http://evil.example" } as Record<string, string>, { mode: "build_plan" })).statusCode).toBe(403);
  });
});

describe("machine routes", () => {
  it("the routes the hooks, qr and the daemon call take no token (they are session-attributed instead)", () => {
    for (const r of ["observe/read", "observe/send", "cicd/observe", "hook", "lease", "idle", "peer-search", "research-gate", "read-reset", "subscribe-refs", "lab/frame-state", "lab/attempt", "lab/peer-alerts/delivered", "commit-approvals/abc12345/decide"]) {
      expect(MACHINE_ROUTE.test(`/api/projects/some-alias/${r}`), r).toBe(true);
    }
  });
  it("no human-only route is on the list, and a lookalike path is not", () => {
    for (const r of ["mode", "creator/adopt", "creator/start", "creator/chat", "worker-stops/lift", "comm/allow", "comm/authority", "cs-budget", "complete-faster", "comments", "hooked", "lease/x/y", "observe", "cicd/setup", "definitions/1/edit", "runs/1/delete"]) {
      expect(MACHINE_ROUTE.test(`/api/projects/some-alias/${r}`), r).toBe(false);
    }
  });
  it("a machine route is reachable without the token", async () => {
    const r = await post("lease", headers, {});
    expect(r.statusCode).not.toBe(403);
  });
});

describe("pageTokenOk", () => {
  it("accepts only the exact token in its own cookie", () => {
    expect(pageTokenOk(`a=b; cw_page=${TOKEN}`, TOKEN)).toBe(true);
    for (const c of [undefined, "", `x_cw_page=${TOKEN}`, "cw_page=abab", `cw_page=${TOKEN}00`]) expect(pageTokenOk(c, TOKEN)).toBe(false);
  });
});

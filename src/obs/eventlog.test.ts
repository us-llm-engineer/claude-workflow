// The event log: every call leaves a line on success AND on failure, an internal error's reply carries the id of its line,
// a refusal's text is left as it is, a failed HTTP request answers with its id, the page's own errors are taken (only from the page, rate-limited), the reader finds
// a line by id, and a broken log folder never breaks the call it observes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { KEEP_DAYS, brief, logEvent, resetEventLogForTests } from "./eventlog.js";
import { makeTool } from "../mcp/kit.js";
import { UserError } from "../util/errors.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { buildApp } from "../http/app.js";

let dir: string, saved: string | undefined;
const lines = () => fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).flatMap((n) => fs.readFileSync(path.join(dir, n), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
beforeEach(() => { saved = process.env.CW_EVENT_LOG_DIR; dir = fs.mkdtempSync(path.join(os.tmpdir(), "evlog-")); process.env.CW_EVENT_LOG_DIR = dir; resetEventLogForTests(); });
afterEach(() => { process.env.CW_EVENT_LOG_DIR = saved; fs.rmSync(dir, { recursive: true, force: true }); });

describe("logEvent", () => {
  it("writes one line with time, id, kind, release and pid, into the day's file; secrets are redacted and long strings cut by brief", () => {
    const id = logEvent("server", { event: "x", args: brief({ token: "s3cret", text: "a".repeat(1000) }) }, new Date("2026-11-25T10:00:00Z"));
    const [l] = lines();
    expect(fs.readdirSync(dir)).toEqual(["events-2026-11-25.jsonl"]);
    expect(l).toMatchObject({ id, kind: "server", event: "x", release: "dev", pid: process.pid, ts: "2026-11-25T10:00:00.000Z" });
    expect(JSON.stringify(l)).not.toContain("s3cret");
    expect(String((l!.args as { text: string }).text).length).toBeLessThan(400);
  });
  it("deletes day files older than the keep window on the first write of a day, and keeps the rest", () => {
    const old = new Date(Date.now() - (KEEP_DAYS + 2) * 864e5).toISOString().slice(0, 10), recent = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    for (const d of [old, recent]) fs.writeFileSync(path.join(dir, `events-${d}.jsonl`), "{}\n");
    fs.writeFileSync(path.join(dir, "notes.txt"), "kept");
    logEvent("server", { event: "y" });
    expect(fs.existsSync(path.join(dir, `events-${old}.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `events-${recent}.jsonl`))).toBe(true);
    expect(fs.existsSync(path.join(dir, "notes.txt"))).toBe(true);
  });
  it("never throws: an unwritable folder still returns an id", () => {
    const file = path.join(dir, "not-a-folder"); fs.writeFileSync(file, "x"); process.env.CW_EVENT_LOG_DIR = path.join(file, "sub");
    expect(() => logEvent("server", { event: "z" })).not.toThrow();
    expect(logEvent("server", { event: "z" })).toMatch(/^[0-9a-z]+-[0-9a-f]{6}$/);
  });
});

describe("MCP tool calls (src/mcp/kit.ts)", () => {
  let fx: Fixture; const closers: (() => Promise<void>)[] = [];
  beforeEach(() => { fx = freshProject("evlog-mcp"); });
  afterEach(async () => { for (const c of closers.splice(0)) await c(); fx.cleanup(); });
  async function client(): Promise<(name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>> {
    const server = new McpServer({ name: "t", version: "0" }), tool = makeTool(server, fx.hub, "tester");
    const project = z.string();
    tool("t_ok", "ok", { project, text: z.string() }, () => ({ fine: true }));
    tool("t_refuse", "refuses", { project }, () => { throw new UserError("Refused: no, because of a rule"); });
    tool("t_crash", "crashes", { project, password: z.string() }, () => { throw new TypeError("cannot read x of undefined"); });
    const [a, b] = InMemoryTransport.createLinkedPair(), c = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(b), c.connect(a)]); closers.push(async () => { await c.close(); await server.close(); });
    const alias = fx.hub.registry.list()[0]!.alias;
    return async (name, args) => { const r = await c.callTool({ name, arguments: { project: alias, ...args } }); return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text }; };
  }
  it("logs an ok call, a refusal and an internal error; only the internal error's reply carries its log id; the stack and the whole (redacted) arguments are kept for it", async () => {
    process.env.CW_TEST_SESSION = "session-abcdef-01";
    try {
      const call = await client();
      expect((await call("t_ok", { text: "x".repeat(2000) })).isError).toBe(false);
      const refused = await call("t_refuse", {}); expect(refused.text).toBe("Refused: no, because of a rule");
      const crash = await call("t_crash", { password: "hunter2" });
      const id = /\(log id: ([0-9a-z]+-[0-9a-f]{6});/.exec(crash.text)?.[1];
      expect(crash.text).toMatch(/^internal error: cannot read x of undefined \(log id: /); expect(id).toBeTruthy();
      const ls = lines().filter((l) => l.kind === "mcp");
      expect(ls.map((l) => [l.tool, l.outcome])).toEqual([["t_ok", "ok"], ["t_refuse", "refused"], ["t_crash", "error"]]);
      for (const l of ls) expect(l).toMatchObject({ server: "tester", session: "session-abcdef-01", project: fx.hub.registry.list()[0]!.alias });
      expect(String((ls[0]!.args as { text: string }).text).length).toBeLessThan(400);       // an ok call's arguments are shortened
      const err = ls.find((l) => l.id === id)!;
      expect(err.stack).toMatch(/TypeError: cannot read x of undefined/); expect(JSON.stringify(err)).not.toContain("hunter2");
      expect(ls[1]!.error).toBe("Refused: no, because of a rule");
      expect(err).toMatchObject({ id, tool: "t_crash", outcome: "error" });
    } finally { delete process.env.CW_TEST_SESSION; }
  });
  it("a broken log folder never changes a tool's answer", async () => {
    const file = path.join(dir, "f"); fs.writeFileSync(file, "x"); process.env.CW_EVENT_LOG_DIR = path.join(file, "sub");
    const call = await client();
    expect(await call("t_ok", { text: "a" })).toEqual({ isError: false, text: JSON.stringify({ fine: true }, null, 2) });
    expect((await call("t_refuse", {})).text).toBe("Refused: no, because of a rule");
  });
});

describe("HTTP (src/http/app.ts)", () => {
  const PORT = 18655, TOKEN = "cd".repeat(24), headers = { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` }, page = { ...headers, cookie: `cw_page=${TOKEN}` };
  let fx: Fixture, app: ReturnType<typeof buildApp>, ui: string;
  beforeEach(async () => { fx = freshProject("evlog-http"); ui = fs.mkdtempSync(path.join(os.tmpdir(), "evlog-ui-")); fs.writeFileSync(path.join(ui, "index.html"), "<!doctype html>"); app = buildApp({ port: PORT, hub: fx.hub, uiDist: ui, pageToken: TOKEN, guardHumanRoutes: true }); await app.ready(); });   // as src/http/main.ts starts it
  afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(ui, { recursive: true, force: true }); });
  it("a failed write is logged with its status, route and body, and answers with that line's id; a read that went well is not logged", async () => {
    const alias = fx.hub.registry.list()[0]!.alias;
    expect((await app.inject({ method: "GET", url: `/api/projects/${alias}/overview`, headers })).statusCode).toBe(200);
    const r = await app.inject({ method: "POST", url: `/api/projects/${alias}/human-refs`, headers: page, payload: { title: "", password: "pw-123" } });
    expect(r.statusCode).toBe(400);
    const id = String(r.headers["x-cw-log-id"]);
    const http = lines().filter((l) => l.kind === "http");
    expect(http).toHaveLength(1);
    expect(http[0]).toMatchObject({ id, method: "POST", status: 400, route: "/api/projects/:slug/human-refs", project: alias });
    expect(String(http[0]!.error)).toMatch(/./); expect(JSON.stringify(http[0])).not.toContain("pw-123");
    // a hook's own post (a machine route, one per agent tool call) that went well leaves no line
    await app.inject({ method: "POST", url: `/api/projects/${alias}/hook`, headers, payload: { tool: "Read", session: "abcdef12" } });
    expect(lines().filter((l) => l.kind === "http")).toHaveLength(1);
  });
  it("the page's own errors are taken from the page only, at most 120 a minute, each with an id", async () => {
    const alias = fx.hub.registry.list()[0]!.alias;
    const ok = await app.inject({ method: "POST", url: `/api/projects/${alias}/client-log`, headers: page, payload: { kind: "error", message: "x is undefined", stack: "at render", page: "/?project=a" } });
    expect(ok.statusCode).toBe(200); const id = (ok.json() as { id: string }).id;
    expect(lines().find((l) => l.kind === "ui")).toMatchObject({ id, project: alias, what: "error", message: "x is undefined", stack: "at render" });
    expect(logEvent("server", { kind: "spoofed", id: "fixed-000001", ts: "never" })).toBe("fixed-000001");
    expect(lines().find((l) => l.id === "fixed-000001")).toMatchObject({ kind: "server" });   // a field never overrides the line's own kind or time
    expect((await app.inject({ method: "POST", url: "/api/client-log", headers, payload: { kind: "error", message: "agent" } })).statusCode, "no page token: refused").toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/client-log", headers: page, payload: { kind: "nope", message: "m" } })).statusCode, "bad kind").toBe(400);
    const csp = await app.inject({ method: "POST", url: "/api/client-log", headers: page, payload: { kind: "csp", message: "the page's security policy blocked https://x.example (script-src)", context: { directive: "script-src" } } });
    expect(csp.statusCode, "a CSP block of the page's own code is a known kind").toBe(200);
    expect(lines().some((e) => e.id === csp.json().id && e.kind === "ui" && e.what === "csp"), "logged as a ui event with what=csp").toBe(true);
    let dropped = 0;
    for (let i = 0; i < 125; i++) if ((await app.inject({ method: "POST", url: "/api/client-log", headers: page, payload: { kind: "console", message: `m${i}` } })).json().dropped) dropped++;
    expect(dropped).toBeGreaterThanOrEqual(5);
    expect(lines().filter((l) => l.kind === "ui").length).toBeLessThanOrEqual(120);
  });
});

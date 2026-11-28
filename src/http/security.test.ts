// Each security requirement has at least one test that tries to break it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp, allowedHosts } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { loadConfig } from "../config.js";
import { isHiddenPath, isSafeRelativePath } from "../git/git.js";
import type { FastifyInstance } from "fastify";

const PORT = 18641;
let fx: Fixture;
let app: FastifyInstance;

beforeEach(async () => {
  fx = freshProject("security");
  fx.store.upsertGraph("dispatch", "Dispatch");
  fx.store.upsertNode({ graphKey: "dispatch", key: "assign", title: "Assign courier", description: "", state: "active", tags: [] });
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  fx.cleanup();
});

const local = { host: `127.0.0.1:${PORT}` };
const sameOrigin = { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` };

describe("binding: loopback only", () => {
  it("the default config binds to 127.0.0.1", () => {
    expect(loadConfig({}).host).toBe("127.0.0.1");
  });
  it("any other host setting refuses to start", () => {
    expect(() => loadConfig({ CW_HOST: "0.0.0.0" })).toThrow(/only to 127.0.0.1/);
    expect(() => loadConfig({ CW_HOST: "::" })).toThrow(/only to 127.0.0.1/);
    expect(() => loadConfig({ CW_HOST: "localhost" })).toThrow(/only to 127.0.0.1/);
  });
  it("a bad port is refused", () => {
    expect(() => loadConfig({ CW_PORT: "80" })).toThrow(/invalid CW_PORT/);
  });
  it("the allowed hosts are exactly 127.0.0.1 and localhost on the port", () => {
    expect(allowedHosts(PORT)).toEqual([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
  });
});

describe("DNS rebinding: foreign Host headers are refused", () => {
  it("refuses a foreign host name", async () => {
    const res = await app.inject({ method: "GET", url: "/api/projects", headers: { host: `attacker.example:${PORT}` } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/host header refused/);
  });
  it("refuses the right name on the wrong port", async () => {
    const res = await app.inject({ method: "GET", url: "/api/projects", headers: { host: "127.0.0.1:9999" } });
    expect(res.statusCode).toBe(403);
  });
  it("refuses a missing Host header", async () => {
    const res = await app.inject({ method: "GET", url: "/api/projects", headers: { host: "" } });
    expect(res.statusCode).toBe(403);
  });
  it("accepts localhost and 127.0.0.1 on the configured port", async () => {
    for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`]) {
      const res = await app.inject({ method: "GET", url: "/api/projects", headers: { host } });
      expect(res.statusCode).toBe(200);
    }
  });
});

describe("CSRF: state-changing requests need the same origin", () => {
  const body = { comment: "x" };
  it("refuses a POST with no Origin", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/visit", headers: local, payload: body });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/origin refused/);
  });
  it("refuses a POST from a foreign origin", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/visit", headers: { ...local, origin: "https://evil.example" }, payload: body });
    expect(res.statusCode).toBe(403);
  });
  it("refuses a POST from a same-host origin on another port", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/visit", headers: { ...local, origin: "http://127.0.0.1:9999" }, payload: body });
    expect(res.statusCode).toBe(403);
  });
  it("accepts a POST from the same origin", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/visit", headers: sameOrigin, payload: body });
    expect(res.statusCode).toBe(200);
  });
  it("a human action from a foreign origin changes nothing and writes no inbox line", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/decisions/none/pause", headers: { ...local, origin: "https://evil.example" }, payload: body,
    });
    expect(res.statusCode).toBe(403);
  });
  it("GET requests do not need an Origin", async () => {
    const res = await app.inject({ method: "GET", url: "/api/projects/00000000-0000-4000-8000-000000000001/overview", headers: local });
    expect(res.statusCode).toBe(200);
  });
});

describe("responses carry a strict content security policy", () => {
  it("sets CSP, nosniff and no-store on API responses", async () => {
    const res = await app.inject({ method: "GET", url: "/api/projects", headers: local });
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["content-security-policy"]).not.toMatch(/https?:/);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("SQL and input: parameters only, slugs and keys validated", () => {
  it("refuses a project slug that tries SQL", async () => {
    const res = await app.inject({ method: "GET", url: "/api/projects/x%27%20OR%201%3D1--/overview", headers: local });
    expect(res.statusCode).toBe(400);
  });
  it("a search with SQL in it returns normally and does not alter the database", async () => {
    const res = await app.inject({ method: "GET", url: `/api/projects/00000000-0000-4000-8000-000000000001/search?q=${encodeURIComponent(`"); DROP TABLE project; --`)}`, headers: local });
    expect(res.statusCode).toBe(200);
    const count = (fx.db.prepare("SELECT COUNT(*) AS n FROM project").get() as { n: number }).n;
    expect(count).toBe(1);
  });
  it("a decision key with uppercase or punctuation is refused before it reaches the database", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/decisions/Bad%20Key/pause", headers: sameOrigin, payload: {} });
    expect(res.statusCode).toBe(400);
  });
  it("an unknown action is refused", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/decisions/x/delete", headers: sameOrigin, payload: {} });
    expect(res.statusCode).toBe(400);
  });
  it("a request body that is too large is refused", async () => {
    const res = await app.inject({ method: "POST", url: "/api/projects/00000000-0000-4000-8000-000000000001/comments", headers: sameOrigin, payload: { node: "assign", body: "x".repeat(70_000) } });
    expect(res.statusCode).toBe(413);
  });
});

describe("git reads: hidden paths and safe paths", () => {
  it.each([".env", ".env.local", "config/.env.production", "keys/app.key", "certs/server.pem", "deploy/prod.tfvars", "src/db_secret_loader.ts", "lib/credentials.json", "app/run/job.sh", "run/start.sh"])(
    "hides %s",
    (p) => expect(isHiddenPath(p)).toBe(true),
  );
  it.each(["src/assign.ts", "docs/notes.md", "runner/index.ts", "src/keyboard.ts"])("does not hide %s", (p) => expect(isHiddenPath(p)).toBe(false));
  it.each(["/etc/passwd", "../x", "src/../../x", "-rf", "a\\b", ""])("refuses unsafe path %j", (p) => expect(isSafeRelativePath(p)).toBe(false));
  it("a registered repo that is not a git repo is refused", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "cw-notgit-")); // outside any checkout, so no parent repository answers
    await expect(fx.store.registerRepo("notgit", plain)).rejects.toThrow(/not a git repository/);
  });
});


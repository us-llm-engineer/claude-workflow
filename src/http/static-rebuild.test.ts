// Finding F6 (live run 2, 2026-11-17): the Web UI's hashed assets were listed once at start, so a rebuild left the running page without CSS and scripts (404) until the next restart.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";

const PORT = 18648, host = { host: `127.0.0.1:${PORT}` };
let fx: Fixture, app: FastifyInstance, dist: string;
beforeEach(async () => { fx = freshProject("static"); dist = tempDir("ui-dist"); fs.mkdirSync(path.join(dist, "assets")); fs.writeFileSync(path.join(dist, "index.html"), "<html>old</html>"); fs.writeFileSync(path.join(dist, "assets", "index-OLD.css"), "a{}"); app = buildApp({ port: PORT, hub: fx.hub, uiDist: dist }); await app.ready(); });
afterEach(async () => { await app.close(); fx.cleanup(); });
const get = (url: string) => app.inject({ method: "GET", url, headers: host });

describe("the UI folder is served as it is NOW", () => {
  it("a file that appears after the server started (a rebuild) is served at once, and the new index.html is what / returns", async () => {
    expect((await get("/assets/index-OLD.css")).statusCode).toBe(200);
    expect((await get("/assets/index-NEW.css")).statusCode, "not built yet").toBe(404);
    fs.writeFileSync(path.join(dist, "assets", "index-NEW.css"), "b{}"); fs.writeFileSync(path.join(dist, "index.html"), "<html>new</html>");
    const css = await get("/assets/index-NEW.css"); expect(css.statusCode).toBe(200); expect(css.body).toBe("b{}");
    expect((await get("/")).body).toBe("<html>new</html>");
  });
  it("dotfiles and traversal are still refused", async () => {
    fs.writeFileSync(path.join(dist, ".secret"), "x");
    expect((await get("/.secret")).statusCode).not.toBe(200);
    expect((await get("/../package.json")).statusCode).not.toBe(200);
    expect((await get("/assets/%2e%2e/%2e%2e/package.json")).statusCode).not.toBe(200);
  });
  it("API routes still answer under the wildcard", async () => { expect((await get("/api/projects")).statusCode).toBe(200); });
});

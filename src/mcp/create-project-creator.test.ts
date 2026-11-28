// create_project records the Creator's NAME as well as its session id. Without the name a member that messages the Creator by name is refused
// ("may message only the Creator"): found when the Communication bubble showed "Creator: none set" for a project its Creator had made.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { decide } from "../store/comm.js";
import { getMode } from "../store/modes.js";
import { registerTools } from "./tools.js";

let fx: Fixture, dir: string, srv: http.Server, agents: unknown;
const closers: (() => Promise<void>)[] = [];
beforeEach(async () => {
  fx = freshProject("create-creator"); dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
  srv = http.createServer((req, res) => { if (req.url === "/api/agents") { if (agents === null) { res.statusCode = 500; res.end("x"); return; } res.end(JSON.stringify(agents)); return; } res.statusCode = 404; res.end(); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  process.env.CW_SESSIONS_URL = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/agents`;
  process.env.CW_TEST_SESSION = "me-session-0001";
});
afterEach(async () => { for (const c of closers.splice(0)) await c(); fx.cleanup(); await new Promise((r) => srv.close(r)); fs.rmSync(dir, { recursive: true, force: true }); delete process.env.CW_SESSIONS_URL; delete process.env.CW_TEST_SESSION; });

async function create(alias: string) {
  const server = new McpServer({ name: "workflow", version: "0" });
  registerTools(server, fx.hub, "test-agent", "workflow");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  closers.push(async () => { await client.close(); await server.close(); });
  const res = await client.callTool({ name: "create_project", arguments: { name: "Proj", alias, db_path: path.join(dir, `${alias}.db`) } });
  return { isError: Boolean(res.isError), text: (res.content as { text: string }[])[0]!.text };
}

describe("create_project records who made it", () => {
  it("the Creator's session is bound as the project's push target at creation, with no later call needed", async () => {
    agents = [{ id: "me-session-0001", name: "claude-tmp-8b (3)", location: "local" }];
    expect((await create("proj-bind")).isError).toBe(false);
    expect(fx.hub.open("proj-bind").store.boundAgentSession()).toBe("me-session-0001");
  });
  it("a new project starts in Build-plan craft, and the answer says so; a project with no mode row still reads as Execution", async () => {
    agents = [{ id: "me-session-0001", name: "claude-tmp-8b (3)", location: "local" }];
    const r = await create("proj-mode"); expect(r.isError).toBe(false); expect(r.text).toContain("Build-plan craft");
    const s = fx.hub.open("proj-mode").store; expect(getMode(s)).toMatchObject({ mode: "build_plan", changed_by: "system" });
    expect(getMode(fx.store).mode).toBe("execution");   // the fixture project was made without create_project: no row, as every project made before this release
  });
  it("no session in the call: the project is refused (a project needs a Creator), and nothing is registered", async () => {
    agents = [];
    delete process.env.CW_TEST_SESSION;
    const r = await create("proj-nobind");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/needs a Creator/);
    expect(fx.hub.registry.list().some((e) => e.alias === "proj-nobind")).toBe(false);
  });
  it("the Creator's session id AND its name (without a restart suffix) are stored", async () => {
    agents = [{ id: "me-session-0001", name: "claude-tmp-8b (3)", location: "local" }, { id: "other", name: "someone", location: "local" }];
    expect((await create("proj-one")).isError).toBe(false);
    expect(fx.hub.registry.creatorOf("proj-one")).toMatchObject({ session_id: "me-session-0001", name: "claude-tmp-8b" });
  });
  it("the reason it matters: a member messaging the Creator BY NAME is allowed only when the name was stored", () => {
    const file = (name: string | null) => ({ version: 1 as const, hook_installed_at: null, updated_at: "x", projects: { p: { alias: "proj", creator: { session_id: "cre-1", name }, members: [{ name: "coder", session_id: "id-c", location: "cloud" as const, invited_at: "x", legacy: false }], allow: [] } } });
    expect(decide(file(null), "id-c", "lead").allow).toBe(false);
    expect(decide(file("lead"), "id-c", "lead").allow).toBe(true);
  });
  it("the daemon is unreachable: the project is still created with the session id; the name stays empty and the answer says so", async () => {
    agents = null;
    const r = await create("proj-two");
    expect(r.isError).toBe(false); expect(fx.hub.registry.creatorOf("proj-two")).toMatchObject({ session_id: "me-session-0001" }); expect(fx.hub.registry.creatorOf("proj-two")?.name ?? null).toBeNull();
    expect(r.text).toMatch(/name/i);
  });
  it("the session is not in the daemon's list: the id is stored, no name is invented", async () => {
    agents = [{ id: "other", name: "someone", location: "local" }];
    await create("proj-three");
    expect(fx.hub.registry.creatorOf("proj-three")?.name ?? null).toBeNull();
  });
  it("the stored name never contains a markup character or line break", async () => {
    agents = [{ id: "me-session-0001", name: "a<b>\nc", location: "local" }];
    await create("proj-four");
    expect(fx.hub.registry.creatorOf("proj-four")?.name ?? "").not.toMatch(/[<>\n]/);
  });
});

// delete_project: only the Creator deletes, a backup is kept first, every trace of the project outside its database goes
// (registry, rule file, git gate, subscriptions), and a folder shared with the registry or another project is never touched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { registerTools } from "./tools.js";

let fx: Fixture, dir: string, subs: string;
const closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  fx = freshProject("delete-project"); dir = fs.mkdtempSync(path.join(os.tmpdir(), "dp-")); subs = fs.mkdtempSync(path.join(os.tmpdir(), "dp-subs-"));
  process.env.CW_SESSIONS_URL = "http://127.0.0.1:9/api/agents"; process.env.CW_TEST_SESSION = "creator-session-01"; process.env.QR_SUBSCRIPTIONS = subs;
});
afterEach(async () => {
  for (const c of closers.splice(0)) await c(); fx.cleanup();
  for (const d of [dir, subs]) fs.rmSync(d, { recursive: true, force: true });
  delete process.env.CW_SESSIONS_URL; delete process.env.CW_TEST_SESSION; delete process.env.QR_SUBSCRIPTIONS;
});

async function client() {
  const server = new McpServer({ name: "workflow", version: "0" });
  registerTools(server, fx.hub, "test-agent", "workflow");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), c.connect(a)]);
  closers.push(async () => { await c.close(); await server.close(); });
  return async (name: string, args: Record<string, unknown>) => { const r = await c.callTool({ name, arguments: args }); return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]!.text }; };
}
const sub = (alias: string, id: string) => fs.writeFileSync(path.join(subs, `0123456789abcdef__${id}.json`), JSON.stringify({ version: 1, qr_dir: "/x/sys", qr_bin: "/x/sys/qr", project: alias, project_id: id, url: "http://127.0.0.1:18640",added_at: "2026-11-25T00:00:00Z" }));

describe("delete_project", () => {
  it("the Creator deletes: a readable backup first, then the registry, rule-file and subscription entries and the database files; later calls say unknown", async () => {
    const call = await client();
    const own = path.join(dir, "own"); fs.mkdirSync(own);
    expect((await call("create_project", { name: "Doomed", alias: "doomed", db_path: path.join(own, "doomed.db") })).isError).toBe(false);
    const id = fx.hub.registry.get("doomed").id;
    fx.hub.open("doomed").store.upsertGraph("g", "Kept in the backup");
    sub("doomed", id); sub("other", "11111111-1111-4111-8111-111111111111");
    expect(fx.hub.comm.forProject(id)).toBeTruthy();

    const r = await call("delete_project", { project: "doomed", confirm_alias: "doomed" });
    expect(r.isError, r.text).toBe(false);
    const out = JSON.parse(r.text) as { backup: string; removed: string[]; subscriptions: number };
    expect(fx.hub.registry.list().some((e) => e.alias === "doomed")).toBe(false);
    expect(fx.hub.comm.forProject(id)).toBeUndefined();
    expect(out.subscriptions).toBe(1);
    expect(fs.readdirSync(subs)).toEqual([expect.stringContaining("11111111")]);   // another project's subscription stays
    expect(fs.existsSync(path.join(own, "doomed.db"))).toBe(false);
    expect(fs.existsSync(own)).toBe(false);                                         // its own folder, now empty, goes too
    const b = new Database(out.backup, { readonly: true });
    try {
      expect((b.prepare("SELECT uuid FROM project").get() as { uuid: string }).uuid).toBe(id);
      expect((b.prepare("SELECT title FROM work_graph").all() as { title: string }[]).map((x) => x.title)).toContain("Kept in the backup");
    } finally { b.close(); }
    expect((await call("get_mode", { project: "doomed" })).text).toMatch(/no registered project/);
    // The alias is free again: a future project can take it.
    expect((await call("create_project", { name: "Again", alias: "doomed", db_path: path.join(dir, "again.db") })).isError).toBe(false);
  });

  it("a database kept in the registry's own folder: only its files go, the shared folder and the other project stay", async () => {
    const call = await client();
    expect((await call("create_project", { name: "Shared", alias: "shared-db", db_path: path.join(fx.dir, "shared-db.db") })).isError).toBe(false);
    const r = await call("delete_project", { project: "shared-db", confirm_alias: "shared-db" });
    expect(r.isError, r.text).toBe(false);
    expect(fs.existsSync(path.join(fx.dir, "shared-db.db"))).toBe(false);
    expect(fs.existsSync(path.join(fx.dir, "project.db"))).toBe(true);
    expect(fx.hub.open("test-project-00000000").store.uuid).toBeTruthy();
  });

  it("refuses a caller who is not the Creator, a wrong confirmation and an unknown project, and changes nothing", async () => {
    const call = await client();
    expect((await call("create_project", { name: "Kept", alias: "kept", db_path: path.join(dir, "kept.db") })).isError).toBe(false);
    expect((await call("delete_project", { project: "kept", confirm_alias: "kpt" })).text).toMatch(/confirm_alias must repeat/);
    process.env.CW_TEST_SESSION = "someone-else-0001";
    expect((await call("delete_project", { project: "kept", confirm_alias: "kept" })).text).toMatch(/only the Creator/);
    expect((await call("delete_project", { project: "nope", confirm_alias: "nope" })).text).toMatch(/no registered project/);
    expect(fx.hub.registry.list().some((e) => e.alias === "kept")).toBe(true);
    expect(fs.existsSync(path.join(dir, "kept.db"))).toBe(true);
    expect(fs.existsSync(path.join(fx.dir, "deleted-projects"))).toBe(false);
  });
});

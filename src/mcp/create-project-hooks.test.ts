// (Round 6 Q4): create_project installs the Creator's hooks into the Creator's OWN folder, with a backup, and never fails the creation.
// Claims: (1) a Creator session that runs on this machine gets the six hooks in <its folder>/.claude/settings.local.json, restart_needed is true, and the project alias is in every command; (2) a second project adds its own entries beside the first and nothing is duplicated on a repeat; (3) a session this machine cannot see (a Cloud Creator) gets nothing written and the answer says why; (4) the project is created either way; (5) CW_NO_HOOK_INSTALL=1 skips it; (6) other settings survive and an old file is backed up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { CREATOR_HOOKS, settingsFileFor } from "../store/hooks-install.js";
import { registerTools } from "./tools.js";

let fx: Fixture, cfg: string, folder: string, dbs: string, closers: (() => Promise<void>)[];
const SID = "cre-hooks-0001-aaaa", read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
const seen = () => fs.writeFileSync(path.join(cfg, "sessions", "1.json"), JSON.stringify({ pid: process.pid, sessionId: "11111111-2222-4333-8444-555555555555", cwd: folder, kind: "interactive" }));
beforeEach(() => {
  fx = freshProject("cph"); cfg = fs.mkdtempSync(path.join(os.tmpdir(), "cph-cfg-")); folder = fs.mkdtempSync(path.join(os.tmpdir(), "cph-cwd-")); dbs = fs.mkdtempSync(path.join(os.tmpdir(), "cph-db-")); closers = [];
  fs.mkdirSync(path.join(cfg, "sessions")); process.env.CLAUDE_CONFIG_DIR = cfg; process.env.CW_TEST_SESSION = "11111111-2222-4333-8444-555555555555"; process.env.CW_SESSIONS_URL = "http://127.0.0.1:1/api/agents"; delete process.env.CW_NO_HOOK_INSTALL;
});
afterEach(async () => { for (const c of closers) await c(); fx.cleanup(); for (const d of [cfg, folder, dbs]) fs.rmSync(d, { recursive: true, force: true }); for (const k of ["CLAUDE_CONFIG_DIR", "CW_TEST_SESSION", "CW_SESSIONS_URL", "CW_NO_HOOK_INSTALL"]) delete process.env[k]; });

async function create(alias: string): Promise<{ isError: boolean; json: { hooks?: { added: string[]; present: string[]; error: string | null }; restart_needed: boolean; project: string } }> {
  const server = new McpServer({ name: "workflow", version: "0" }); registerTools(server, fx.hub, "test-agent", "workflow");
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "t", version: "0" }); await Promise.all([server.connect(b), client.connect(a)]);
  closers.push(async () => { await client.close(); await server.close(); });
  const res = await client.callTool({ name: "create_project", arguments: { name: `Project ${alias}`, alias, db_path: path.join(dbs, `${alias}.db`) } });
  const text = (res.content as { text: string }[])[0]!.text; return { isError: Boolean(res.isError), json: res.isError ? ({} as never) : JSON.parse(text) };
}

describe("create_project installs the Creator's hooks", () => {
  it("a Creator that runs on this machine gets all six hooks in its own folder, with the alias in each command, and is told to restart", async () => {
    seen(); const r = await create("alpha-one");
    expect(r.isError).toBe(false); expect(r.json.restart_needed).toBe(true); expect(r.json.hooks).toMatchObject({ error: null }); expect(r.json.hooks!.added).toHaveLength(CREATOR_HOOKS.length);
    const h = read(settingsFileFor(folder)).hooks, all = Object.values(h).flat() as { hooks: { command: string }[] }[];
    expect(all).toHaveLength(CREATOR_HOOKS.length); for (const b of all) expect(b.hooks[0]!.command).toMatch(/^CW_PROJECT=alpha-one node .*\/hooks\/[a-z-]+\.mjs$/);
  });
  it("a second project adds its own entries beside the first; nothing is duplicated; other settings and an old file survive with a backup", async () => {
    fs.mkdirSync(path.dirname(settingsFileFor(folder)), { recursive: true }); fs.writeFileSync(settingsFileFor(folder), JSON.stringify({ model: "haiku", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }));
    seen(); await create("alpha-one"); const r2 = await create("beta-two");
    expect(r2.json.hooks!.added).toHaveLength(CREATOR_HOOKS.length); const s = read(settingsFileFor(folder));
    expect(s.model).toBe("haiku"); expect(s.hooks.SessionStart).toHaveLength(1); expect(s.hooks.Stop.map((b: { hooks: { command: string }[] }) => b.hooks[0]!.command.split(" ")[0])).toEqual(["CW_PROJECT=alpha-one", "CW_PROJECT=beta-two"]);
    expect(fs.readdirSync(path.dirname(settingsFileFor(folder))).filter((f) => f.includes(".bak-cw-")).length, "the old file was backed up before the first change").toBeGreaterThanOrEqual(1);
  });
  it("a Creator this machine cannot see (a Cloud Creator) gets nothing written, the answer says why, and the project is still created", async () => {
    const r = await create("cloud-one");
    expect(r.isError).toBe(false); expect(r.json.project).toBe("cloud-one"); expect(r.json.restart_needed).toBe(false); expect(r.json.hooks!.error).toMatch(/not running on this machine.*Cloud Creator keeps its hooks on its own VM/); expect(r.json.hooks!.added).toEqual([]);
    expect(fs.existsSync(settingsFileFor(folder))).toBe(false); expect(fx.hub.registry.list().some((e) => e.alias === "cloud-one")).toBe(true);
  });
  it("a damaged settings file is left untouched and reported, and the project is still created", async () => {
    fs.mkdirSync(path.dirname(settingsFileFor(folder)), { recursive: true }); fs.writeFileSync(settingsFileFor(folder), "{ not json"); seen();
    const r = await create("damaged-one"); expect(r.isError).toBe(false); expect(r.json.hooks!.error).toMatch(/nothing was changed/); expect(fs.readFileSync(settingsFileFor(folder), "utf8")).toBe("{ not json");
  });
  it("CW_NO_HOOK_INSTALL=1 skips the installation", async () => { process.env.CW_NO_HOOK_INSTALL = "1"; seen(); const r = await create("skip-one"); expect(r.json.hooks).toBeUndefined(); expect(r.json.restart_needed).toBe(false); expect(fs.existsSync(settingsFileFor(folder))).toBe(false); });
});

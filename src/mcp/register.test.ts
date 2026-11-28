// The tool layer opens a project before each tool body; registering is the one tool that must not need that.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ProjectHub } from "../project.js";
import { Registry } from "../registry.js";
import { registerTools } from "./tools.js";

let root: string;
let client: Client;
const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError === true, text: r.content[0]!.text };
};

beforeEach(async () => {
  process.env.CW_TEST_SESSION = "register-test-creator-session";   // a project needs a Creator: create_project records the calling session
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cw-register-"));
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, new ProjectHub(new Registry(path.join(root, "registry.json"))), "agent-test", "workflow");
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterEach(() => { delete process.env.CW_TEST_SESSION; fs.rmSync(root, { recursive: true, force: true }); });

describe("create_project through the tool layer", () => {
  it("creates a project under an alias, returns only that alias, and the next tool takes it", async () => {
    const db = path.join(root, "p", "project.db");
    fs.mkdirSync(path.dirname(db));
    const made = await call("create_project", { name: "New", alias: "new-one", db_path: db });
    expect(made.error, made.text).toBe(false);
    const id = JSON.parse(made.text).project as string;
    expect(id).toBe("new-one");
    expect(made.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(fs.existsSync(db)).toBe(true);
    const next = await call("search_decisions", { project: id });
    expect(next.error, next.text).toBe(false);
  });

  it("refuses a second project on the same database file, leaving it in place", async () => {
    const db = path.join(root, "p", "project.db");
    fs.mkdirSync(path.dirname(db));
    await call("create_project", { name: "New", alias: "new-one", db_path: db });
    const before = fs.statSync(db).size;
    const again = await call("create_project", { name: "Other", alias: "other-one", db_path: db });
    expect(again.error).toBe(true);
    expect(fs.statSync(db).size).toBe(before);
  });

  it("refuses a relative db_path", async () => {
    expect((await call("create_project", { name: "x", alias: "x-y", db_path: "rel/project.db" })).error).toBe(true);
  });

  it("other tools refuse a UUID and an alias nobody registered; an alias must be lowercase words", async () => {
    const uuid = await call("search_decisions", { project: "11111111-1111-4111-8111-111111111111" });
    expect(uuid.error).toBe(true);
    expect((await call("create_project", { name: "x", alias: "Bad Alias", db_path: "/tmp/x.db" })).error).toBe(true);
    const ghost = await call("search_decisions", { project: "not-registered" });
    expect(ghost.error).toBe(true);
    expect(ghost.text).toContain("no registered project");
  });

  it("a created project is in the registry at once, and so in the Web UI list", async () => {
    const db = path.join(root, "p", "project.db");
    fs.mkdirSync(path.dirname(db));
    const alias = JSON.parse((await call("create_project", { name: "New", alias: "new-one", db_path: db })).text).project as string;
    const reg = new Registry(path.join(root, "registry.json"));
    expect(reg.list().map((p) => p.alias)).toContain(alias);
  });
});

// add_system_of_refs / remove_system_of_refs over the MCP path an agent uses.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { registerTools } from "./tools.js";

let fx: Fixture, folder: string, qrdir: string, saved: Record<string, string | undefined>;
const closers: (() => Promise<void>)[] = [];
async function call(name: string, args: Record<string, unknown>) {
  const server = new McpServer({ name: "workflow", version: "0" });
  registerTools(server, fx.hub, "test-agent", "workflow");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  closers.push(async () => { await client.close(); await server.close(); });
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]!.text;
  return { isError: Boolean(res.isError), text, json: res.isError ? null : JSON.parse(text) };
}
beforeEach(() => {
  fx = freshProject("sysrefs");
  saved = { QR_SUBSCRIPTIONS: process.env.QR_SUBSCRIPTIONS, CW_PORT: process.env.CW_PORT, CW_QR_SCRIPT: process.env.CW_QR_SCRIPT };
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "subs-")); process.env.QR_SUBSCRIPTIONS = folder; process.env.CW_PORT = "18640";
  qrdir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qrdir-")));
  // One qr, no copies: the system is a data folder; the stub one script lives outside it.
  fs.writeFileSync(path.join(qrdir, "refs.sqlite"), ""); fs.writeFileSync(path.join(folder, "..", path.basename(qrdir) + "-qr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.CW_QR_SCRIPT = path.join(folder, "..", path.basename(qrdir) + "-qr");
});
afterEach(async () => { for (const c of closers.splice(0)) await c(); fx.cleanup(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
const alias = () => fx.hub.registry.list()[0]!.alias;

describe("add_system_of_refs", () => {
  it("subscribes the project: one file in the global folder naming the project's id, and says who else is subscribed", async () => {
    const r = await call("add_system_of_refs", { project: alias(), file_path_to_qr_refs: path.join(qrdir, "refs.sqlite") });
    expect(r.isError, r.text).toBe(false);
    expect(r.json).toMatchObject({ project: alias(), system: qrdir, qr: process.env.CW_QR_SCRIPT, created: true, indexed: true, pushes_to: "http://127.0.0.1:18640", subscribers_of_this_system: [alias()] });
    const files = fs.readdirSync(folder); expect(files).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(folder, files[0]!), "utf8"))).toMatchObject({ project_id: fx.hub.registry.list()[0]!.id, qr_dir: qrdir, url: "http://127.0.0.1:18640", version: 1 });
    expect((await call("add_system_of_refs", { project: alias(), file_path_to_qr_refs: qrdir })).json.created).toBe(false);
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });
  it("refuses an unknown project, a path that is not a system of refs and a relative path, and writes nothing", async () => {
    expect((await call("add_system_of_refs", { project: "no-such-project", file_path_to_qr_refs: qrdir })).text).toMatch(/no registered project/);
    expect((await call("add_system_of_refs", { project: alias(), file_path_to_qr_refs: os.tmpdir() })).text).toMatch(/no refs\.sqlite/);
    expect((await call("add_system_of_refs", { project: alias(), file_path_to_qr_refs: "qr/refs.sqlite" })).text).toMatch(/absolute/);
    expect(fs.readdirSync(folder)).toEqual([]);
  });
  it("takes no peer, coder, reviewer or label argument and no path to the Web UI (the address is the server's own)", async () => {
    const server = new McpServer({ name: "workflow", version: "0" });
    registerTools(server, fx.hub, "t", "workflow");
    const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(b), client.connect(a)]); closers.push(async () => { await client.close(); await server.close(); });
    const tool = (await client.listTools()).tools.find((t) => t.name === "add_system_of_refs")!;
    expect(Object.keys((tool.inputSchema as { properties: object }).properties).sort()).toEqual(["file_path_to_qr_refs", "project"]);
  });
});

describe("remove_system_of_refs", () => {
  it("removes the subscription and reports false the second time", async () => {
    await call("add_system_of_refs", { project: alias(), file_path_to_qr_refs: qrdir });
    expect((await call("remove_system_of_refs", { project: alias(), file_path_to_qr_refs: qrdir })).json).toEqual({ project: alias(), removed: true });
    expect(fs.readdirSync(folder)).toEqual([]);
    expect((await call("remove_system_of_refs", { project: alias(), file_path_to_qr_refs: qrdir })).json.removed).toBe(false);
    expect(fs.existsSync(path.join(qrdir, "refs.sqlite"))).toBe(true);
  });
});

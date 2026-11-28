// The execution tools over MCP: who may delegate, that a Worker session only codes, and that the Creator's grant opens the page for it.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, workerPermissionFixture, type Fixture, DEEP } from "../test-helpers.js";
import { currentEpoch, leaseRenew } from "../store/lease.js";
import { registerTools, type Group } from "./tools.js";
const REF = [{ address: "url:https://example.org/ref", title: "the passage" }];   // a new atomic task is created with a non-empty `references`

let fx: Fixture, dir: string, srv: http.Server, wf: Client, graph: Client;
const closers: (() => Promise<void>)[] = [];
const as = (session: string) => { process.env.CW_TEST_SESSION = session; };
const connect = async (group: Group): Promise<Client> => {
  const server = new McpServer({ name: group, version: "0" }); registerTools(server, fx.hub, "test-agent", group);
  const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]); closers.push(async () => { await client.close(); await server.close(); }); return client;
};
const call = async (c: Client, name: string, args: Record<string, unknown>) => { const r = await c.callTool({ name, arguments: { project: "ex-proj", ...args } }); const text = (r.content as { text: string }[])[0]!.text; return { isError: Boolean(r.isError), text, json: r.isError ? null : JSON.parse(text) }; };
const CREATOR = "creator-session-01", WORKER = "worker-session-99";
beforeEach(async () => {
  fx = freshProject("ex"); dir = fs.mkdtempSync(path.join(os.tmpdir(), "ex-"));
  srv = http.createServer((_req, res) => { res.end("[]"); }); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  process.env.CW_SESSIONS_URL = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/agents`;
  as(CREATOR); wf = await connect("workflow"); graph = await connect("graph");
  expect((await call(wf, "create_project", { name: "Proj", alias: "ex-proj", db_path: path.join(dir, "ex.db") })).isError).toBe(false);
  { const pdb = new Database(path.join(dir, "ex.db")); pdb.prepare("UPDATE project SET strict_edges = 0").run(); pdb.prepare("UPDATE project_mode SET mode = 'execution'").run(); pdb.close(); }   // and already in Execution (a new project starts in Build-plan craft, )   // these tests are about delegation: the project is lax about edges, as demo-platform is
  const g = (await call(graph, "upsert_graph", { name: "build", title: "Build", ...DEEP("build") })).json.id;
  for (const n of ["one", "two"]) { const id = (await call(graph, "upsert_node", { graph: g, name: n, title: `Node ${n}`, before: ["build-1"] })).json.id; await call(graph, "upsert_checklist_item", { node: id, name: "t", title: "the one task", references: REF }); }
  { const pdb = new Database(path.join(dir, "ex.db")); pdb.prepare("UPDATE lab_reading SET read_at = '2026-11-18T00:00:00Z', read_by = 'test' WHERE read_at IS NULL").run(); pdb.close(); }   // the project's own database (create_project above), not the fixture's: these tests are about delegation, so the tasks' Reading references are already read
});
afterEach(async () => { for (const c of closers.splice(0)) await c(); fx.cleanup(); await new Promise((r) => srv.close(r)); fs.rmSync(dir, { recursive: true, force: true }); delete process.env.CW_TEST_SESSION; delete process.env.CW_SESSIONS_URL; });

describe("delegation over MCP", () => {
  it("the delegate_work TOOL refuses a Work item with no atomic task, says what to do, and writes nothing", async () => {
    const g = (await call(graph, "search_graph", { key_word: "build", kind: "graph" })).json.results[0].id;
    await call(graph, "upsert_node", { graph: g, name: "bare", title: "A bare item", before: ["build-1"] });
    const before = fx.db.prepare("SELECT COUNT(*) AS n FROM work_delegation").get();
    const r = await call(wf, "delegate_work", { node: "bare", session: WORKER });
    expect(r.isError).toBe(true); expect(r.text).toMatch(/has no atomic task.*upsert_checklist_item/s);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM work_delegation").get()).toEqual(before);
  });
  it("the Creator reads the queue and delegates; a Worker may read the queue but not delegate, and nothing is written by the refusal", async () => {
    expect((await call(wf, "next_work", {})).json.candidates.map((c: { node: string }) => c.node)).toEqual(["one", "two"]);
    as(WORKER);
    expect((await call(wf, "next_work", {})).isError, "reading is open to a Worker").toBe(false);
    const r = await call(wf, "delegate_work", { node: "one", session: WORKER }); expect(r.isError).toBe(true); expect(r.text).toMatch(/Worker session|Only the Creator/);
    as(CREATOR);
    const dl = await call(wf, "delegate_work", { node: "one", session: WORKER }); expect(dl.json, `delegate_work said: ${dl.text}`).toMatchObject({ node: "one", open: 1 });
    const again = await call(wf, "delegate_work", { node: "two", session: "other-session-0002" }); expect(again.isError).toBe(true); expect(again.text).toMatch(/wait \d+ more seconds?/);
    expect((await call(wf, "next_work", {})).json.open.map((o: { node: string }) => o.node)).toEqual(["one"]);
  });
  it("a Worker is refused the page's tools; allow_worker only QUEUES one permission in the desktop app; the human's grant opens that class only; the Creator cannot revoke; a Worker cannot ask", async () => {
    const perm = await workerPermissionFixture();
    const fake = path.join(dir, "claude-manage"), argsLog = path.join(dir, "relay-args.json");
    fs.writeFileSync(fake, `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nconsole.log("\\u2713 queued 120000-abcd: [ACCESS] Worker permission");\n`); fs.chmodSync(fake, 0o755);
    process.env.CW_CLAUDE_MANAGE = fake;
    try {
      const uuid = fx.hub.open("ex-proj").store.uuid;
      as(WORKER);
      expect((await call(graph, "search_graph", {})).isError, "reading is allowed").toBe(false);
      const refused = await call(graph, "upsert_graph", { name: "mine", title: "Mine", ...DEEP("mine") }); expect(refused.isError).toBe(true); expect(refused.text).toMatch(/no plan permission.*Why:.*What to do:.*allow_worker/s);
      expect((await call(wf, "allow_worker", { session: WORKER, permission: "plan", reason: "I want to plan my own work here" })).isError, "a Worker cannot ask for itself").toBe(true);
      as(CREATOR);
      expect((await call(wf, "allow_worker", { session: WORKER, permission: "plan", reason: "short" })).isError, "a reason of 15+ characters").toBe(true);
      const asked = await call(wf, "allow_worker", { session: WORKER, permission: "plan", reason: "the Worker splits its own graph into nodes while it codes" });
      expect(asked.isError, asked.text).toBe(false);
      expect(asked.json).toMatchObject({ status: "queued", relay_id: "120000-abcd", permission: "plan" });
      expect(asked.json.tools).toContain("upsert_graph");
      const relayArgs = JSON.parse(fs.readFileSync(argsLog, "utf8")) as string[];
      expect(relayArgs.slice(0, 4)).toEqual(["grants", "request", "worker_permission", `${uuid}/${WORKER}/plan`]);
      expect(relayArgs[5]).toContain("the Worker splits its own graph");
      expect(relayArgs[5]!.split("\n").every((l) => l.split(" ").filter(Boolean).length <= 40), "every reason line at most 40 words").toBe(true);
      expect((await call(wf, "allow_worker", { session: WORKER, permission: "plan", reason: "the Worker splits its own graph into nodes while it codes" })).text).toMatch(/still waiting/);
      expect((await call(wf, "allow_worker", { session: WORKER })).json.permissions).toEqual([{ session: WORKER, granted: [], waiting: [expect.objectContaining({ permission: "plan", relay_id: "120000-abcd" })] }]);
      as(WORKER); expect((await call(graph, "upsert_graph", { name: "mine", title: "Mine", ...DEEP("mine") })).isError, "queued is not granted").toBe(true);
      perm.grant(uuid, WORKER, "plan");                                                         // the human pressed Grant in the desktop app
      expect((await call(graph, "upsert_graph", { name: "mine", title: "Mine", ...DEEP("mine") })).isError, "granted: plan tools open").toBe(false);
      expect((await call(graph, "upsert_tag", { name: "mine", kind: "other" })).text, "note stays closed").toMatch(/no note permission/);
      as(CREATOR);
      expect((await call(wf, "allow_worker", { session: WORKER })).json.permissions).toEqual([{ session: WORKER, granted: ["plan"], waiting: [] }]);
      expect((await call(wf, "allow_worker", { session: WORKER, permission: "plan", reason: "the Worker splits its own graph into nodes while it codes" })).text).toMatch(/already holds/);
      expect((await call(wf, "allow_worker", { session: WORKER, revoke: true })).text).toMatch(/Only the human revokes/);
      perm.revoke(uuid, WORKER, "plan");                                                        // the human pressed Revoke
      as(WORKER); expect((await call(graph, "upsert_graph", { name: "mine2", title: "Mine two", ...DEEP("mine2") })).isError).toBe(true);
      // the desktop app refuses: the reason is passed back and the attempt is kept as history
      as(CREATOR); fs.writeFileSync(fake, "#!/bin/sh\necho 'refused: the same request is already waiting in the queue' >&2\nexit 1\n");
      const r2 = await call(wf, "allow_worker", { session: WORKER, permission: "note", reason: "the Worker logs its own attempts on the node" });
      expect(r2.isError).toBe(true); expect(r2.text).toMatch(/the desktop app did not take the request: refused: the same request/);
    } finally { perm.restore(); delete process.env.CW_CLAUDE_MANAGE; }
  });
  it("a node goes active only through a delegation record: an allowed Worker cannot mark a node active unless the Creator delegated it to that session", async () => {
    const g = (await call(graph, "search_graph", { key_word: "build", kind: "graph" })).json.results[0].id;
    const perm = await workerPermissionFixture(); closers.push(async () => perm.restore());
    perm.grant(fx.hub.open("ex-proj").store.uuid, WORKER, "note");   // upsert_node is a note tool: the human granted that permission
    as(WORKER);
    const refused = await call(graph, "upsert_node", { graph: g, name: "one", title: "Node one", state: "active" });
    expect(refused.isError).toBe(true); expect(refused.text).toMatch(/cannot mark one active.*delegation record/s);
    as(CREATOR); expect((await call(wf, "delegate_work", { node: "one", session: WORKER })).isError).toBe(false);
    as(WORKER); leaseRenew(fx.hub.open("ex-proj").store, WORKER, currentEpoch(fx.hub.open("ex-proj").store));   // the lease-gate hook renews it on every call of a real Worker
    const own = await call(graph, "upsert_node", { graph: g, name: "one", title: "Node one", state: "active" });
    expect(own.isError, own.text).toBe(false);   // its own delegation
    expect((await call(graph, "upsert_node", { graph: g, name: "two", title: "Node two", state: "active" })).isError, "a node it was not given").toBe(true);
    as(CREATOR); expect((await call(graph, "upsert_node", { graph: g, name: "two", title: "Node two", state: "active" })).isError, "the Creator is not held back").toBe(false);
  });
  it("release_work needs the Creator and a reason; get_peer_searches reads", async () => {
    await call(wf, "delegate_work", { node: "one", session: WORKER });
    as(WORKER); expect((await call(wf, "release_work", { node: "one", reason: "a worker may not release this one" })).isError).toBe(true);
    as(CREATOR); expect((await call(wf, "release_work", { node: "one", reason: "short" })).isError).toBe(true);
    expect((await call(wf, "release_work", { node: "one", reason: "the worker session is gone for good" })).json).toEqual({ released: "one" });
    expect((await call(wf, "get_peer_searches", {})).json).toEqual({ searches: [] });
  });
});

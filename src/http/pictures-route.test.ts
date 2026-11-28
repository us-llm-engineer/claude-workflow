// The picture routes: the first read of a source makes its pictures due, whether the read came from the quick-read MCP or from the read event of a
// plain read; a stranger session is recorded too (fallback) so no reader escapes; the read gate lists them; a subset copy is refused; a compaction starts over; a
// Work item shows the pictures of the sources its Reading references cite; owners are checked, attached by the Creator only, and detached.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";
import { setSourceOf, realSourceOf } from "../store/qr-confirm.js";

const PORT = 18653, headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const CRE = "cre-3333-0000-0000", STRANGER = "str-9999-0000-0001";
const SESSION = "11111111-2222-4333-8444-555555555555", REC = "aaaaaaaa-1111-4222-8333-444444444444";
const PNG_A = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), PNG_B = Buffer.from("89504e470d0a1a0a00000001ffee", "hex");
const img = (b: Buffer) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b.toString("base64") } });
let fx: Fixture, app: FastifyInstance, alias: string, projects: string, prevProjects: string | undefined;
beforeEach(async () => {
  fx = freshProject("pictures-route"); const pid = fx.hub.registry.list()[0]!.id; alias = fx.hub.registry.list()[0]!.alias;
  fx.hub.registry.setCreator(pid, { session_id: CRE, name: "boss" }); fx.hub.syncComm(pid);
  projects = tempDir("claude-projects"); fs.mkdirSync(path.join(projects, "-f"));
  fs.writeFileSync(path.join(projects, "-f", `${SESSION}.jsonl`), JSON.stringify({ type: "user", uuid: REC, origin: { kind: "human" }, userType: "external", message: { content: [{ type: "text", text: "a [Image #1] b [Image #2]" }, img(PNG_A), img(PNG_B)] } }) + "\n");
  prevProjects = process.env.CW_CLAUDE_PROJECTS; process.env.CW_CLAUDE_PROJECTS = projects;
  setSourceOf((doc) => (doc === "hp-1" ? { doc, kind: "human-prompt", address: `${SESSION}/${REC}` } : null));
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); setSourceOf(realSourceOf); if (prevProjects === undefined) delete process.env.CW_CLAUDE_PROJECTS; else process.env.CW_CLAUDE_PROJECTS = prevProjects; fs.rmSync(projects, { recursive: true, force: true }); });
const post = (url: string, body: unknown) => app.inject({ method: "POST", url: `/api/projects/${alias}${url}`, headers, payload: JSON.stringify(body) }).then((r) => r.json());
const gate = (sid: string) => app.inject({ method: "GET", url: `/api/projects/${alias}/read-gate?session_id=${sid}`, headers }).then((r) => r.json());

describe("pictures due per source", () => {
  it("a member's first read: both pictures due; a later read: still due, not recorded twice; then a subset copy is refused and the full set is not", async () => {
    const first = await post("/observe/picture-due", { session_id: CRE, ref: "hp-1~abcd1234" });
    expect(first.ok).toBe(true); expect(first.first).toBe(true); expect(first.pictures).toHaveLength(2);
    const again = await post("/observe/picture-due", { session_id: CRE, ref: "hp-1~bcde2345" });
    expect(again.first).toBe(false); expect(again.pictures.map((p: { id: number }) => p.id)).toEqual(first.pictures.map((p: { id: number }) => p.id));
    expect((await gate(CRE)).pictures_due).toHaveLength(2);
    const ids = first.pictures.map((p: { id: number }) => p.id);
    expect(await post("/observe/image-copy", { session_id: CRE, picture_ids: [ids[0]] })).toMatchObject({ ok: false, reason: expect.stringMatching(/ONE call/) });
    expect(await post("/observe/image-copy", { session_id: CRE, ids: [1] })).toMatchObject({ ok: false, reason: expect.stringMatching(/no longer exist/) });
    const plan = await post("/observe/image-copy", { session_id: CRE });
    expect(plan.ok).toBe(true); expect(plan.items.map((i: { data_base64: string }) => Buffer.from(i.data_base64, "base64").equals(PNG_A))).toEqual([true, false]);
    expect(await post("/observe/image-copied", { session_id: CRE, copies: [{ id: ids[0], path: "/w/a.png", kind: "picture" }] })).toMatchObject({ ok: false, reason: expect.stringMatching(/missing/) });
    expect(await post("/observe/image-copied", { session_id: CRE, copies: ids.map((id: number, i: number) => ({ id, path: `/w/${i}.png`, kind: "picture" })) })).toEqual({ ok: true });
    const g = await gate(CRE); expect(g.pictures_due).toEqual([]); expect(g.images_to_read.map((x: { path: string }) => x.path)).toEqual(["/w/0.png", "/w/1.png"]);
    expect((await post("/observe/image-read", { session_id: CRE, path: "/w/0.png" })).read).toBe(1);
    expect(await post("/observe/compacted", { session_id: CRE })).toMatchObject({ pictures_obsolete: 2 });
    expect((await post("/observe/picture-due", { session_id: CRE, ref: "hp-1~abcd1234" })).first, "a compaction starts over").toBe(true);
  });
  it("a plain read event makes them due too (no MCP call); a stranger session is refused without fallback and recorded with it", async () => {
    await post("/observe/read", { verb: "read", doc: "hp-1", uuid: "abcd1234", ok: true, source: "local", session_id: CRE });
    await new Promise((r) => setTimeout(r, 50));
    expect((await gate(CRE)).pictures_due).toHaveLength(2);
    expect(await post("/observe/picture-due", { session_id: STRANGER, ref: "hp-1~abcd1234" })).toMatchObject({ ok: false, reason: expect.stringMatching(/not a member/) });
    expect((await app.inject({ method: "POST", url: `/api/projects/${alias}/observe/picture-due?fallback=1`, headers, payload: JSON.stringify({ session_id: STRANGER, ref: "hp-1~abcd1234" }) }).then((r) => r.json())).pictures).toHaveLength(2);
  });
  it("a document that is not a registered source has no pictures", async () => {
    expect(await post("/observe/picture-due", { session_id: CRE, ref: "code-x~abcd1234" })).toMatchObject({ ok: true, first: false, pictures: [] });
  });
});

describe("a Work item shows the pictures of the sources its Reading references cite", () => {
  it("lists each picture with its source and serves its bytes; a node citing no source lists nothing", async () => {
    fx.store.upsertGraph("g", "G"); fx.store.upsertNode({ graphKey: "g", key: "n1", title: "n1" });
    fx.db.prepare("INSERT INTO checklist_item (project_id, node_id, key, title) SELECT project_id, id, 't', 't' FROM work_node WHERE key = 'n1'").run();
    fx.db.prepare("INSERT INTO lab_reading (project_id, checklist_item_id, node_id, address, title, added_by) SELECT c.project_id, c.id, c.node_id, 'qr:hp-1~abcd1234', 't', 'x' FROM checklist_item c WHERE c.key = 't'").run();
    const rows = await app.inject({ method: "GET", url: `/api/projects/${alias}/nodes/n1/image-references`, headers }).then((r) => r.json());
    expect(rows.map((r: { source: string; title: string }) => [r.source, r.title])).toEqual([["hp-1", "[Image #1] of the prompt aaaaaaaa"], ["hp-1", "[Image #2] of the prompt aaaaaaaa"]]);
    const pic = await app.inject({ method: "GET", url: `/api/projects/${alias}${rows[1].image}`, headers });
    expect(pic.statusCode).toBe(200); expect(pic.rawPayload.equals(PNG_B)).toBe(true);
    expect((await app.inject({ method: "GET", url: `/api/projects/${alias}/source-pictures/hp-1/${"0".repeat(64)}/image`, headers })).statusCode).toBe(404);
  });
});

describe("owners", () => {
  it("check finds this project's tasks; attach is the Creator's only, makes Reading references, and detach undoes an unread one", async () => {
    fx.store.upsertGraph("g", "G"); fx.store.upsertNode({ graphKey: "g", key: "n1", title: "n1" });
    fx.db.prepare("INSERT INTO checklist_item (project_id, node_id, key, title) SELECT project_id, id, 't', 't' FROM work_node WHERE key = 'n1'").run();
    const task = fx.store.uuidOf("item", "t", "n1");
    expect(await post("/observe/owners", { session_id: CRE, owners: [task, "99999999-0000-4000-8000-000000000000"], mode: "check" })).toEqual({ ok: true, found: [task] });
    expect(await post("/observe/owners", { session_id: STRANGER, owners: [task], mode: "attach", address: "qr:hp-1~abcd1234" })).toMatchObject({ ok: false, reason: expect.stringMatching(/only the Creator/) });
    const att = await post("/observe/owners", { session_id: CRE, owners: [task], mode: "attach", address: "qr:hp-1~abcd1234", title: "why" });
    expect(att.ok, JSON.stringify(att)).toBe(true);
    expect(fx.db.prepare("SELECT address, title FROM lab_reading").all()).toEqual([{ address: "qr:hp-1~abcd1234", title: "why" }]);
    expect(await post("/observe/owners", { session_id: CRE, owners: [task], mode: "detach", address: "qr:hp-1~abcd1234" })).toEqual({ ok: true, detached: 1 });
  });
});

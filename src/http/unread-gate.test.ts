// The unread-reading gate: a coder with an assigned reading it has not read may send nothing. The daemon asks this route before it delivers.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "./app.js";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18645;
const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const ONE = "00000000-0000-4000-8000-000000000001";
const TWO = "00000000-0000-4000-8000-000000000002";
const DOC_A = "web:otel.memorylimiter-readme", UUID_A = "4b29f1a6-3d04-4687-a888-5ee753b83be7";
const DOC_B = "paper:1607.00133.06-3", UUID_B = "6e3f8b77-1111-4222-8333-444455556666";
let fx: Fixture; let app: FastifyInstance; let two: ReturnType<Fixture["hub"]["register"]>;
beforeEach(async () => {
  fx = freshProject("ug");
  fx.hub.registry.setCreator(ONE, { session_id: "11111111-aaaa-4aaa-8aaa-111111111111", name: "boss-one" });
  two = fx.hub.register({ name: "Second project", dir: tempDir("ug2"), id: TWO, alias: "second", creator: { session_id: "22222222-bbbb-4bbb-8bbb-222222222222", name: "boss-two" } });
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(path.dirname(two.db.name), { recursive: true, force: true }); });
const post = (route: string, body: unknown) => app.inject({ method: "POST", url: `/api/projects/auto/observe/${route}`, headers, payload: JSON.stringify(body) });
const unread = async (peer?: string) => app.inject({ method: "GET", url: `/api/projects/auto/observe/unread${peer === undefined ? "" : `?peer=${encodeURIComponent(peer)}`}`, headers });
const assign = (delegator: string, id: string, peer: string, refs: { doc: string; uuid: string }[]) => post("send", { delegator, delegator_id: id, peer, refs });
const ID1 = "11111111-aaaa-4aaa-8aaa-111111111111", ID2 = "22222222-bbbb-4bbb-8bbb-222222222222";
const read = (peer: string, doc: string, uuid: string, extra: object = {}) => post("read", { peer, verb: "read", doc, uuid, ok: true, source: "cloud", ...extra });
const list = async (peer: string) => (((await unread(peer)).json()) as { unread: { doc: string; uuid: string }[] }).unread;

describe("GET observe/unread: the coder's open reading assignments", () => {
  it("a coder nobody delegated to has none, and the answer says why", async () => {
    const r = await unread("never-delegated"); expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ unread: [], skipped: expect.stringMatching(/no project has delegated/) });
  });
  it("an assigned extraction that has not been read is listed with its full doc and uuid", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    expect(await list("c1")).toEqual([expect.objectContaining({ doc: DOC_A, uuid: UUID_A })]);
  });
  it("a delegation with no references leaves nothing to read", async () => {
    await assign("boss-one", ID1, "c1", []);
    expect(await list("c1")).toEqual([]);
  });
  it("a read on the assigned extraction clears it, a verify does not (the exact read); the other assigned one stays until it is read", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }, { doc: DOC_B, uuid: UUID_B }]);
    await read("c1", DOC_A, UUID_A);
    expect((await list("c1")).map((u) => u.doc)).toEqual([DOC_B]);
    await read("c1", DOC_B, UUID_B, { verb: "verify" });
    expect((await list("c1")).map((u) => u.doc)).toEqual([DOC_B]);
    await read("c1", DOC_B, UUID_B);
    expect(await list("c1")).toEqual([]);
  });
  it("a read that failed, another verb, another uuid or another coder's read clears nothing (wrong-implementation catchers)", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    await read("c1", DOC_A, UUID_A, { ok: false });
    await read("c1", DOC_A, UUID_A, { verb: "list" });
    await read("c1", DOC_A, "ffffffff-0000-4000-8000-000000000000");
    await read("c2", DOC_A, UUID_A);
    expect((await list("c1")).length).toBe(1);
  });
  it("a read made BEFORE the assignment does not count: it must be read again", async () => {
    await read("c1", DOC_A, UUID_A, { at: "2026-01-01T00:00:00.000Z" });   // no project knows c1 yet, so this is Type I and recorded nowhere that matters
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    expect((await list("c1")).length).toBe(1);
  });
  it("assigning the same passage again keeps one open row, not two", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    expect((await list("c1")).length).toBe(1);
  });
  it("it is per coder: c2's assignment is not c1's", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    await assign("boss-one", ID1, "c2", [{ doc: DOC_B, uuid: UUID_B }]);
    expect((await list("c1")).map((u) => u.doc)).toEqual([DOC_A]); expect((await list("c2")).map((u) => u.doc)).toEqual([DOC_B]);
  });
  it("it is per project: the coder is found in the project that delegated to it last", async () => {
    await assign("boss-one", ID1, "shared", [{ doc: DOC_A, uuid: UUID_A }]);
    await new Promise((r) => setTimeout(r, 5));
    await assign("boss-two", ID2, "shared", [{ doc: DOC_B, uuid: UUID_B }]);
    expect((await list("shared")).map((u) => u.doc)).toEqual([DOC_B]);
  });
  it("an assignment whose reminders ran out (escalated) still blocks: it is still unread", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    fx.store.db.prepare("UPDATE obs_assignment SET escalated_at = ?, reminders_sent = 2 WHERE peer = 'c1'").run("2026-11-14T01:00:00.000Z");
    expect((await list("c1")).length).toBe(1);
  });
  it("the Creator's name is not a coder: asking for the Creator lists nothing and writes nothing", async () => {
    await assign("boss-one", ID1, "c1", [{ doc: DOC_A, uuid: UUID_A }]);
    expect(await list("boss-one")).toEqual([]);
    expect((fx.store.db.prepare("SELECT count(*) AS n FROM obs_send").get() as { n: number }).n).toBe(1);
  });
  it("no peer is a 4xx, not a crash; the route changes nothing", async () => {
    const before = (fx.store.db.prepare("SELECT count(*) AS n FROM obs_read").get() as { n: number }).n;
    const r = await unread(); expect(r.statusCode).toBeGreaterThanOrEqual(400); expect(r.statusCode).toBeLessThan(500);
    expect((fx.store.db.prepare("SELECT count(*) AS n FROM obs_read").get() as { n: number }).n).toBe(before);
  });
});

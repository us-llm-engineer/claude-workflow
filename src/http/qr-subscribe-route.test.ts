// A subscription push: qr names the subscribed project and says subscribed=1. The project takes the event only when it is its own.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "./app.js";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18652;
const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const CRE1 = "cre1-1111-0000-0001", CRE2 = "cre2-2222-0000-0002", LOC1 = "loc1-aaaa-0000-0001", LOC2 = "loc2-bbbb-0000-0002";
const REF = { doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666" };
const TWO = "00000000-0000-4000-8000-000000000002";
let fx: Fixture; let app: FastifyInstance; let two: ReturnType<Fixture["hub"]["register"]>; let a1: string, a2: string;
beforeEach(async () => {
  fx = freshProject("qr-sub");
  const e1 = fx.hub.registry.list()[0]!; a1 = e1.alias;
  fx.hub.registry.setCreator(e1.id, { session_id: CRE1, name: "boss-one" });
  fx.hub.syncComm(e1.id);
  fx.hub.comm.invite(e1.id, a1, { name: "coder-one", session_id: LOC1, location: "local" });
  two = fx.hub.register({ name: "Second", dir: tempDir("qr-sub2"), id: TWO, alias: "second", creator: { session_id: CRE2, name: "boss-two" } }); a2 = "second";
  fx.hub.syncComm(TWO);
  fx.hub.comm.invite(TWO, a2, { name: "coder-two", session_id: LOC2, location: "local" });
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(path.dirname(two.db.name), { recursive: true, force: true }); });
const post = (slug: string, route: string, body: unknown, q = "") => app.inject({ method: "POST", url: `/api/projects/${slug}/observe/${route}${q}`, headers, payload: JSON.stringify(body) });
const n = (store: Fixture["store"]) => (store.db.prepare("SELECT count(*) AS n FROM obs_read").get() as { n: number }).n;
const read = (slug: string, extra: object, q = "?subscribed=1") => post(slug, "read", { verb: "read", doc: REF.doc, uuid: REF.uuid, ok: true, source: "cloud", ...extra }, q);

describe("a subscription push is taken only by the project it belongs to", () => {
  it("records a cloud read of a coder this project delegated to, and matches its assignment", async () => {
    await post(a1, "send", { delegator: "boss-one", delegator_id: CRE1, peer: "c1", refs: [REF] });
    const r = await read(a1, { peer: "c1" }); expect(r.statusCode).toBe(200);
    expect(n(fx.store)).toBe(1); expect(fx.store.db.prepare("SELECT matched_assignment_id AS m FROM obs_read").get()).toMatchObject({ m: expect.any(Number) });
  });
  it("skips a cloud read of a coder that only ANOTHER project delegated to: nothing is written here, and the other project takes it", async () => {
    await post(a2, "send", { delegator: "boss-two", delegator_id: CRE2, peer: "c9", refs: [REF] });
    const mine = await read(a1, { peer: "c9" }); expect((mine.json() as { skipped?: string }).skipped).toMatch(/no project has delegated to c9/);
    expect(n(fx.store)).toBe(0);
    await read(a2, { peer: "c9" }); expect(n(two.store)).toBe(1);
  });
  it("one touch pushed to both subscribers lands in exactly one database (the delegating project)", async () => {
    await post(a1, "send", { delegator: "boss-one", delegator_id: CRE1, peer: "c1", refs: [REF] });
    await Promise.all([read(a1, { peer: "c1" }), read(a2, { peer: "c1" })]);
    expect([n(fx.store), n(two.store)]).toEqual([1, 0]);
  });
  it("records a local read by the session id of this project's member that has a delegation, and skips another project's member", async () => {
    await post(a1, "send", { delegator: "boss-one", delegator_id: CRE1, peer: "coder-one", refs: [REF] });
    expect((await read(a1, { source: "local", session_id: LOC1 })).statusCode).toBe(200);
    expect(fx.store.db.prepare("SELECT peer FROM obs_read").get()).toMatchObject({ peer: "coder-one" });
    const other = await read(a1, { source: "local", session_id: LOC2 }); expect((other.json() as { skipped?: string }).skipped).toMatch(/not a member/);
    const stranger = await read(a1, { source: "local", session_id: "stranger-0000-0000" }); expect((stranger.json() as { skipped?: string }).skipped).toBeTruthy();
    expect(n(fx.store)).toBe(1);
  });
  it("a local read by a member that this project never delegated to is skipped (the same rule as 'auto')", async () => {
    const r = await read(a1, { source: "local", session_id: LOC1 }); expect((r.json() as { skipped?: string }).skipped).toMatch(/delegated/);
    expect(n(fx.store)).toBe(0);
  });
  it("an unknown project is refused with 404 and nothing is written anywhere", async () => {
    const r = await read("no-such-project", { peer: "c1" }); expect(r.statusCode).toBe(404);
    expect(n(fx.store) + n(two.store)).toBe(0);
  });
  it("a project is found by its id as well as its alias (the subscription file stores the id)", async () => {
    await post(a1, "send", { delegator: "boss-one", delegator_id: CRE1, peer: "c1", refs: [REF] });
    const e1 = fx.hub.registry.list().find((e) => e.alias === a1)!;
    expect((await read(e1.id, { peer: "c1" })).statusCode).toBe(200); expect(n(fx.store)).toBe(1);
  });
  it("without subscribed=1 the explicit project behaves as it always did (the legacy push records the read)", async () => {
    const r = await read(a1, { peer: "never-delegated" }, ""); expect(r.statusCode).toBe(200);
    expect(n(fx.store)).toBe(1);
  });
  it("subscribed=1 on 'auto' changes nothing: 'auto' still routes by Creator and peer", async () => {
    await post(a2, "send", { delegator: "boss-two", delegator_id: CRE2, peer: "c9", refs: [REF] });
    await read("auto", { peer: "c9" }); expect(n(two.store)).toBe(1); expect(n(fx.store)).toBe(0);
  });
  it("whoami through a subscription names the member of THIS project only", async () => {
    const mine = await app.inject({ method: "GET", url: `/api/projects/${a1}/observe/whoami?session_id=${LOC1}&subscribed=1`, headers });
    expect(mine.json()).toMatchObject({ peer: "coder-one" });
    const theirs = await app.inject({ method: "GET", url: `/api/projects/${a1}/observe/whoami?session_id=${LOC2}&subscribed=1`, headers });
    expect((theirs.json() as { peer: string | null }).peer).toBeNull();
  });
});

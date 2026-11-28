// "auto": one daemon, many projects. The Workflow server finds the project from the Creator or the coder.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "./app.js";
import { freshProject, tempDir, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18644;
const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const ONE = "00000000-0000-4000-8000-000000000001";
const TWO = "00000000-0000-4000-8000-000000000002";
let fx: Fixture; let app: FastifyInstance; let two: ReturnType<Fixture["hub"]["register"]>;
beforeEach(async () => {
  fx = freshProject("auto");
  fx.hub.registry.setCreator(ONE, { session_id: "11111111-aaaa-4aaa-8aaa-111111111111", name: "boss-one" });
  const d2 = tempDir("auto2");
  two = fx.hub.register({ name: "Second project", dir: d2, id: TWO, alias: "second", creator: { session_id: "22222222-bbbb-4bbb-8bbb-222222222222", name: "boss-two" } });
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(path.dirname(two.db.name), { recursive: true, force: true }); });
const post = (route: string, body: unknown) => app.inject({ method: "POST", url: `/api/projects/auto/observe/${route}`, headers, payload: JSON.stringify(body) });
const count = (store: Fixture["store"], t: string) => (store.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("observe routes on the project 'auto'", () => {
  it("a send goes to the project whose Creator sent it, and to no other", async () => {
    const r = await post("send", { delegator: "boss-two", delegator_id: "22222222-bbbb-4bbb-8bbb-222222222222", peer: "c1", refs: [] });
    expect(r.statusCode).toBe(200);
    expect(count(two.store, "obs_send")).toBe(1); expect(count(fx.store, "obs_send")).toBe(0);
  });
  it("the Creator is found by session id even when its name changed, and its delegation opens a Code attempt there", async () => {
    await post("send", { delegator: "renamed-8b", delegator_id: "11111111-aaaa-4aaa-8aaa-111111111111", peer: "c2", refs: [] });
    expect(count(fx.store, "obs_send")).toBe(1); expect(count(two.store, "obs_send")).toBe(0);
    expect(count(fx.store, "code_attempt")).toBe(1);
  });
  it("a session that is nobody's Creator is told so and nothing is written anywhere", async () => {
    const r = await post("send", { delegator: "stranger", peer: "c3", refs: [] });
    expect((r.json() as { skipped: string }).skipped).toMatch(/Creator of no project/);
    expect(count(fx.store, "obs_send") + count(two.store, "obs_send")).toBe(0);
  });
  it("a reply goes to the project of the Creator it answers", async () => {
    await post("send", { delegator: "boss-two", delegator_id: "22222222-bbbb-4bbb-8bbb-222222222222", peer: "c1", refs: [] });
    await post("reply", { from: "c1", to: "boss-two" });
    expect(count(two.store, "obs_message")).toBe(2); expect(count(fx.store, "obs_message")).toBe(0);
  });
  it("a qr read of a coder lands in the project that delegated to it last", async () => {
    await post("send", { delegator: "boss-one", peer: "c1", refs: [], at: "2026-11-14T01:00:00Z" });
    await post("send", { delegator: "boss-two", peer: "c1", refs: [], at: "2026-11-14T02:00:00Z" });
    await post("read", { peer: "c1", verb: "read", doc: "d", uuid: "u", ok: true, source: "cloud", at: "2026-11-14T02:01:00Z" });
    expect(count(two.store, "obs_read")).toBe(1); expect(count(fx.store, "obs_read")).toBe(0);
    const none = await post("read", { peer: "never-delegated", verb: "read", ok: true, source: "cloud" });
    expect((none.json() as { skipped: string }).skipped).toMatch(/no project has delegated/);
  });
  it("the send gate of a non-Creator is empty with a reason, so its messages are not blocked", async () => {
    const r = await app.inject({ method: "GET", url: `/api/projects/auto/observe/undecided?peer=c1&delegator=stranger`, headers });
    expect(r.json()).toMatchObject({ undecided: [], skipped: expect.stringMatching(/Creator of no project/) });
  });
  it("a route that needs a project still refuses 'auto'", async () => {
    expect((await post("alerts-delivered", { ids: [1] })).json()).toMatchObject({ skipped: expect.stringMatching(/needs a project/) });
  });
});

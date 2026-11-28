// The decision pop-up reads its history from this route.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18642;
const headers = { host: `127.0.0.1:${PORT}` };
let fx: Fixture;
let app: FastifyInstance;

beforeEach(async () => {
  fx = freshProject("thread");
  fx.store.upsertGraph("g", "Graph");
  fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "", state: "active", tags: [] });
  fx.store.makeDecision({ key: "cache-first", text: "Read the cache first", why: "Lower latency", nodeKeys: ["n"] });
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  fx.cleanup();
});

const thread = (key: string) => app.inject({ method: "GET", url: `/api/projects/00000000-0000-4000-8000-000000000001/decisions/${key}`, headers });

describe("decision thread", () => {
  it("returns events and comments in order", async () => {
    fx.store.decisionAction({ key: "cache-first", kind: "pause", comment: "wait for the load test" });
    fx.store.comment({ decisionKey: "cache-first", body: "Load test is running", author: "agent" });
    const body = (await thread("cache-first")).json();
    expect(body.events.map((e: { kind: string }) => e.kind)).toEqual(["made", "paused"]);
    expect(body.events[1]).toMatchObject({ author: "human", comment: "wait for the load test" });
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0]).toMatchObject({ author: "agent", body: "Load test is running" });
  });
  it("refuses an unknown decision and a malformed key", async () => {
    const missing = await thread("no-such");
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/no such decision/);
    expect((await thread("BAD%20KEY")).statusCode).toBe(400);
  });
  it("does not leak a decision from the thread of another", async () => {
    fx.store.makeDecision({ key: "other", text: "Other", why: "Other reason", nodeKeys: ["n"] });
    fx.store.comment({ decisionKey: "other", body: "only on other", author: "human" });
    expect((await thread("cache-first")).json().comments).toHaveLength(0);
  });
});

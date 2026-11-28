// The server's half of the durable spool: it replays what qr kept while the page was down, once, in order, without double-replaying and without losing what it could not deliver.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { drainSpools, dropSpool, type Inject } from "./qr-spool.js";

const P1 = "00000000-0000-4000-8000-0000000000a1", P2 = "00000000-0000-4000-8000-0000000000a2", KEY = "0123456789abcdef", KEY2 = "fedcba9876543210";
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "spool-")); });
const file = (p = P1, k = KEY) => path.join(dir, `${k}__${p}.spool.jsonl`);
const ev = (n: number, extra: object = {}) => JSON.stringify({ id: `e${n}`, path: "read", body: { verb: "read", ok: true, source: "cloud", peer: `c${n}`, at: `2026-11-16T00:00:0${n}.000Z` }, ...extra });
const put = (lines: string[], f = file()) => fs.writeFileSync(f, lines.join("\n") + "\n");
const left = (f = file()) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : []);
const recorder = (answer: (n: number) => number | Error = () => 200) => { const seen: { id: string; route: string; peer: string }[] = []; const inject: Inject = async (id, route, body) => { const a = answer(seen.length); seen.push({ id, route, peer: (body as { peer: string }).peer }); if (a instanceof Error) throw a; return { statusCode: a }; }; return { seen, inject }; };

describe("drainSpools", () => {
  it("replays every event oldest first into the project it was kept for, then removes the file", async () => {
    put([ev(1), ev(2), ev(3)]); const { seen, inject } = recorder();
    expect(await drainSpools(inject, new Set([P1]), dir)).toMatchObject({ replayed: 3, dropped: 0, kept: 0, files: 1 });
    expect(seen.map((s) => `${s.id}:${s.route}:${s.peer}`)).toEqual([`${P1}:read:c1`, `${P1}:read:c2`, `${P1}:read:c3`]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it("keeps the event that failed and every later one (5xx, or an unreachable page), in their order, and replays the earlier ones once", async () => {
    put([ev(1), ev(2), ev(3), ev(4)]);
    const a = recorder((n) => (n === 2 ? 503 : 200));
    expect(await drainSpools(a.inject, new Set([P1]), dir)).toMatchObject({ replayed: 2, kept: 2 });
    expect(left()).toEqual(["e3", "e4"]);
    const b = recorder(() => new Error("ECONNREFUSED"));
    expect(await drainSpools(b.inject, new Set([P1]), dir)).toMatchObject({ replayed: 0, kept: 2 });
    expect(left()).toEqual(["e3", "e4"]); expect(fs.readdirSync(dir).filter((n) => n.includes("draining"))).toEqual([]);
    const c = recorder(); await drainSpools(c.inject, new Set([P1]), dir); expect(c.seen.map((s) => s.peer)).toEqual(["c3", "c4"]); expect(left()).toEqual([]);
  });
  it("drops an event the page refuses with 4xx (it would never succeed) and carries on with the rest", async () => {
    put([ev(1), ev(2), ev(3)]); const { seen, inject } = recorder((n) => (n === 1 ? 404 : 200));
    expect(await drainSpools(inject, new Set([P1]), dir)).toMatchObject({ replayed: 2, dropped: 1, kept: 0 }); expect(seen).toHaveLength(3); expect(left()).toEqual([]);
  });
  it("skips lines that are not JSON, have no path, an unsafe path or a non-object body, without stopping", async () => {
    put(["{nope", JSON.stringify({ id: "a", body: {} }), JSON.stringify({ id: "b", path: "../../x", body: {} }), JSON.stringify({ id: "c", path: "read", body: "str" }), JSON.stringify({ id: "d", path: "read", body: null }), ev(9)]);
    const { seen, inject } = recorder(); const r = await drainSpools(inject, new Set([P1]), dir);
    expect(r).toMatchObject({ replayed: 1, dropped: 5 }); expect(seen).toHaveLength(1);
  });
  it("touches only the projects asked for, and leaves other files in the folder alone", async () => {
    put([ev(1)]); put([ev(2)], file(P2)); put([ev(3)], file(P1, KEY2)); fs.writeFileSync(path.join(dir, `${KEY}__${P1}.json`), "{}"); fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    const { seen, inject } = recorder(); await drainSpools(inject, new Set([P1]), dir);
    expect(seen.map((s) => s.peer).sort()).toEqual(["c1", "c3"]);   // both systems' spools of P1
    expect(left(file(P2))).toEqual(["e2"]); expect(fs.existsSync(path.join(dir, `${KEY}__${P1}.json`))).toBe(true); expect(fs.existsSync(path.join(dir, "notes.txt"))).toBe(true);
  });
  it("recovers a claim whose drainer is dead and leaves one held by a live process", async () => {
    const dead = file() + ".draining.999999", live = file(P2) + `.draining.${process.ppid}`;
    put([ev(1)], dead); put([ev(2)], live);
    const { seen, inject } = recorder(); await drainSpools(inject, new Set([P1, P2]), dir);
    expect(seen.map((s) => s.peer)).toEqual(["c1"]); expect(fs.existsSync(dead)).toBe(false); expect(fs.existsSync(live)).toBe(true);
  });
  it("two drains at once replay each event exactly once (the claim is an atomic rename)", async () => {
    put(Array.from({ length: 20 }, (_, i) => ev(i % 10)));
    const a = recorder(), b = recorder();
    await Promise.all([drainSpools(a.inject, new Set([P1]), dir), drainSpools(b.inject, new Set([P1]), dir)]);
    expect(a.seen.length + b.seen.length).toBe(20);
  });
  it("does nothing, and does not throw, with no folder or an empty one", async () => {
    const { inject } = recorder();
    expect(await drainSpools(inject, new Set([P1]), path.join(dir, "missing"))).toMatchObject({ replayed: 0, files: 0 });
    expect(await drainSpools(inject, new Set([P1]), dir)).toMatchObject({ replayed: 0, files: 0 });
  });
});

describe("dropSpool", () => {
  it("removes the spool and claims of one subscription only", () => {
    put([ev(1)]); put([ev(2)], file(P1, KEY2)); put([ev(3)], file(P2)); put([ev(4)], file() + ".draining.1");
    expect(dropSpool(KEY, P1, dir)).toBe(2);
    expect(fs.readdirSync(dir).sort()).toEqual([`${KEY2}__${P1}.spool.jsonl`, `${KEY}__${P2}.spool.jsonl`].sort());
  });
});

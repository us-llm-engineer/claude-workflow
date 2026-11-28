import { describe, expect, it } from "vitest";
import { clampDepthOrder, isInWorkWire, isWiringKey, recentWorkNode, wireShown, wiringHoverOn, setWiringHover } from "./wiring.js";

describe("the most recently in-working Work node", () => {
  const n = (key: string, state: string, last_activity: string) => ({ key, state, last_activity });
  it("is the active node with the latest activity", () => {
    expect(recentWorkNode([n("a", "active", "2026-11-23T05:00:00Z"), n("b", "active", "2026-11-23T06:00:00Z"), n("c", "done", "2026-11-23T07:00:00Z")])).toBe("b");
  });
  it("with nothing active it is the latest touched node; a pending, untouched node never counts; nothing at all is null", () => {
    expect(recentWorkNode([n("a", "done", "2026-11-22T05:00:00Z"), n("b", "blocked", "2026-11-23T01:00:00Z"), n("c", "pending", "2026-11-24T00:00:00Z")])).toBe("b");
    expect(recentWorkNode([n("a", "pending", ""), n("b", "active", "")])).toBeNull(); expect(recentWorkNode([])).toBeNull();
  });
  it("a tie is broken by key, so the choice never flickers", () => { expect(recentWorkNode([n("b", "active", "t"), n("a", "active", "t")])).toBe("a"); });
});

describe("which wirings are drawn", () => {
  it("those of the recent node always; those of the hovered node only with the hover switch on; the rest never", () => {
    const e = (src: string, dst: string) => ({ src, dst });
    expect(wireShown(e("r", "x"), "r", null, false)).toBe(true); expect(wireShown(e("x", "r"), "r", null, false)).toBe(true);
    expect(wireShown(e("a", "b"), "r", null, true)).toBe(false);
    expect(wireShown(e("a", "b"), "r", "a", true)).toBe(true); expect(wireShown(e("a", "b"), "r", "b", true)).toBe(true); expect(wireShown(e("a", "b"), "r", "a", false)).toBe(false);
    expect(wireShown(e("a", "b"), null, null, true)).toBe(false);
    expect(isInWorkWire(e("r", "x"), "r")).toBe(true); expect(isInWorkWire(e("a", "b"), "r")).toBe(false); expect(isInWorkWire(e("a", "b"), null)).toBe(false);
  });
});

describe("a deeper Work node is never left of a shallower one", () => {
  it("nothing moves when the order already holds", () => { expect(clampDepthOrder([{ id: "a", x: 0, depth: 0 }, { id: "b", x: 500, depth: 1 }, { id: "c", x: 500, depth: 1 }, { id: "d", x: 900, depth: 2 }]).size).toBe(0); });
  it("the banned layout (a deep node dragged to the left) is put right: it moves right just enough, never left", () => {
    const moved = clampDepthOrder([{ id: "a", x: 600, depth: 0 }, { id: "b", x: 100, depth: 1 }, { id: "c", x: 900, depth: 2 }]);
    expect(moved.get("b")).toBe(600); expect(moved.has("a")).toBe(false); expect(moved.has("c")).toBe(false);
  });
  it("the floor is the rightmost shallower node, after its own moves", () => {
    const moved = clampDepthOrder([{ id: "a", x: 800, depth: 0 }, { id: "a2", x: 100, depth: 0 }, { id: "b", x: 300, depth: 1 }, { id: "c", x: 400, depth: 2 }]);
    expect(moved.get("b")).toBe(800); expect(moved.get("c")).toBe(800); expect(moved.has("a2")).toBe(false);
  });
  it("random layouts always end ordered, and no node moves left", () => {
    let seed = 11; const r = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let t = 0; t < 60; t++) {
      const items = Array.from({ length: 2 + Math.floor(r() * 12) }, (_, i) => ({ id: "n" + i, x: Math.round(r() * 2000), depth: Math.floor(r() * 5) }));
      const moved = clampDepthOrder(items), after = items.map((i) => ({ ...i, x: moved.get(i.id) ?? i.x }));
      for (const i of items) expect(moved.get(i.id) ?? i.x).toBeGreaterThanOrEqual(i.x);
      for (const a of after) for (const b of after) if (b.depth > a.depth) expect(b.x, `${b.id} (depth ${b.depth}) vs ${a.id} (depth ${a.depth})`).toBeGreaterThanOrEqual(a.x);
    }
  });
});

describe("Ctrl+L", () => {
  const k = (o: Record<string, unknown>) => ({ key: "l", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o }) as Parameters<typeof isWiringKey>[0];
  it("Ctrl+L and Cmd+L toggle the wirings (either case); W is no longer the key; other modifiers do not", () => {
    expect(isWiringKey(k({ ctrlKey: true }))).toBe(true); expect(isWiringKey(k({ metaKey: true }))).toBe(true); expect(isWiringKey(k({ ctrlKey: true, key: "L" }))).toBe(true);
    expect(isWiringKey(k({}))).toBe(false); expect(isWiringKey(k({ altKey: true }))).toBe(false); expect(isWiringKey(k({ ctrlKey: true, altKey: true }))).toBe(false); expect(isWiringKey(k({ ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isWiringKey(k({ ctrlKey: true, key: "w" }))).toBe(false); expect(isWiringKey(k({ altKey: true, key: "w" }))).toBe(false); expect(isWiringKey(k({ ctrlKey: true, key: "h" }))).toBe(false);
    expect(isWiringKey(k({ ctrlKey: true, key: "Dead", code: "KeyL" }))).toBe(true);   // another keyboard layout: the physical key counts
  });
});

import { laneOfClimbs, neighbourKeys } from "./wiring.js";
describe("the fade follows the wiring (like the Chain of decisions)", () => {
  it("the hovered node and the nodes it is wired to stay lit, in either direction; an unwired node is just itself", () => {
    const es = [{ src: "a", dst: "b" }, { src: "c", dst: "a" }, { src: "x", dst: "y" }];
    expect([...neighbourKeys(es, "a")].sort()).toEqual(["a", "b", "c"]); expect([...neighbourKeys(es, "b")].sort()).toEqual(["a", "b"]); expect([...neighbourKeys(es, "z")]).toEqual(["z"]);
  });
});
describe("loop climbs run in lanes", () => {
  it("climbs into one target take different lanes in source order; another target starts again at lane 0; lanes wrap at four", () => {
    const m = laneOfClimbs([{ id: "e1", target: "t", source: "s2" }, { id: "e2", target: "t", source: "s1" }, { id: "e3", target: "u", source: "s1" }]);
    expect(m.get("e2")).toBe(0); expect(m.get("e1")).toBe(1); expect(m.get("e3")).toBe(0);
    const many = laneOfClimbs(Array.from({ length: 6 }, (_, i) => ({ id: "m" + i, target: "t", source: "s" + i }))); expect([...many.values()]).toEqual([0, 1, 2, 3, 0, 1]);
  });
});

import { WIRE_HOVER_MS } from "./wiring.js";
describe("the hover time", () => { it("is 1 second", () => { expect(WIRE_HOVER_MS).toBe(1000); }); });

describe("Ctrl+L is only the hover switch", () => {
  it("is on at the start, switches off and on, and no mode shows every wiring", () => {
    expect(wiringHoverOn()).toBe(true); setWiringHover(false); expect(wiringHoverOn()).toBe(false); setWiringHover(true); expect(wiringHoverOn()).toBe(true);
    expect(wireShown({ src: "a", dst: "b" }, "r", null, true)).toBe(false);   // nothing but the in-working node and the hovered one is ever drawn
    expect(wireShown.length).toBe(4);
  });
});

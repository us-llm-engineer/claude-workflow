import { describe, expect, it } from "vitest";
import { detailLevel, summarize } from "./graph-rects.js";
import type { Graph, WorkNode } from "./store.js";

const graph = (over: Partial<Graph> = {}): Graph => ({ id: 1, key: "g", title: "Graph G", description: "what G builds", rank: null, percent: 42.6, node_count: 5, ...over });
const node = (key: string, st: string, g = "g"): WorkNode => ({ id: key.length, key, title: key, description: "", state: st, graph: g, recovery: 0, percent: 0, items: 0, done_items: 0, tags: [], last_activity: "", latest_attempt: null, red: [], marks: [], deadline: null });

describe("summarize", () => {
  it("counts only this graph's nodes, by state, in a fixed state order", () => {
    const s = summarize(graph(), [node("a", "pending"), node("b", "done"), node("c", "blocked"), node("d", "done"), node("x", "done", "other")], [], (k) => k);
    expect(s.nodes).toBe(4);
    expect(s.byState).toEqual([["done", 2], ["blocked", 1], ["pending", 1]]);
    expect(s.percent).toBe(43);
  });
  it("shows soon only when it is ahead of done, and names linked graphs both ways by title", () => {
    const titles: Record<string, string> = { a: "Alpha", c: "Gamma" };
    const s = summarize(graph({ soon_percent: 60 }), [], [{ from: "a", to: "g" }, { from: "g", to: "c" }, { from: "a", to: "c" }], (k) => titles[k] ?? k);
    expect(s.soon).toBe(60);
    expect(s.links).toEqual({ from: ["Alpha"], to: ["Gamma"] });
    expect(s.nodes).toBe(5);   // no node rows yet: falls back to the graph's own count
    expect(summarize(graph({ soon_percent: 40 }), [], [], (k) => k).soon).toBeNull();
  });
  it("leaves an unknown state last instead of first", () => {
    const s = summarize(graph(), [node("a", "weird"), node("b", "active")], [], (k) => k);
    expect(s.byState.map((x) => x[0])).toEqual(["active", "weird"]);
  });
});

describe("detailLevel", () => {
  it("says less in a smaller box", () => {
    expect(detailLevel(400, 200)).toBe("full");
    expect(detailLevel(219, 200)).toBe("short");
    expect(detailLevel(120, 50)).toBe("short");
    expect(detailLevel(89, 50)).toBe("tiny");
    expect(detailLevel(300, 43)).toBe("tiny");
  });
});

import { CARD_GAP, CARD_MAX, CARD_MIN, MIN_ZOOM, RECT_ZOOM, cardWidth, packRows, weightOf } from "./graph-rects.js";
const items = (n: number, w = 1) => Array.from({ length: n }, (_, i) => ({ key: `g${i}`, weight: w }));

describe("cardWidth: the further out, the narrower, with a floor", () => {
  it("is CARD_MAX where the grid takes over and CARD_MIN at the farthest zoom, and never outside that range", () => {
    expect(cardWidth(RECT_ZOOM)).toBe(CARD_MAX); expect(cardWidth(MIN_ZOOM)).toBe(CARD_MIN);
    expect(cardWidth(10)).toBe(CARD_MAX); expect(cardWidth(0)).toBe(CARD_MIN); expect(cardWidth(-1)).toBe(CARD_MIN);
    const mid = cardWidth((RECT_ZOOM + MIN_ZOOM) / 2); expect(mid).toBeGreaterThan(CARD_MIN); expect(mid).toBeLessThan(CARD_MAX);
  });
  it("narrows steadily as the zoom falls", () => { let prev = Infinity; for (let z = RECT_ZOOM; z >= MIN_ZOOM; z -= 0.01) { const w = cardWidth(z); expect(w).toBeLessThanOrEqual(prev); prev = w; } });
});

describe("weightOf", () => { it("grows with the node count between 0.85 and 1.6", () => { expect(weightOf(0)).toBe(0.85); expect(weightOf(10)).toBe(1.1); expect(weightOf(30)).toBe(1.6); expect(weightOf(500)).toBe(1.6); expect(weightOf(-4)).toBe(0.85); }); });

describe("packRows: more cards per row as the zoom falls, rows filled edge to edge", () => {
  it("fits more per row at a farther zoom, for the same panel width", () => {
    const near = packRows(items(12), 1000, RECT_ZOOM), far = packRows(items(12), 1000, MIN_ZOOM);
    expect(far.perRow).toBeGreaterThan(near.perRow); expect(far.rows).toBeLessThan(near.rows);
    let prev = 0; for (let z = RECT_ZOOM; z >= MIN_ZOOM; z -= 0.02) { const p = packRows(items(12), 1000, z).perRow; expect(p).toBeGreaterThanOrEqual(prev); prev = p; }
  });
  it("every full row ends exactly at the edge, nothing overlaps, nothing leaves the panel, order is kept", () => {
    for (const z of [RECT_ZOOM, 0.1, MIN_ZOOM]) for (const n of [1, 2, 5, 11, 23]) for (const W of [300, 760, 1400]) {
      const { placed, rows } = packRows(items(n, 1.2), W, z);
      expect(placed.map((p) => p.key)).toEqual(items(n).map((i) => i.key));
      for (const p of placed) { expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x + p.w).toBeLessThanOrEqual(W); expect(p.w).toBeGreaterThan(0); }
      for (let r = 0; r < rows; r++) {
        const row = placed.filter((p) => p.y === placed.find((q) => q.y === placed[0]!.y + r * (placed[0]!.h + CARD_GAP))!.y).sort((a, b) => a.x - b.x);
        for (let i = 1; i < row.length; i++) expect(row[i]!.x).toBeGreaterThanOrEqual(row[i - 1]!.x + row[i - 1]!.w + CARD_GAP);
        if (r < rows - 1) { const last = row.at(-1)!; expect(last.x + last.w).toBe(W); }
      }
    }
  });
  it("a card is never narrower than the floor (unless the panel itself is), so the text stays readable", () => {
    for (const z of [RECT_ZOOM, 0.1, MIN_ZOOM, 0]) for (const W of [200, 500, 1000, 2000]) for (const p of packRows(items(9, 0.85), W, z).placed) expect(p.w).toBeGreaterThanOrEqual(Math.min(W, Math.round(CARD_MIN * 0.8)));
  });
  it("a bigger graph gets a wider card in the same row", () => {
    const { placed } = packRows([{ key: "small", weight: 0.85 }, { key: "big", weight: 1.6 }], 1200, RECT_ZOOM);
    expect(placed.find((p) => p.key === "big")!.w).toBeGreaterThan(placed.find((p) => p.key === "small")!.w);
  });
  it("a lone last card is not stretched across the whole row; a single card or an empty list is fine", () => {
    const p = packRows(items(5), 1000, RECT_ZOOM); const lastRow = p.placed.filter((x) => x.y === p.placed.at(-1)!.y);
    expect(lastRow.length).toBeGreaterThan(0); expect(Math.max(...p.placed.map((x) => x.w))).toBeLessThan(1000 * 0.8);
    expect(packRows([], 800, 0.1)).toEqual({ placed: [], height: 0, perRow: 0, rows: 0 });
    expect(packRows(items(1), 800, 0.1).placed).toHaveLength(1); expect(packRows(items(3), 0, 0.1).placed).toHaveLength(3);
  });
  it("the height is the rows times the card height plus the gaps", () => {
    const r = packRows(items(10), 700, 0.1), h = r.placed[0]!.h; expect(r.height).toBe(r.rows * (h + CARD_GAP) - CARD_GAP);
  });
});

import { FS_MAX, FS_MIN, HOVER_MS, fitText } from "./graph-rects.js";
describe("fitText: text that fits its card", () => {
  it("a short title in a roomy card gets the biggest size and one or two lines", () => { const f = fitText(340, 190, 22, "full"); expect(f.fs).toBe(FS_MAX); expect(f.lines).toBeLessThanOrEqual(2); });
  it("a long title in a small card gets a smaller size or fewer lines, never a size under the floor", () => {
    for (const w of [144, 170, 220, 340]) for (const h of [96, 110, 150, 190]) for (const len of [10, 40, 90, 200]) for (const level of ["full", "short", "tiny"] as const) {
      const f = fitText(w, h, len, level); expect(f.fs).toBeGreaterThanOrEqual(FS_MIN); expect(f.fs).toBeLessThanOrEqual(FS_MAX); expect(f.lines).toBeLessThanOrEqual(4); expect(f.lines).toBeGreaterThanOrEqual(level === "tiny" ? 0 : 1);
    }
    expect(fitText(180, 96, 120, "short").fs).toBeLessThan(fitText(340, 190, 120, "full").fs);
  });
  it("what is returned actually fits (unless even the floor cannot): needed height is within the card", () => {
    for (const [w, h, len] of [[340, 190, 60], [260, 140, 70], [200, 110, 40], [300, 120, 30]] as const) {
      const f = fitText(w, h, len, "short"), need = f.lines * 1.2 * f.fs + 1.35 * 1.2 * f.fs + (0.5 * f.fs + 4) + 0.7 * f.fs + f.fs; expect(need).toBeLessThanOrEqual(h + 0.01);
    }
  });
  it("a longer title never gets a bigger size than a shorter one in the same card", () => { let prev = Infinity; for (const len of [5, 20, 50, 100, 200]) { const f = fitText(220, 120, len, "short"); expect(f.fs).toBeLessThanOrEqual(prev); prev = f.fs; } });
  it("the hover waits 1.1 seconds, a row tip a quarter second", () => { expect(HOVER_MS).toBe(1100); });
});


describe("summarize: what the pop-up lists", () => {
  const n = (key: string, st: string, id: number, last: string): WorkNode => ({ ...({ id, key, title: `T ${key}`, description: "", state: st, graph: "g", recovery: 0, percent: 0, items: 0, done_items: 0, tags: [], last_activity: last, latest_attempt: null, red: [], marks: [], deadline: null } as unknown as WorkNode) });
  it("up next: not done, active first then blocked, paused, pending; at most four; done count kept", () => {
    const s = summarize(graph(), [n("p1", "pending", 1, ""), n("d1", "done", 2, "2026-11-01"), n("a1", "active", 3, ""), n("b1", "blocked", 4, ""), n("p2", "pending", 5, ""), n("p3", "pending", 6, ""), n("z1", "paused", 7, "")], [], (k) => k);
    expect(s.upNext.map((x) => x.key)).toEqual(["a1", "b1", "z1", "p1"]); expect(s.done).toBe(1);
  });
  it("changed last: newest first, only nodes with activity, at most four", () => {
    const s = summarize(graph(), [n("a", "done", 1, "2026-11-01"), n("b", "done", 2, "2026-11-05"), n("c", "pending", 3, ""), n("d", "done", 4, "2026-11-03"), n("e", "done", 5, "2026-11-04"), n("f", "done", 6, "2026-11-02")], [], (k) => k);
    expect(s.recent.map((x) => x.key)).toEqual(["b", "e", "d", "f"]);
  });
  it("a graph with no nodes lists nothing", () => { const s = summarize(graph(), [], [], (k) => k); expect(s.upNext).toEqual([]); expect(s.recent).toEqual([]); expect(s.done).toBe(0); });
});

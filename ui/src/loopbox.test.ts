import { describe, expect, it } from "vitest";
import { climbLabel, isHoverKey, loopColour, loopStroke } from "./loopbox.js";

describe("loop box stroke follows the zoom", () => {
  it("at full zoom the border keeps its base size; zoomed out it grows so it stays about four screen pixels", () => {
    expect(loopStroke(1).border).toBe(4); expect(loopStroke(0.5).border).toBe(6); expect(loopStroke(0.21).border).toBe(14); expect(loopStroke(0.01).border).toBe(60);
    for (const z of [0.1, 0.21, 0.5, 1]) expect(loopStroke(z).border * z, `zoom ${z}`).toBeGreaterThanOrEqual(Math.min(3, 4 * z) - 0.5);
  });
  it("the label grows the same way, within bounds, and a bad zoom does not break it", () => {
    expect(loopStroke(1).font).toBe(26); expect(loopStroke(0.21).font).toBe(62); expect(loopStroke(0.01).font).toBe(110);
    expect(loopStroke(0)).toEqual(loopStroke(1)); expect(loopStroke(-3)).toEqual(loopStroke(1)); expect(loopStroke(NaN)).toEqual(loopStroke(1));
  });
  it("each loop has its own colour, the fourth stays the last", () => { expect(loopColour(1)).toBe("#5fc9a0"); expect(loopColour(2)).toBe("#6aa8ff"); expect(loopColour(4)).toBe("#ffb454"); expect(loopColour(9)).toBe("#ffb454"); expect(loopColour(0)).toBe("#5fc9a0"); });
});

describe("climbing wire labels stay clean", () => {
  it("a person's reason is shown; a system reason and a missing reason show nothing", () => {
    expect(climbLabel("start the next loop")).toBe("start the next loop");
    for (const r of ["branch limit", "loop wiring", "repair link", "Loop Boundary", "  loop wiring  ", "", "   ", null, undefined]) expect(climbLabel(r as string | null | undefined), String(r)).toBe("");
  });
});

describe("Ctrl+H", () => {
  const k = (o: Partial<Record<"key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey", unknown>>) => ({ key: "h", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o }) as Parameters<typeof isHoverKey>[0];
  it("Ctrl+H and Cmd+H (either case) toggle; any other modifier or key does not", () => {
    expect(isHoverKey(k({ ctrlKey: true }))).toBe(true); expect(isHoverKey(k({ metaKey: true }))).toBe(true); expect(isHoverKey(k({ ctrlKey: true, key: "H" }))).toBe(true);
    expect(isHoverKey(k({}))).toBe(false); expect(isHoverKey(k({ ctrlKey: true, shiftKey: true }))).toBe(false); expect(isHoverKey(k({ ctrlKey: true, altKey: true }))).toBe(false); expect(isHoverKey(k({ ctrlKey: true, key: "f" }))).toBe(false);
  });
});

import { chunkRows, isDrafted, loopLabel } from "./loopbox.js";
import { separateBoxes } from "./layout.js";

describe("a graph keeps a fixed height and grows sideways", () => {
  it("rows are cut into columns of at most three", () => {
    expect(chunkRows(0, 3)).toEqual([{ from: 0, to: 0 }]); expect(chunkRows(3, 3)).toEqual([{ from: 0, to: 3 }]); expect(chunkRows(7, 3)).toEqual([{ from: 0, to: 3 }, { from: 3, to: 6 }, { from: 6, to: 7 }]); expect(chunkRows(5, 0)).toHaveLength(5);
  });
});

describe("the loop label is short and one line", () => {
  const base = { loop: 1, description: "", nodes: 10, percent: 0, active: 1, blocked: 0, folded: false };
  it("a drafted description is never shown (its numbers go stale); the live counts are", () => {
    expect(isDrafted("Layers 1 to 3 of the graph, 15 work items (drafted by the system; the Creator edits it)")).toBe(true); expect(isDrafted("")).toBe(true); expect(isDrafted("Build the store")).toBe(false);
    expect(loopLabel({ ...base, description: "Layers 1 to 3 of the graph, 15 work items (drafted by the system; the Creator edits it)" })).toBe("Loop 1 · 10 nodes · 0%");
  });
  it("the Creator's own description is kept, cut at 64 characters", () => {
    expect(loopLabel({ ...base, loop: 2, description: "Build the store" })).toBe("Loop 2 – Build the store · 10 nodes · 0%");
    const long = loopLabel({ ...base, description: "x".repeat(200) }); expect(long.length).toBeLessThan(100); expect(long).toContain("…");
  });
  it("a hidden loop is one line with a fold arrow, the active count and blocked only when there are some; one node is singular", () => {
    expect(loopLabel({ ...base, folded: true })).toBe("▸ Loop 1 · 10 nodes · 0% · 1 active"); expect(loopLabel({ ...base, folded: true, blocked: 2 })).toBe("▸ Loop 1 · 10 nodes · 0% · 1 active · 2 blocked"); expect(loopLabel({ ...base, nodes: 1 })).toContain("1 node ·");
    expect(loopLabel({ ...base, folded: true })).not.toContain("\n");
  });
});

describe("graphs never touch (separateBoxes)", () => {
  const R = (id: string, x1: number, y1: number, x2: number, y2: number) => ({ id, x1, y1, x2, y2 });
  const clear = (rs: ReturnType<typeof R>[], gap: number, sh: Map<string, { dx: number; dy: number }>) => {
    const m = rs.map((r) => { const s = sh.get(r.id) ?? { dx: 0, dy: 0 }; return { ...r, x1: r.x1 + s.dx, x2: r.x2 + s.dx, y1: r.y1 + s.dy, y2: r.y2 + s.dy }; });
    for (let i = 0; i < m.length; i++) for (let j = i + 1; j < m.length; j++) { const a = m[i]!, b = m[j]!; expect(b.x1 >= a.x2 + gap || a.x1 >= b.x2 + gap || b.y1 >= a.y2 + gap || a.y1 >= b.y2 + gap, `${a.id} vs ${b.id}`).toBe(true); }
  };
  it("boxes that already have room do not move", () => { expect(separateBoxes([R("a", 0, 0, 100, 100), R("b", 0, 300, 100, 400), R("c", 400, 0, 500, 100)], 50).size).toBe(0); });
  it("an overlap and a too-small gap are pushed apart by the smaller push; the earlier box stays", () => {
    const rs = [R("a", 0, 0, 100, 100), R("b", 20, 40, 120, 140), R("c", 0, 130, 100, 200)];
    const sh = separateBoxes(rs, 50); expect(sh.has("a")).toBe(false); expect(sh.has("b")).toBe(true); clear(rs, 50, sh);
  });
  it("many mutual overlaps (a stack dragged onto one spot) end clear", () => {
    const rs = Array.from({ length: 8 }, (_, i) => R("g" + i, i * 5, i * 3, i * 5 + 160, i * 3 + 90)); clear(rs, 40, separateBoxes(rs, 40));
  });
  it("random boxes always end clear and nothing moves up or left", () => {
    let seed = 7; const r = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let t = 0; t < 40; t++) {
      const rs = Array.from({ length: 2 + Math.floor(r() * 8) }, (_, i) => { const x = r() * 600, y = r() * 400; return R("b" + i, x, y, x + 60 + r() * 200, y + 40 + r() * 150); });
      const sh = separateBoxes(rs, 30); clear(rs, 30, sh); for (const s of sh.values()) { expect(s.dx).toBeGreaterThanOrEqual(0); expect(s.dy).toBeGreaterThanOrEqual(0); }
    }
  });
});

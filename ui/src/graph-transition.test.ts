// Every move of the left panel to a different Work graph goes through the throbber. The DOM cannot be driven here, so this guards the wiring in the source: nothing outside
// the panel may select a graph without going through viaThrobber (selectGraph does; selectGraphNow is the step AFTER the throbber), and goTo wraps its tail.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("./", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
const src = (f: string): string => readFileSync(new URL(f, dir), "utf8");   // (style.css lives in the same folder)

describe("graph transitions show the throbber", () => {
  it("selectGraph is the wrapper: it goes through viaThrobber and then selectGraphNow", () => {
    const p = src("panel.ts"); expect(p).toMatch(/export function selectGraph\(key: string \| null, record = true\): void \{ viaThrobber\(key, \(\) => selectGraphNow\(key, record\)\); \}/);
  });
  it("selectGraphNow is called only by the wrapper and by goTo's own throbbed step", () => {
    const users = files.filter((f) => /\bselectGraphNow\(/.test(src(f)) && f !== "panel.ts"); expect(users).toEqual(["find.ts"]);
    expect(src("find.ts")).toMatch(/viaThrobber\(g\.key, \(\) => \{\s*selectGraphNow\(g\.key\);/);
  });
  it("no file outside the panel sets a graph as selected directly (only null, the list, is set)", () => {
    for (const f of files.filter((x) => x !== "panel.ts")) for (const m of src(f).matchAll(/state\.selectedGraph\s*=\s*([^;]+);/g)) expect(m[1]!.trim(), `${f}: ${m[0]}`).toBe("null");
  });
  it("Back goes through the throbber too, and More >> only opens (the open path has the throbber)", () => {
    expect(src("panel.ts")).toMatch(/viaThrobber\(peek\.graph,/); const g = src("graph-rects.ts"); expect(g).not.toMatch(/showThrobber/); expect(g).toMatch(/openFn\?\.\(s\.key\)/);
  });
});


describe("the pop-up wins over other cards' hover", () => {
  const g = src("graph-rects.ts"), css = src("style.css");
  it("entering another card closes an open pop-up at once instead of keeping it; More >> closes it at once too", () => {
    expect(g).toMatch(/if \(popKey !== null\) hideNow\(\);/); expect(g).toMatch(/hideNow\(\); openFn\?\.\(s\.key\)/);
    expect(g).toMatch(/if \(popKey === s\.key\) \{ window\.clearTimeout\(hideTimer\); return; \}/);   // only the same card keeps it
  });
  it("only the source card keeps a highlight while it is open, and the pop-up is above cards and tips", () => {
    expect(css).toMatch(/#graph-rects\.pop \.gr-rect:not\(\[data-src\]\):hover/); expect(css).toMatch(/\.gr-rect\[data-src\]/);
    const z = (sel: RegExp): number => Number(([...css.matchAll(sel)].pop() ?? [])[1] ?? 0); expect(z(/#graph-rect-card \{ z-index: (\d+);/g)).toBeGreaterThan(6); expect(z(/#gr-tip \{ z-index: (\d+);/g)).toBeGreaterThan(z(/#graph-rect-card \{ z-index: (\d+);/g));
  });
});

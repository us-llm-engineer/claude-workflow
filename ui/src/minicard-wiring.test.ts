// Source-wiring guards for the mini card pattern: the Edge hover opens a minimal card; a side card opens on CLICK only; Ctrl+H ends it.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
const src = (f: string): string => readFileSync(new URL(f, import.meta.url), "utf8");
describe("the mini card", () => {
  it("shows only while hover effects are on, and Ctrl+H closes it at once", () => {
    const m = src("minicard.ts"); expect(m).toMatch(/export function showMini\(spec: MiniSpec\): void \{\s*if \(!hoverEnabled\(\)\) return;/); expect(m).toMatch(/onHoverChange\(\(on\) => \{ if \(!on\) hideMini\(\); \}\)/);
    expect(src("edgecard.ts")).toMatch(/export function edgeHover\([^)]*\): void \{\s*if \(!hoverEnabled\(\)\) return;/);
  });
  it("the side card is built only from the click of a line's own button, never from a hover", () => {
    const m = src("minicard.ts"); expect(m).toMatch(/class: "mini-more", onclick:/); expect(m).not.toMatch(/mouseenter[^\n]*openSide|mouseover[^\n]*openSide/);
  });
  it("the canvas passes the pointer position to the Edge hover, and the large pop-up is the card's More button", () => {
    expect(src("canvas.ts")).toMatch(/edgeHover\(String\(g\), String\(a\.data\("key"\)\), String\(b\.data\("key"\)\), \{ x: m\?\.clientX/); expect(src("edgecard.ts")).toMatch(/more: \(\) => void openPopup\(\{ narrow: true, \.\.\.view\(graph, from, to\) \}\)/);
  });
});

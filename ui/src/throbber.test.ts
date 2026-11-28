import { describe, it, expect } from "vitest";
import { THROB_MS, needsThrobber, percentText, progressAt } from "./throbber.js";

describe("progressAt", () => {
  it("is 0 at the start, 1 after 1.2 s, and linear in between", () => {
    expect(THROB_MS).toBe(1200); expect(progressAt(0)).toBe(0); expect(progressAt(600)).toBe(0.5); expect(progressAt(1200)).toBe(1);
    expect(progressAt(300)).toBeCloseTo(0.25, 10); expect(progressAt(900)).toBeCloseTo(0.75, 10);
  });
  it("never leaves 0 to 1, and a zero length is already done", () => { expect(progressAt(-50)).toBe(0); expect(progressAt(9999)).toBe(1); expect(progressAt(5, 0)).toBe(1); expect(progressAt(500, 1000)).toBe(0.5); });
  it("only goes up as time goes on", () => { let prev = -1; for (let t = 0; t <= 1300; t += 50) { const p = progressAt(t); expect(p).toBeGreaterThanOrEqual(prev); prev = p; } });
});
describe("percentText", () => { it("rounds and clamps", () => { expect(percentText(0)).toBe("0%"); expect(percentText(0.333)).toBe("33%"); expect(percentText(1)).toBe("100%"); expect(percentText(2)).toBe("100%"); expect(percentText(-1)).toBe("0%"); }); });

// The overlay itself, on a tiny stand-in for the page: it appears in the body at once, fills over 1.2 s, calls onDone ONCE at the end (not before), and Esc cancels without calling it.
import { afterEach, beforeEach, vi } from "vitest";
import { showThrobber } from "./throbber.js";

class FakeEl { id = ""; className = ""; hidden = false; textContent = ""; children: FakeEl[] = []; attrs: Record<string, string> = {}; props: Record<string, string> = {}; removed = false; classes = new Set<string>();
  style = { setProperty: (k: string, v: string) => { this.props[k] = v; } };
  classList = { add: (c: string) => this.classes.add(c), remove: (c: string) => this.classes.delete(c) };
  setAttribute(k: string, v: string) { this.attrs[k] = v; } append(...k: FakeEl[]) { this.children.push(...k); } remove() { this.removed = true; }
  getBoundingClientRect() { return { left: 10, top: 20, width: 400, height: 600 }; } }
let body: FakeEl, keydown: ((e: unknown) => void) | null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  body = new FakeEl(); keydown = null;
  const g = globalThis as Record<string, unknown>;
  g.document = { createElement: () => new FakeEl(), body, addEventListener: (_t: string, fn: (e: unknown) => void) => { keydown = fn; }, removeEventListener: () => { keydown = null; } };
  g.window = { addEventListener: () => {}, removeEventListener: () => {} };
  g.requestAnimationFrame = (fn: (t: number) => void) => setTimeout(() => fn(performance.now()), 16) as unknown as number;   // a frame every 16 ms of the fake clock
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);
});
afterEach(() => { vi.useRealTimers(); });
const find = (e: FakeEl, cls: string): FakeEl | undefined => (e.className === cls ? e : e.children.map((c) => find(c, cls)).find(Boolean));

describe("showThrobber", () => {
  it("is put in the body at once, sized to the panel, and shows the label", () => {
    const host = new FakeEl(); showThrobber(host as never, "Opening Graph G", () => {});
    const box = body.children[0]!; expect(box.id).toBe("throb"); expect(box.props["--w"]).toBe("400px"); expect(box.props["--t"]).toBe("20px"); expect(find(box, "throb-label")!.textContent).toBe("Opening Graph G");
  });
  it("fills with time, calls onDone once at 1.2 s and not before", () => {
    const done = vi.fn(); showThrobber(new FakeEl() as never, "x", done);
    const box = body.children[0]!, ring = find(box, "throb-ring")!, pct = find(box, "throb-pct")!;
    vi.advanceTimersByTime(600); expect(done).not.toHaveBeenCalled(); expect(parseFloat(ring.props["--p"]!)).toBeGreaterThan(30); expect(parseFloat(ring.props["--p"]!)).toBeLessThan(70); expect(pct.textContent).toMatch(/%$/);
    vi.advanceTimersByTime(700); expect(done).toHaveBeenCalledTimes(1); vi.advanceTimersByTime(2000); expect(done).toHaveBeenCalledTimes(1);
    expect(box.removed).toBe(true);
  });
  it("Esc cancels it: onDone is never called and the overlay goes", () => {
    const done = vi.fn(); showThrobber(new FakeEl() as never, "x", done); const box = body.children[0]!;
    vi.advanceTimersByTime(300); keydown!({ key: "Escape", preventDefault() {}, stopPropagation() {} }); vi.advanceTimersByTime(3000);
    expect(done).not.toHaveBeenCalled(); expect(box.removed).toBe(true);
  });
  it("the returned function cancels too, and a second throbber replaces the first (the first never finishes)", () => {
    const a = vi.fn(), b = vi.fn(); showThrobber(new FakeEl() as never, "a", a); showThrobber(new FakeEl() as never, "b", b);
    vi.advanceTimersByTime(1500); expect(a).not.toHaveBeenCalled(); expect(b).toHaveBeenCalledTimes(1);
    const c = vi.fn(), cancel = showThrobber(new FakeEl() as never, "c", c); cancel(); vi.advanceTimersByTime(2000); expect(c).not.toHaveBeenCalled();
  });
});


describe("needsThrobber: every move to a different Work graph, nothing else", () => {
  it("a different graph does; the list, the same graph and nothing do not", () => {
    expect(needsThrobber(null, "g1")).toBe(true); expect(needsThrobber("g1", "g2")).toBe(true);
    expect(needsThrobber("g1", "g1")).toBe(false); expect(needsThrobber("g1", null)).toBe(false); expect(needsThrobber(null, null)).toBe(false);
  });
});

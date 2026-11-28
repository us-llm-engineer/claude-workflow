import { describe, it, expect } from "vitest";
import { BAR_ITEMS, MIN_SEEN, RULES_BUTTON, fit } from "./barcards-model.js";

describe("the project buttons", () => {
  it("Rule configurations is never in the list that can be hidden", () => { expect(BAR_ITEMS.some((i) => i.id === RULES_BUTTON.id || /rule/i.test(i.title))).toBe(false); });
  it("Human references takes the place Rule configurations had: after Definitions, before External references", () => {
    expect(BAR_ITEMS.map((i) => i.id)).toEqual(["btn-plan", "btn-optional", "btn-definitions", "btn-human-refs", "btn-references"]);
  });
  it("References is called External references", () => { expect(BAR_ITEMS.find((i) => i.id === "btn-references")?.title).toBe("External references"); });
  it("every card has an icon, a short line and a hint; ids are unique", () => {
    for (const i of BAR_ITEMS) { expect(i.glyph.length).toBeGreaterThan(0); expect(i.sub.length).toBeGreaterThan(2); expect(i.sub.length).toBeLessThan(22); expect(i.hint.length).toBeGreaterThan(10); }
    expect(new Set(BAR_ITEMS.map((i) => i.id)).size).toBe(BAR_ITEMS.length);
  });
});

describe("fit: the cards that fit stay in view, the rest go behind the arrow", () => {
  const w = [150, 150, 150, 200, 200], gap = 10, arrow = 50;   // total 850 + 40
  it("everything fits: all in view (no arrow needed)", () => { expect(fit(w, 890, gap, arrow)).toBe(5); expect(fit(w, 2000, gap, arrow)).toBe(5); });
  it("one pixel short: the arrow takes room, so at least one card goes behind it", () => {
    expect(fit(w, 889, gap, arrow)).toBe(4);   // arrow 50 + four cards + gaps = 750 fits in 889; the fifth (to 960) does not
  });
  it("narrower rows show fewer cards, never fewer than MIN_SEEN and never all of them", () => {
    expect(fit(w, 530, gap, arrow)).toBe(3); expect(fit(w, 380, gap, arrow)).toBe(2); expect(fit(w, 100, gap, arrow)).toBe(MIN_SEEN); expect(fit(w, 0, gap, arrow)).toBe(MIN_SEEN); expect(fit(w, -5, gap, arrow)).toBe(MIN_SEEN);
  });
  it("the arrow's own room is reserved: a row that holds exactly three cards but not the arrow shows two", () => { expect(fit(w, 490, gap, arrow)).toBe(2); expect(fit(w, 530, gap, arrow)).toBe(3); });
  it("edge cases: no cards, one card, two cards", () => { expect(fit([], 100, gap, arrow)).toBe(0); expect(fit([300], 100, gap, arrow)).toBe(1); expect(fit([300, 300], 100, gap, arrow)).toBe(1); });
});

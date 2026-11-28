// The project buttons under the Show menu, the pure part: no DOM.
// Each is a two-line card (icon, title, a short line) like the Show menu's. The row measures the room it has: the cards that fit stay in view, the rest move behind a down arrow
// that shows how many are inside; the arrow opens every item as a full card with its hint. Rule configurations is NOT here: it is the red button beside Show, always in view.
export interface BarItem { id: string; title: string; sub: string; hint: string; glyph: string }

/** The order is the priority: when the row is too narrow the LAST cards go behind the arrow first. */
export const BAR_ITEMS: readonly BarItem[] = [
  { id: "btn-plan", title: "Plan", sub: "Build plan", hint: "The build plan with its weights and progress", glyph: "▦" },
  { id: "btn-optional", title: "Optional", sub: "Set aside", hint: "Work set aside until the main work is done", glyph: "◌" },
  { id: "btn-definitions", title: "Definitions", sub: "Terms library", hint: "The library of terms this project defines", glyph: "❡" },
  { id: "btn-human-refs", title: "Human references", sub: "Ctrl+drag to pick", hint: "Ctrl+drag anything to pick it, then push it to the Creator", glyph: "◈" },
  { id: "btn-references", title: "External references", sub: "Cited sources", hint: "Sources the work rests on, and the nodes that cite them", glyph: "⎘" },
];
/** The red button beside Show. Kept out of BAR_ITEMS on purpose, so no change to the list can hide it. */
export const RULES_BUTTON = { id: "btn-rules", title: "Rule configurations", sub: "Gates and checks", glyph: "⚙" } as const;
/** However narrow the row is, this many cards always stay in view. */
export const MIN_SEEN = 2;

/** How many of the leading cards stay in view. `widths` are the cards' natural widths, `avail` the room of the row, `gap` the space between cards, `arrow` the width of the down arrow.
 *  Everything fits: all of them, and no arrow. Otherwise the arrow's room is reserved and the cards that fit are shown, never fewer than MIN_SEEN and never all of them. */
export function fit(widths: number[], avail: number, gap: number, arrow: number): number {
  const n = widths.length; if (n <= 1) return n;   // a lone card is never hidden behind an arrow with nothing else in view
  const total = widths.reduce((s, w) => s + w, 0) + gap * (n - 1);
  if (total <= avail) return n;
  let used = arrow, shown = 0;
  for (const w of widths) { const next = used + gap + w; if (next > avail) break; used = next; shown++; }
  return Math.min(n - 1, Math.max(shown, Math.min(MIN_SEEN, n - 1)));
}

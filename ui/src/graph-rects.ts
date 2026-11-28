// Zoomed-out overview.
// Below RECT_ZOOM every work graph is one card with its title, progress bar and node counts by state. (sketch): the cards are a PACKED GRID OF ROWS that fills the panel edge to edge,
// not rectangles over each graph's own small box. The further out the zoom, the narrower the cards, so MORE fit in a row, but never narrower than a floor, so the text stays readable; the grid scrolls
// when it is taller than the panel. The cytoscape drawing stays underneath (zoom keeps working, Ctrl + wheel zooms back in). Hovering a card shows a card that explains the graph; a click opens it.
import { hoverEnabled, onHoverChange } from "./loopbox.js";
import type cytoscape from "cytoscape";
import { el } from "./dom.js";
import { STATE_COLOR } from "./nodecard.js";
import { state, when, type Graph, type WorkNode } from "./store.js";

/** Below this zoom the graphs turn into rectangles. The old zoom floor was 0.2; the floor is now far lower so zooming out keeps going. */
export const RECT_ZOOM = 0.19;
export const MIN_ZOOM = 0.03;
const ORDER = ["done", "active", "blocked", "paused", "pending", "rejected", "superseded"];

export interface RectSummary { key: string; title: string; description: string; percent: number; soon: number | null; nodes: number; byState: [string, number][]; readings: { have: number; items: number } | null; loops: number; rules: number; links: { to: string[]; from: string[] }; done: number; upNext: NodeBrief[]; recent: NodeBrief[] }
export interface NodeBrief { key: string; title: string; state: string; last: string }

/** Pure: the facts a rectangle and its card show for one graph. */
export function summarize(g: Graph, nodes: WorkNode[], links: { from: string; to: string }[], titleOf: (key: string) => string): RectSummary {
  const mine = nodes.filter((n) => n.graph === g.key);
  const counts = new Map<string, number>();
  for (const n of mine) counts.set(n.state, (counts.get(n.state) ?? 0) + 1);
  const brief = (n: WorkNode): NodeBrief => ({ key: n.key, title: n.title, state: n.state, last: n.last_activity ?? "" });
  const RANK: Record<string, number> = { active: 0, blocked: 1, paused: 2, pending: 3 };
  const upNext = mine.filter((n) => n.state !== "done").sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || a.id - b.id).slice(0, 4).map(brief);   // what is being worked on or waits
  const recent = mine.filter((n) => n.last_activity).sort((a, b) => b.last_activity.localeCompare(a.last_activity)).slice(0, 4).map(brief);   // what changed last
  const byState = [...counts.entries()].sort((a, b) => (ORDER.indexOf(a[0]) + 99 * +(ORDER.indexOf(a[0]) < 0)) - (ORDER.indexOf(b[0]) + 99 * +(ORDER.indexOf(b[0]) < 0)));
  return {
    key: g.key, title: g.title, description: g.description ?? "", percent: Math.round(g.percent), soon: g.soon_percent != null && g.soon_percent > g.percent ? Math.round(g.soon_percent) : null,
    nodes: mine.length || g.node_count, byState, readings: g.readings && g.readings.items > 0 ? g.readings : null, loops: g.loops?.length ?? 0, rules: g.rules?.length ?? 0,
    links: { to: links.filter((l) => l.from === g.key).map((l) => titleOf(l.to)), from: links.filter((l) => l.to === g.key).map((l) => titleOf(l.from)) },
    done: counts.get("done") ?? 0, upNext, recent,
  };
}

// ---- the packed grid
export const CARD_MAX = 340, CARD_MIN = 170, CARD_GAP = 12, STRETCH_LAST = 1.5;
/** Pure: the base width of a card at this zoom: CARD_MAX where the grid takes over, narrowing to CARD_MIN at the farthest zoom, never below it, so the text stays readable. */
export function cardWidth(zoom: number): number {
  const t = Math.max(0, Math.min(1, (zoom - MIN_ZOOM) / (RECT_ZOOM - MIN_ZOOM)));
  return Math.round(CARD_MIN + (CARD_MAX - CARD_MIN) * t);
}
/** A bigger graph gets a wider card: 0.85 for a small one up to 1.6 for 30 or more nodes. */
export const weightOf = (nodes: number): number => Math.round((0.85 + Math.min(0.75, Math.max(0, nodes) / 40)) * 100) / 100;
export interface PackItem { key: string; weight: number }
export interface Placed { key: string; x: number; y: number; w: number; h: number }
/** Pure: justified rows. Cards (in the given order) go into a row while they fit; each row is then stretched to fill the width edge to edge (the last row by at most 1.5x, so a lone card is not huge).
 *  Every card is at least as wide as its natural width (a card wider than the panel shrinks to it). Returns the positions and the total height. */
export function packRows(items: PackItem[], width: number, zoom: number): { placed: Placed[]; height: number; perRow: number; rows: number } {
  if (!items.length) return { placed: [], height: 0, perRow: 0, rows: 0 };
  const W = Math.max(Math.round(width), 1), base = Math.min(cardWidth(zoom), W), h = Math.round(Math.max(96, Math.min(190, base * 0.56)));
  const rows: { it: PackItem; nw: number }[][] = [[]];
  let used = 0;
  for (const it of items) {
    const nw = Math.min(W, Math.round(base * Math.max(0.8, Math.min(1.6, it.weight)))), row = rows[rows.length - 1]!;
    if (row.length && used + CARD_GAP + nw > W) { rows.push([{ it, nw }]); used = nw; } else { row.push({ it, nw }); used += (row.length > 1 ? CARD_GAP : 0) + nw; }
  }
  const placed: Placed[] = []; let perRow = 0;
  rows.forEach((row, r) => {
    perRow = Math.max(perRow, row.length);
    const avail = W - CARD_GAP * (row.length - 1), sum = row.reduce((a, c) => a + c.nw, 0), last = r === rows.length - 1 && rows.length > 1;
    const scale = last ? Math.min(avail / sum, STRETCH_LAST) : avail / sum;
    let x = 0; const widths = row.map((c) => Math.round(c.nw * scale));
    if (!last || scale === avail / sum) widths[widths.length - 1] = avail - widths.slice(0, -1).reduce((a, b) => a + b, 0);   // the rounding remainder goes to the last card, so a full row ends exactly at the edge
    row.forEach((c, i) => { placed.push({ key: c.it.key, x, y: r * (h + CARD_GAP), w: widths[i]!, h }); x += widths[i]! + CARD_GAP; });
  });
  return { placed, height: rows.length * (h + CARD_GAP) - CARD_GAP, perRow, rows: rows.length };
}

// ---- text that fits its card
export const HOVER_MS = 1100, TIP_MS = 250, FS_MAX = 20, FS_MIN = 13;   // the pop-up waits 1.1 s; a row's full-text tip 0.25 s
export interface TextFit { fs: number; lines: number }
/** Pure: the largest font size (20 down to a floor of 13 px) at which the title, the percentage, the bar and, in a full card, the chips fit the card's height; and how many title lines that needs.
 *  When even the floor does not fit, the floor stays and the title is clamped to the lines that are left (an ellipsis, never a cut mid-line). Glyphs are taken as 0.5 em wide on average. */
export function fitText(w: number, h: number, titleLen: number, level: "full" | "short" | "tiny"): TextFit {
  const fixed = (fs: number): number => 1.35 * 1.2 * fs + (0.5 * fs + 4) + (level === "full" ? 1.6 * fs : 0) + 0.7 * fs + fs;   // percentage, bar, chips, the gaps and the padding
  for (let fs = FS_MAX; fs >= FS_MIN; fs -= 0.5) {
    const perLine = Math.max(4, Math.floor((w - 1.4 * fs) / (0.5 * fs))), lines = Math.max(1, Math.ceil(titleLen / perLine));
    if (lines <= 4 && (level === "tiny" ? 0 : lines * 1.2 * fs) + fixed(fs) <= h) return { fs, lines: level === "tiny" ? 0 : lines };
  }
  return { fs: FS_MIN, lines: level === "tiny" ? 0 : Math.max(1, Math.min(4, Math.floor((h - fixed(FS_MIN)) / (1.2 * FS_MIN)))) };
}

/** Pure: how much a rectangle of this rendered size can say (a small box shows less rather than shrinking text into noise). */
export function detailLevel(w: number, h: number): "full" | "short" | "tiny" {
  if (w >= 220 && h >= 110) return "full";
  if (w >= 90 && h >= 44) return "short";
  return "tiny";
}

let layer: HTMLElement | null = null;   // the scrolling panel over the diagram
let sheet: HTMLElement | null = null;   // its content: as tall as the rows, the cards and the hover card are positioned in it
let card: HTMLElement | null = null;
let hideTimer = 0;
let hoverTimer = 0;
let openFn: ((key: string) => void) | null = null;
let tip: HTMLElement | null = null;   // the second hover: the full text of one row of the pop-up
let tipTimer = 0;
let popKey: string | null = null;   // the graph whose pop-up is open (or fading): only its card keeps a highlight, and another card closes it at once
const popOpen = (on: boolean): void => { document.body.classList.toggle("gr-pop-open", on); };   // the bubbles fade out while the pop-up is open   // opens a graph: the pop-up's More >> uses it   // the pointer must stay on a card for HOVER_MS before the pop-up opens

function ensureLayer(): HTMLElement {
  if (layer) return layer;
  layer = el("div", { id: "graph-rects", "aria-label": "Work graphs, zoomed out" });
  sheet = el("div", { class: "gr-sheet" });
  card = el("div", { id: "graph-rect-card", role: "tooltip" });
  card.hidden = true;
  card.addEventListener("mouseenter", () => window.clearTimeout(hideTimer));
  card.addEventListener("mouseleave", () => hideCard(160));
  sheet.append(card); layer.append(sheet);
  // A plain wheel scrolls the grid (and must not pan the diagram underneath); Ctrl + wheel is left alone and reaches the diagram's zoom, so zooming back in works from here.
  layer.addEventListener("wheel", (e) => { if (!e.ctrlKey) e.stopPropagation(); }, { passive: true });
  for (const t of ["mousedown", "pointerdown", "touchstart"]) layer.addEventListener(t, (e) => e.stopPropagation());
  document.getElementById("canvas")!.append(layer);
  return layer;
}

/** Closes the pop-up at once (no grace time): another card was entered, or More >> was pressed. */
function hideNow(): void {
  window.clearTimeout(hideTimer); window.clearTimeout(hoverTimer); hideTip(); popKey = null;
  if (card) { card.classList.remove("open"); card.hidden = true; }
  popOpen(false); markSource(null);
}
onHoverChange((on) => { if (!on) hideNow(); });   // Ctrl+H: an open card pop-up and its tip go at once
/** The pop-up wins over every other card's hover: while it is open the layer is marked, only its own card keeps a highlight (CSS), and the pop-up sits above all. */
function markSource(key: string | null): void {
  layer?.classList.toggle("pop", key !== null);
  for (const r of [...(layer?.querySelectorAll<HTMLElement>(".gr-rect") ?? [])]) { if (r.dataset.key === key) r.dataset.src = "1"; else delete r.dataset.src; }
}
function hideCard(ms = 250): void {
  window.clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => { if (!card) return; hideTip(); card.classList.remove("open"); popOpen(false); popKey = null; markSource(null); hideTimer = window.setTimeout(() => { if (card) card.hidden = true; }, 220); }, ms);
}

function bar(s: RectSummary): HTMLElement {
  const b = el("div", { class: "gr-bar", "aria-label": `${s.percent}% done` });
  b.style.setProperty("--p", `${s.percent}%`);
  if (s.soon !== null) b.style.setProperty("--s", `${s.soon}%`);
  return b;
}

function chips(s: RectSummary): HTMLElement {
  return el("div", { class: "gr-chips" }, ...s.byState.map(([st, n]) => { const c = el("span", { class: "gr-chip", title: `${n} ${st}` }, `${n} ${st}`); c.style.setProperty("--c", STATE_COLOR[st] ?? "var(--pending)"); return c; }));
}

function hideTip(): void { window.clearTimeout(tipTimer); if (tip) { tip.classList.remove("open"); const t = tip; setTimeout(() => { if (!t.classList.contains("open")) t.hidden = true; }, 160); } }
/** The second hover: the full text of a row (a title the row had to shorten), with its state and when it changed. */
function showTip(n: NodeBrief, row: HTMLElement): void {
  if (!sheet || !layer) return;
  if (!tip) { tip = el("div", { id: "gr-tip", role: "tooltip" }); tip.hidden = true; sheet.append(tip); }
  const dot = el("i", { class: "gr-dot" }); dot.style.setProperty("--c", STATE_COLOR[n.state] ?? "var(--pending)");
  tip.replaceChildren(el("div", { class: "gr-tip-h" }, dot, el("span", {}, n.state)), el("div", { class: "gr-tip-t" }, n.title), ...(n.last ? [el("div", { class: "gr-tip-w" }, `Last change ${when(n.last)}`)] : []));
  tip.classList.remove("open"); tip.hidden = false;
  const lb = sheet.getBoundingClientRect(), rb = row.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
  const x = Math.max(8, Math.min(rb.left - lb.left + 24, lb.width - tw - 8));
  let y = rb.bottom - lb.top + 6; const maxY = layer.scrollTop + layer.clientHeight - th - 8;
  if (y > maxY) y = Math.max(layer.scrollTop + 8, rb.top - lb.top - th - 6);   // no room below: above the row
  tip.style.left = `${x}px`; tip.style.top = `${y}px`; requestAnimationFrame(() => tip?.classList.add("open"));
}

/** The medium pop-up: opens after HOVER_MS on a card; bigger than the diagram's hover card, smaller than a full pop-up. */
function showCard(s: RectSummary, box: HTMLElement): void {
  if (!card || !layer || !sheet) return;
  window.clearTimeout(hideTimer);
  const ring = el("div", { class: "gr-ring", "aria-label": `${s.percent}% done` }, el("span", {}, `${s.percent}%`));
  ring.style.setProperty("--p", `${s.percent}%`); if (s.soon !== null) ring.style.setProperty("--s", `${s.soon}%`);
  const stack = el("div", { class: "gr-stack", "aria-hidden": "true" }, ...s.byState.map(([st, n]) => { const seg = el("i", { title: `${n} ${st}` }); seg.style.setProperty("--w", String(n)); seg.style.setProperty("--c", STATE_COLOR[st] ?? "var(--pending)"); return seg; }));
  const list = (title: string, rows: NodeBrief[], when_: boolean): HTMLElement | null => rows.length ? el("div", { class: "gr-list" }, el("div", { class: "gr-list-h" }, title),
    ...rows.map((n) => {
      const dot = el("i", { class: "gr-dot" }); dot.style.setProperty("--c", STATE_COLOR[n.state] ?? "var(--pending)");
      const row = el("div", { class: "gr-li", tabindex: "0", "aria-label": `${n.title}, ${n.state}${when_ && n.last ? `, ${when(n.last)}` : ""}` }, dot, el("span", { class: "gr-li-t" }, n.title), ...(when_ && n.last ? [el("span", { class: "gr-li-w" }, when(n.last))] : []));
      row.addEventListener("mouseenter", () => { window.clearTimeout(tipTimer); tipTimer = window.setTimeout(() => { if (hoverEnabled()) showTip(n, row); }, TIP_MS); });
      row.addEventListener("mouseleave", () => hideTip()); row.addEventListener("focus", () => showTip(n, row)); row.addEventListener("blur", () => hideTip());
      return row;
    })) : null;
  const columns = [list("Up next", s.upNext, false), list("Changed last", s.recent, true)].filter((x): x is HTMLElement => !!x);
  const more = el("button", { type: "button", class: "gr-more", "aria-label": `Open ${s.title}` }, "More >>");
  // More >>: the pop-up closes and the graph is opened; the move to a graph shows the throbber in the left-hand panel (see viaThrobber), the same as every other way into a graph.
  more.addEventListener("click", (e) => { e.stopPropagation(); hideNow(); openFn?.(s.key); });
  card.replaceChildren(
    el("div", { class: "gr-pop-head" }, ring, el("div", { class: "gr-pop-titles" }, el("div", { class: "gr-card-title" }, s.title),
      el("div", { class: "gr-card-pct" }, `${s.nodes} node${s.nodes === 1 ? "" : "s"} · ${s.done} done${s.soon !== null ? ` · ${s.soon}% soon` : ""}`))),
    stack, chips(s),
    ...(s.description ? [el("p", { class: "gr-card-desc" }, s.description)] : []),
    ...(columns.length ? [el("div", { class: "gr-lists" }, ...columns)] : []),
    el("dl", { class: "gr-card-facts" },
      ...(s.readings ? [el("dt", {}, "Reading references"), el("dd", {}, `${s.readings.have} read of ${s.readings.items}`)] : []),
      ...(s.loops ? [el("dt", {}, "Loops"), el("dd", {}, String(s.loops))] : []),
      ...(s.rules ? [el("dt", {}, "Rules"), el("dd", {}, String(s.rules))] : []),
      ...(s.links.from.length ? [el("dt", {}, "Comes after"), el("dd", {}, s.links.from.join(" · "))] : []),
      ...(s.links.to.length ? [el("dt", {}, "Leads to"), el("dd", {}, s.links.to.join(" · "))] : [])),
    el("div", { class: "gr-pop-foot" }, el("span", { class: "gr-card-hint" }, "Click the card to open this graph"), more));
  card.classList.remove("open"); card.hidden = false; popOpen(true); popKey = s.key; markSource(s.key);
  const lb = sheet.getBoundingClientRect(), bb = box.getBoundingClientRect();   // the sheet scrolls with the cards, so the card is placed in the sheet's own coordinates
  const cw = card.offsetWidth, ch = card.offsetHeight;
  const right = bb.right - lb.left + 12, left = bb.left - lb.left - cw - 12;
  const x = right + cw <= lb.width ? right : Math.max(8, left >= 8 ? left : Math.min(lb.width - cw - 8, bb.left - lb.left));
  const top = layer.scrollTop + 8, bottom = Math.max(top, layer.scrollTop + layer.clientHeight - ch - 8);
  const y = Math.max(top, Math.min(bb.top - lb.top, bottom));   // always inside the part of the grid that is on screen
  card.style.left = `${x}px`; card.style.top = `${y}px`;
  card.style.setProperty("--max-h", `${Math.max(240, layer.clientHeight - 16)}px`);
  requestAnimationFrame(() => card?.classList.add("open"));   // fade and rise in
}

/** Draws (or removes) the grid of cards for the current zoom. Called on every pan, zoom, resize and redraw of the diagram. The cards are packed rows (packRows): their number per row follows the zoom. */
export function drawGraphRects(cy: cytoscape.Core, onOpen: (key: string) => void): void {
  openFn = onOpen;
  const visible = cy.nodes("node.graph:visible");
  const on = cy.zoom() < RECT_ZOOM && visible.nonempty();
  const host = ensureLayer();
  host.classList.toggle("on", on);
  if (!on) { for (const r of [...host.querySelectorAll(".gr-rect")]) r.remove(); if (card) card.hidden = true; if (tip) tip.hidden = true; popKey = null; popOpen(false); layer?.classList.remove("pop"); return; }
  const d = state.data;
  const titleOf = (k: string) => d?.graphs.find((g) => g.key === k)?.title ?? k;
  const links = cy.edges("edge.glink").map((e) => ({ from: String(e.source().data("key")), to: String(e.target().data("key")) }));
  const shown = new Set(visible.map((n) => String(n.data("key"))));
  const graphs = (d?.graphs ?? []).filter((g) => shown.has(g.key));   // the order of the graphs list, not the diagram's positions
  const PAD = 14, width = Math.max(host.clientWidth - 2 * PAD, 1);
  const summaries = graphs.map((g) => summarize(g, d?.nodes ?? [], links, titleOf));
  const { placed, height } = packRows(summaries.map((s) => ({ key: s.key, weight: weightOf(s.nodes) })), width, cy.zoom());
  if (sheet) { sheet.style.height = `${height + 2 * PAD}px`; sheet.style.setProperty("--pad", `${PAD}px`); }
  const keep = new Set<string>();
  summaries.forEach((s, i) => {
    const pl = placed[i]; if (!pl) return;
    keep.add(s.key);
    let r = host.querySelector<HTMLElement>(`.gr-rect[data-key="${CSS.escape(s.key)}"]`);
    if (!r) {
      r = el("button", { type: "button", class: "gr-rect", "data-key": s.key });
      r.addEventListener("mouseenter", () => {
        window.clearTimeout(hoverTimer);
        if (popKey === s.key) { window.clearTimeout(hideTimer); return; }   // back on the card whose pop-up is open: it stays
        if (popKey !== null) hideNow();                                      // another card: the open pop-up goes at once, so it never lingers over this card
        const sm = (r as HTMLElement & { _s?: RectSummary })._s; hoverTimer = window.setTimeout(() => { if (sm && hoverEnabled()) showCard(sm, r!); }, HOVER_MS);
      });
      r.addEventListener("mouseleave", () => { window.clearTimeout(hoverTimer); hideCard(); });
      r.addEventListener("click", () => onOpen(s.key));
      sheet!.insertBefore(r, card);
    }
    (r as HTMLElement & { _s?: RectSummary })._s = s;
    const level = detailLevel(pl.w, pl.h);
    const sig = `${level}|${s.title}|${s.percent}|${s.soon}|${s.byState.join()}`;   // (the font size is set below, from the card's size)
    if (r.dataset.sig !== sig) {
      r.dataset.sig = sig; r.dataset.level = level;
      r.setAttribute("aria-label", `${s.title}: ${s.percent}% done, ${s.nodes} nodes`);
      r.replaceChildren(
        ...(level === "tiny" ? [] : [el("span", { class: "gr-title" }, s.title)]),
        el("span", { class: "gr-pct" }, `${s.percent}%`), bar(s),
        ...(level === "full" ? [chips(s)] : []));
    }
    r.style.left = `${PAD + pl.x}px`; r.style.top = `${PAD + pl.y}px`; r.style.width = `${pl.w}px`; r.style.height = `${pl.h}px`;
    const fit = fitText(pl.w, pl.h, s.title.length, level);   // the text is fitted to the card: the largest size that fits, a floor of 13 px, and a title clamped with an ellipsis rather than cut
    r.style.setProperty("--fs", `${fit.fs}px`); r.style.setProperty("--lines", String(Math.max(1, fit.lines)));
  });
  for (const r of [...host.querySelectorAll<HTMLElement>(".gr-rect")]) if (!keep.has(r.dataset.key ?? "")) r.remove();
}

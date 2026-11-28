// The mini card pattern: a one-to-many thing (an Edge now; a node, graph or sheet later) shows a MINIMAL floating card on hover. Each line is a small
// visual with a "more >>" button; a CLICK on it opens a side card beside the mini card, joined to its line by a wire; the last button, "More >>", opens everything (the large pop-up).
// The side card is shown on click only, never on hover. A click pins the pair: the pointer may leave. Esc, a click elsewhere or the close button ends it.
// Nothing here knows what an Edge is: a caller hands over lines (a label, a visual, a function that builds the side card).
import { el } from "./dom.js";
import { hoverEnabled, onHoverChange } from "./loopbox.js";

export interface MiniLine {
  key: string;
  label: string;
  /** The small visual: dots, a sparkline, a chip, rings. Text stays short. */
  visual: HTMLElement;
  /** Builds the side card's body. Absent: the line has no "more >>". */
  side?: () => HTMLElement | Promise<HTMLElement>;
  sideTitle?: string;
}
export interface MiniSpec {
  title: string;
  /** A short badge beside the title (Open, Closed). */
  badge?: { text: string; kind: "ok" | "bad" | "idle" } | null;
  lines: MiniLine[];
  /** The "More >>" button: everything, as before. */
  more?: () => void;
  /** Where the pointer was (viewport pixels). */
  at: { x: number; y: number };
}

let card: HTMLElement | null = null, side: HTMLElement | null = null, wire: HTMLElement | null = null;
let pinned = false, hideTimer = 0, openKey: string | null = null, drawId = 0;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const alive = (): boolean => card !== null;

export const miniIsOpen = (): boolean => alive();
/** A caller (the edge hover) tells the card the pointer is still on its subject, so the card stays. */
export function miniHold(): void { window.clearTimeout(hideTimer); }
/** The pointer left the subject: the card goes after a short grace, unless it is pinned or the pointer is on the card. */
export function miniLeave(ms = 450): void {
  window.clearTimeout(hideTimer);
  if (pinned) return;
  hideTimer = window.setTimeout(() => { if (!pinned) hideMini(); }, ms);
}

export function hideMini(): void {
  window.clearTimeout(hideTimer); drawId++;
  card?.remove(); side?.remove(); wire?.remove();
  card = side = wire = null; pinned = false; openKey = null;
}

/** Put the side card beside the mini card, to the right when there is room, else to the left; the wire runs from the clicked line to it. */
function placeSide(line: HTMLElement): void {
  if (!card || !side || !wire) return;
  const c = card.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight, gap = 36;
  const sw = side.getBoundingClientRect().width || 420;
  const right = c.right + gap + sw <= vw - 8, left = c.left - gap - sw;
  const x = right ? c.right + gap : Math.max(8, left);
  const sh = side.getBoundingClientRect().height, l = line.getBoundingClientRect(), ly = l.top + l.height / 2;
  const y = clamp(clamp(c.top, ly - sh + 20, ly - 20), 8, Math.max(8, vh - sh - 8));   // the side card spans the clicked line's height, so the wire always meets it
  side.style.setProperty("--x", `${Math.round(x)}px`); side.style.setProperty("--y", `${Math.round(y)}px`);
  const x1 = right ? c.right : c.left, x2 = right ? x : x + sw;
  wire.style.setProperty("--x", `${Math.round(Math.min(x1, x2))}px`); wire.style.setProperty("--y", `${Math.round(ly)}px`); wire.style.setProperty("--w", `${Math.round(Math.abs(x2 - x1))}px`);
  wire.classList.toggle("to-left", !right);
}

async function openSide(spec: MiniLine, row: HTMLElement): Promise<void> {
  if (!card || !spec.side) return;
  if (openKey === spec.key) { closeSide(); return; }   // a second click on the same line folds it
  const id = ++drawId; openKey = spec.key; pinned = true;
  card.querySelectorAll(".mini-line.on").forEach((n) => n.classList.remove("on")); row.classList.add("on");
  let body: HTMLElement;
  try { body = await spec.side(); } catch (e) { body = el("p", { class: "muted" }, `Could not load: ${(e as Error).message}`); }
  if (id !== drawId || !card) return;
  side?.remove(); wire?.remove();
  side = el("div", { class: "mini-side", role: "dialog", "aria-label": spec.sideTitle ?? spec.label },
    el("div", { class: "mini-side-head" }, el("strong", {}, spec.sideTitle ?? spec.label), el("button", { type: "button", class: "mini-x", "aria-label": "Close", onclick: () => closeSide() }, "×")),
    el("div", { class: "mini-side-body" }, body));
  wire = el("div", { class: "mini-wire" });
  document.body.append(wire, side);
  placeSide(row);
  side.addEventListener("mouseenter", miniHold);
}

function closeSide(): void {
  drawId++; side?.remove(); wire?.remove(); side = wire = null; openKey = null; pinned = false;
  card?.querySelectorAll(".mini-line.on").forEach((n) => n.classList.remove("on"));
}

export function showMini(spec: MiniSpec): void {
  if (!hoverEnabled()) return;
  hideMini();
  const rows = spec.lines.map((l) => {
    const row = el("div", { class: "mini-line", "data-key": l.key },
      el("span", { class: "mini-label" }, l.label), el("span", { class: "mini-visual" }, l.visual),
      l.side ? el("button", { type: "button", class: "mini-more", onclick: (e: Event) => { e.stopPropagation(); void openSide(l, row); } }, "more >>") : el("span", { class: "mini-more none" }));
    return row;
  });
  card = el("div", { class: "mini-card", role: "group", "aria-label": spec.title },
    el("div", { class: "mini-head" }, el("strong", { class: "mini-title" }, spec.title), spec.badge ? el("span", { class: `mini-badge ${spec.badge.kind}` }, spec.badge.text) : null),
    ...rows,
    spec.more ? el("div", { class: "mini-foot" }, el("button", { type: "button", class: "mini-all", onclick: () => { hideMini(); spec.more!(); } }, "More >>")) : null);
  document.body.append(card);
  const r = card.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
  card.style.setProperty("--x", `${Math.round(clamp(spec.at.x + 16, 8, vw - r.width - 8))}px`);
  card.style.setProperty("--y", `${Math.round(clamp(spec.at.y + 16, 8, vh - r.height - 8))}px`);
  card.addEventListener("mouseenter", miniHold);
  card.addEventListener("mouseleave", () => miniLeave(300));
}

// Esc and a click elsewhere end a pinned pair; Ctrl+H (hover off) ends it at once.
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && alive()) { if (side) closeSide(); else hideMini(); } });
document.addEventListener("pointerdown", (e) => { if (!alive()) return; const t = e.target as Node; if (card?.contains(t) || side?.contains(t)) return; hideMini(); }, true);
onHoverChange((on) => { if (!on) hideMini(); });

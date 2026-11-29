// The key in the top bar: what is left to explain once the page shows only the Build plan. Three short columns grouped by meaning (Loops, Links, Recovery); nothing scrolls.
import { el } from "./dom.js";
import { EDGE_KEYS, NODE_KEYS } from "./legend-data.js";

// The colour of each key is a static CSS class (.lgk-<id> in style.css; the content security policy blocks inline and generated styles). src/ui-legend.test.ts keeps it equal to legend-data.ts and canvas.ts.
const colourClass = (id: string): string => `lgk-${id.replace(/[^a-z0-9]/gi, "-")}`;

const SVG = "http://www.w3.org/2000/svg";
/** The arrow end shapes of the edge language, drawn as SVG (x = where the line meets the end, w = how far it reaches). Colour comes from currentColor. */
function endShape(shape: string, atStart: boolean): SVGElement | null {
  const mk = (tag: string, a: Record<string, string>): SVGElement => { const e = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); return e; };
  const g = document.createElementNS(SVG, "g"), x0 = atStart ? 4 : 42;
  const flip = atStart ? -1 : 1, px = (dx: number): string => String(x0 + dx * flip);
  switch (shape) {
    case "triangle": g.append(mk("polygon", { points: `${px(-2)},1 ${px(16)},10 ${px(-2)},19`, fill: "currentColor" })); break;
    case "triangle-backcurve": g.append(mk("path", { d: `M${px(-2)},1 L${px(16)},10 L${px(-2)},19 Q${px(4)},10 ${px(-2)},1 Z`, fill: "currentColor" })); break;
    case "vee": g.append(mk("polyline", { points: `${px(-2)},2 ${px(14)},10 ${px(-2)},18`, stroke: "currentColor", "stroke-width": "4", fill: "none", "stroke-linejoin": "round" })); break;
    case "square": g.append(mk("rect", { x: atStart ? "-2" : "40", y: "4", width: "12", height: "12", fill: "currentColor" })); break;
    case "circle": g.append(mk("circle", { cx: px(1), cy: "10", r: "6", fill: "currentColor" })); break;
    default: return null;
  }
  return g;
}
/** An edge swatch in the SAME shape language the canvas draws (line pattern, rail, arrow ends): the types read without their colour. */
function edgeSwatch(cls: string, k: { dash?: string; rail?: boolean; head?: string; tail?: string; dashed?: boolean }): SVGElement {
  const svg = document.createElementNS(SVG, "svg"); svg.setAttribute("viewBox", "0 0 60 20"); svg.setAttribute("class", `lg-svg ${cls}`); svg.setAttribute("aria-hidden", "true");
  const x1 = k.tail && k.tail !== "none" ? "8" : "2", x2 = "42";
  if (k.rail) { const rail = document.createElementNS(SVG, "line"); for (const [a, v] of Object.entries({ x1, y1: "10", x2, y2: "10", "stroke-width": "6", stroke: "#fff1d0" })) rail.setAttribute(a, v); svg.append(rail); }
  const line = document.createElementNS(SVG, "line"); for (const [a, v] of Object.entries({ x1, y1: "10", x2, y2: "10", "stroke-width": k.rail ? "3" : "6", stroke: "currentColor" })) line.setAttribute(a, v);
  if (k.dash) { line.setAttribute("stroke-dasharray", k.dash); line.setAttribute("stroke-linecap", "round"); } else if (k.dashed) line.setAttribute("stroke-dasharray", "9 5");
  svg.append(line);
  const head = endShape(k.head ?? "triangle", false), tail = endShape(k.tail ?? "none", true);
  if (head) svg.append(head); if (tail) svg.append(tail);
  return svg;
}

function item(sw: Element, label: string, note: string): HTMLElement {
  return el("span", { class: "lg-item", title: note }, sw, el("span", { class: "lg-text" }, label));
}

export function mountLegend(host: HTMLElement): void {
  const col = (head: string, ...rows: HTMLElement[]): HTMLElement => el("div", { class: "lg-col" }, el("span", { class: "lg-head" }, head), ...rows);
  const edge = (id: string): HTMLElement => { const k = EDGE_KEYS.find((x) => x.id === id)!; return item(edgeSwatch(colourClass(k.id), k), k.label, k.note); };
  const node = (id: string): HTMLElement => { const k = NODE_KEYS.find((x) => x.id === id)!; return item(el("i", { class: `lg-sq ${colourClass(k.id)}` }), k.label, k.note); };
  // A small card that floats over the top-right corner of the canvas and folds into one pill; the choice is remembered.
  const KEEP = "cw.key.open";
  let open = true; try { open = localStorage.getItem(KEEP) !== "0"; } catch { /* storage may be blocked: stay open */ }
  const toggle = el("button", { type: "button", class: "lg-toggle", "aria-expanded": String(open), title: "Show or hide the key" }, open ? "Key  ▴" : "Key  ▾");
  const track = el("div", { class: "lg-track" },
    col("Loops",
      item(el("i", { class: "lg-ring lg-ring-out" }), "Sends a climb", "dashed amber ring around the box: this node has a wiring that climbs to a higher loop"),
      item(el("i", { class: "lg-ring lg-ring-in" }), "Receives a climb", "dotted amber ring around the box: a wiring from a lower loop ends here"),
      item(el("i", { class: "lg-ring lg-ring-both" }), "Both", "double amber ring around the box: it sends and receives climbs")),
    col("Links", edge("edge"), edge("edge.climb"), edge("edge.affects")),
    col("Recovery", node("t-recovery"), edge("edge.target")));
  const paint = (): void => { host.classList.toggle("collapsed", !open); toggle.textContent = open ? "Key  ▴" : "Key  ▾"; toggle.setAttribute("aria-expanded", String(open)); };
  toggle.addEventListener("click", () => { open = !open; try { localStorage.setItem(KEEP, open ? "1" : "0"); } catch { /* ignore */ } paint(); });
  host.replaceChildren(toggle, track); paint();
}

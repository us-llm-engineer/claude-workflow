// The colour key in the top bar: coloured squares for node types, graph boxes and edge types, fills the width right of the controls and scrolls by mouse drag only (no scroll bar, no wheel).
import { el } from "./dom.js";
import { EDGE_KEYS, GRAPH_KEYS, NODE_KEYS } from "./legend-data.js";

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
    case "triangle-cross": g.append(mk("polygon", { points: `${px(-2)},3 ${px(14)},10 ${px(-2)},17`, fill: "currentColor" }), mk("path", { d: `M${px(15)},3 L${px(21)},17 M${px(21)},3 L${px(15)},17`, stroke: "currentColor", "stroke-width": "3", fill: "none" })); break;
    case "diamond": g.append(mk("polygon", { points: `${px(-2)},10 ${px(7)},3 ${px(16)},10 ${px(7)},17`, fill: "currentColor" })); break;
    case "vee": g.append(mk("polyline", { points: `${px(-2)},2 ${px(14)},10 ${px(-2)},18`, stroke: "currentColor", "stroke-width": "4", fill: "none", "stroke-linejoin": "round" })); break;
    case "chevron": g.append(mk("polyline", { points: `${px(-4)},2 ${px(6)},10 ${px(-4)},18`, stroke: "currentColor", "stroke-width": "4", fill: "none" }), mk("polyline", { points: `${px(6)},2 ${px(16)},10 ${px(6)},18`, stroke: "currentColor", "stroke-width": "4", fill: "none" })); break;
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

/** A graph swatch in the shape the canvas draws for that kind (cut corners, octagon, barrel), filled and outlined in the kind's colour so it reads at a glance. */
function graphSwatch(id: string, cls: string): SVGElement {
  const svg = document.createElementNS(SVG, "svg"); svg.setAttribute("viewBox", "0 0 44 28"); svg.setAttribute("class", `lg-svg lg-gsvg ${cls}`); svg.setAttribute("aria-hidden", "true");
  let shape: SVGElement;
  if (id.includes("original")) { shape = document.createElementNS(SVG, "polygon"); shape.setAttribute("points", "8,3 36,3 41,8 41,20 36,25 8,25 3,20 3,8"); }
  else if (id.includes("implementation")) { shape = document.createElementNS(SVG, "polygon"); shape.setAttribute("points", "12,3 32,3 41,10 41,18 32,25 12,25 3,18 3,10"); }
  else { shape = document.createElementNS(SVG, "rect"); for (const [k, v] of Object.entries({ x: "3", y: "4", width: "38", height: "20", rx: "10" })) shape.setAttribute(k, v); }
  shape.setAttribute("fill", "currentColor"); shape.setAttribute("fill-opacity", "0.3"); shape.setAttribute("stroke", "currentColor"); shape.setAttribute("stroke-width", "3.5"); shape.setAttribute("stroke-linejoin", "round");
  svg.append(shape); return svg;
}

function item(sw: Element, label: string, note: string): HTMLElement {
  return el("span", { class: "lg-item", title: note }, sw, el("span", { class: "lg-text" }, label));
}

export function mountLegend(host: HTMLElement): void {
  // Each section is one block with a bright boundary line between sections; its rows never wrap: when the full width is not enough the key scrolls sideways by drag.
  const edgeRow = (label: string, keys: typeof EDGE_KEYS): HTMLElement => el("div", { class: "lg-row" }, el("span", { class: "lg-group" }, label), ...keys.map((k) => item(edgeSwatch(colourClass(k.id), k), k.label, k.note)));
  host.replaceChildren(el("div", { class: "lg-track" },
    el("div", { class: "lg-row" }, el("span", { class: "lg-group" }, "Nodes"), ...NODE_KEYS.map((k) => item(el("i", { class: `lg-sq ${k.shape === "variant" ? "lg-sq-cut" : ""} ${colourClass(k.id)}` }), k.label, k.note)),
      item(el("i", { class: "lg-ring lg-ring-out" }), "Sends a climb", "dashed amber ring around the box: this node has a wiring that climbs to a higher loop"),
      item(el("i", { class: "lg-ring lg-ring-in" }), "Receives a climb", "dotted amber ring around the box: a wiring from a lower loop ends here"),
      item(el("i", { class: "lg-ring lg-ring-both" }), "Both", "double amber ring around the box: it sends and receives climbs")),
    el("div", { class: "lg-sep" }),
    el("div", { class: "lg-row" }, el("span", { class: "lg-group" }, "Graphs"), ...GRAPH_KEYS.map((k) => item(graphSwatch(k.id, colourClass(k.id)), k.label, k.note))),
    el("div", { class: "lg-sep" }),
    edgeRow("Edges", EDGE_KEYS.slice(0, Math.ceil(EDGE_KEYS.length / 2))), edgeRow("", EDGE_KEYS.slice(Math.ceil(EDGE_KEYS.length / 2)))));
  // Drag to scroll: a press inside the strip and a move scrolls it; the click after a drag is swallowed.
  let down: { x: number; y: number; left: number; top: number } | null = null, moved = false;
  host.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, left: host.scrollLeft, top: host.scrollTop }; moved = false; host.setPointerCapture(e.pointerId); host.classList.add("dragging"); });
  host.addEventListener("pointermove", (e) => { if (!down) return; const dx = e.clientX - down.x, dy = e.clientY - down.y; if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true; host.scrollLeft = down.left - dx; });
  const end = (e: PointerEvent): void => { if (down && host.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId); down = null; host.classList.remove("dragging"); };
  host.addEventListener("pointerup", end); host.addEventListener("pointercancel", end);
  host.addEventListener("click", (e) => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
}

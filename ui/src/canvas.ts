// The full-screen canvas of work nodes. Text stays readable: fitting never zooms below READABLE_ZOOM.
import { nodeCardChildren, STATE_COLOR } from "./nodecard.js";
import cytoscape from "cytoscape";
import { el } from "./dom.js";
import { closePopup } from "./popup.js";
import { edgeHover, edgeLeave } from "./edgecard.js";
import { KIND_LABEL, allChains, chainDepths, decisionsOfGraph, listFilter, listGraphs, reducedLab, visibleNode, type Chain } from "./filter.js";
import { loadViewport, saveViewport } from "./memory.js";
import { Arrangement, type Offsets } from "./arrangement.js";
import { curveClear, orderLevels, routeOrthogonal, toSegments, type Box } from "./layout.js";
import { currentSheet, rerender, state, when, type Graph, type Overview, type WorkNode } from "./store.js";
import { framesAnything } from "./memory.js";
import { drawGraphRects, MIN_ZOOM } from "./graph-rects.js";
import { chunkRows, climbLabel, hoverEnabled, loopColour, loopLabel, loopStroke, onHoverChange } from "./loopbox.js";
import { separateBoxes } from "./layout.js";
import { clampDepthOrder, isInWorkWire, laneOfClimbs, neighbourKeys, recentWorkNode, WIRE_HOVER_MS, wireShown, wiringHoverOn } from "./wiring.js";

const BORDER: Record<string, string> = { faulted: "#ff2d2d", pending: "#8c96a3", active: "#5b9bff", blocked: "#ff5a4d", paused: "#f0ad1e", done: "#2ecc71", rejected: "#c678dd" };
const TINT: Record<string, string> = { faulted: "#7a0010", pending: "#2b3139", active: "#163a70", blocked: "#641c16", paused: "#604204", done: "#0f5230", rejected: "#451c52" };
const UNFILLED = "#101318";
// Recovery nodes are cyan with their own fill: out-of-plan progress must read apart from the build plan at a glance.
const RECOVERY_BORDER = "#22d3ee";
const RECOVERY_TINT = "#0a3a46";
const DECISION_BORDER: Record<string, string> = { active: "#c08cff", paused: "#f0ad1e", rejected: "#ff5a4d" };
const DECISION_BAND_GAP = 80;
const NODE_W = 430;
const NODE_H = 150;
const GAP_X = 90;
const GAP_Y = 46;
/** A Variant sits one tab (this many px) to the right of its Graph-node and under it: all Variants of a Graph-node form one indented column. */
const INDENT = 150;
const GRAPH_GAP = 170;
const SHAPE_BUFFER = 18;         // the clear margin a routed wire keeps from every Work node
const NODE_SPACE = 40;           // the least clear space between two Work nodes of one graph
const GRAPH_SPACE = 140;         // the least clear space between two graph boxes
// The zoom limits follow the page's root font, which grows with the window, so labels stay in step with the rest of the text.
const textScale = (): number => parseFloat(getComputedStyle(document.documentElement).fontSize) / 20;
const READABLE_ZOOM = 0.72;
const MAX_FIT_ZOOM = 1.15;
const MARGIN = 48;
const TITLE_LIMIT = 66;

let cy: cytoscape.Core | null = null;
let onTap: (id: number) => void = () => undefined;
let onGraphTap: (key: string) => void = () => undefined;
let lastSlug = "";
let lastPlacement = "";
let lastViewMode = "";          // the Show mode and project the canvas was last framed for
let viewportKnown = false;      // true once the canvas has been framed or restored: a later structure change keeps the human's pan and zoom
let savingTimer = 0;
let refit = false;               // set by "Arrange graphs" and "Default layout": the next render frames the canvas again
let lastChain = "";
let hovered: { id: number; x: number; y: number } | null = null;
const WHEEL_CAP = 100;
const WHEEL_ZOOM_RATE = 0.001;
let onDecisionTap: (id: number) => void = () => undefined;

export function setNodeTap(node: (id: number) => void, graph: (key: string) => void, decision: (id: number) => void): void {
  onTap = node;
  onGraphTap = graph;
  onDecisionTap = decision;
}

// ---------- diagram activity: the Stacks bubble hides while the diagram moves ----------
// "drag" when a pressed pointer starts moving the diagram; "rest" when it is released. A double-click is handled by the Stacks host on the stage itself.
export type DiagramActivity = "drag" | "rest";
const activityListeners: ((kind: DiagramActivity) => void)[] = [];
export function onDiagramActivity(fn: (kind: DiagramActivity) => void): void {
  activityListeners.push(fn);
}
function emitActivity(kind: DiagramActivity): void {
  for (const fn of activityListeners) fn(kind);
}
// tapdrag fires on any pointer movement, button or not, so a drag only counts while the pointer is pressed. Programmatic pans (a live redraw fitting the graph) are not drags.
let moving = false;
let pressed = false;
function beginMove(): void {
  if (moving) return;
  moving = true;
  emitActivity("drag");
}
function press(): void { pressed = true; }
function dragged(): void { if (pressed) beginMove(); }
function release(): void {
  pressed = false;
  endMove();
}
function endMove(): void {
  if (!moving) return;
  moving = false;
  emitActivity("rest");
}

const STYLE = [
      { selector: "node", style: {
        label: "data(label)", "text-wrap": "wrap", "text-max-width": "390px", "font-size": 25, "font-weight": 600, "text-valign": "center",
        "font-family": "system-ui, sans-serif", "line-height": 1.25, color: "#f4f6f8",
        "background-color": UNFILLED, "border-width": 4, "border-color": "data(color)", width: 430, height: 150, shape: "round-rectangle",
      } },
      { selector: "node.graph", style: {
        // The title wraps inside the box (text-max-width is less than min-width), and the box is bold so each graph reads as one unit.
        label: "data(label)", "text-valign": "top", "text-halign": "center", "text-margin-y": 14, "font-size": 28, "font-weight": 700, color: "#e6ecf5",
        "text-wrap": "wrap", "text-max-width": "560px", "line-height": 1.2,
        "background-color": "#07090c", "background-opacity": 1, "border-width": 8, "border-color": "#7aa7ff", shape: "round-rectangle",
        "min-width": "620px", padding: "84px",
      } },
      // One colour and one shape per graph type: Build plan (blue rounded), Original idea (violet cut corners), Idea implementation (green octagon), Experiment (amber barrel).
      { selector: "node.graph.kind-original_idea", style: { "border-color": "#c58bff", shape: "cut-rectangle" } },
      { selector: "node.graph.kind-idea_implementation", style: { "border-color": "#57d29a", shape: "round-octagon" } },
      { selector: "node.graph.kind-experiment", style: { "border-color": "#f0a35c", shape: "barrel" } },
      // A WIRED node: an amber ring floats around the box, set off from it. Shape tells the direction, so it reads without colour: dashed = sends a climb up, dotted = receives one, double = both.
      { selector: "node.wire-out", style: { "outline-width": 6, "outline-color": "#ffb454", "outline-style": "dashed", "outline-offset": 9, "outline-opacity": 1 } },
      { selector: "node.wire-in", style: { "outline-width": 6, "outline-color": "#ffb454", "outline-style": "dotted", "outline-offset": 9, "outline-opacity": 1 } },
      { selector: "node.wire-both", style: { "outline-width": 8, "outline-color": "#ffb454", "outline-style": "double", "outline-offset": 9, "outline-opacity": 1 } },
      { selector: "node.mark-paused", style: { "border-style": "dashed" } },
      { selector: "node.mark-rejected", style: { "border-style": "double", "border-width": 8 } },
      // A Laboratory graph reduced to one box: clicking it opens that graph in its own view mode.
      { selector: "node.labsum", style: { shape: "round-rectangle", "background-color": "#10243f", "border-color": "#7aa7ff", "border-width": 6, "border-style": "dashed", color: "#e6ecf5", label: "data(label)", "text-wrap": "wrap", "text-valign": "center", "font-size": 26, width: 430, height: 150 } },
      // A link between two whole graphs, drawn from one graph box to the other.
      { selector: "edge.glink", style: { "line-dash-pattern": [34, 14], "source-arrow-shape": "square", "source-arrow-color": "#fb923c", "line-style": "dashed", "line-color": "#fb923c", "target-arrow-color": "#fb923c", "target-arrow-shape": "triangle", "arrow-scale": 1, width: 5, "curve-style": "bezier", label: "data(label)", "font-size": 18, color: "#ffd98a", "text-background-color": "#07090c", "text-background-opacity": 1, "text-background-padding": "6px", "z-index": 1 } },
      { selector: "node.decision", style: { shape: "cut-rectangle", "background-color": "#2b1a4f", color: "#f1e8ff" } },
      { selector: ".off", style: { display: "none" } },
      // Original-idea audit: the draft is drawn in place of the published nodes; green is new, amber changed, red removed.
      { selector: "node.ghost", style: { shape: "cut-rectangle", "background-color": "#1d1230", "border-width": 6, "border-color": "#c58bff", label: "data(label)", color: "#e6ecf5", "font-size": 24, "text-valign": "center", "text-halign": "center", "text-wrap": "wrap", "text-max-width": "380px", width: 430, height: 150 } },
      // Graph-as-node: the cited Original-idea graphs drawn inside the node that cites them.
      { selector: "node.has-embed", style: { "text-valign": "top", "text-margin-y": 10, padding: "22px" } },
      { selector: "node.embed-box", style: { shape: "round-rectangle", "background-color": "#10243f", "background-opacity": 0.55, "border-width": 2, "border-color": "#c58bff", label: "data(label)", color: "#e6ecf5", "font-size": 15, "text-valign": "top", "text-halign": "center", padding: "12px" } },
      { selector: "node.embed", style: { shape: "round-rectangle", "background-color": "#1d1230", "border-width": 2, "border-color": "#c58bff", label: "data(label)", color: "#e6ecf5", "font-size": 15, "text-valign": "center", "text-halign": "center", "text-wrap": "ellipsis", "text-max-width": "170px", width: 190, height: 52 } },
      { selector: "edge.embed-edge", style: { width: 4, "arrow-scale": 1, "line-color": "#c58bff", "target-arrow-color": "#c58bff" } },
      { selector: "node.ghost.st-add", style: { "border-color": "#57d29a", "border-style": "dashed" } },
      { selector: "node.ghost.st-chg", style: { "border-color": "#f0a35c" } },
      { selector: "node.ghost.st-del", style: { "border-color": "#ff7a6b", "border-style": "dashed", opacity: 0.45 } },
      { selector: "node.ghost.st-bad", style: { "border-color": "#ff7a6b" } },
      { selector: "node.ghost.connect-from", style: { "border-width": 12, "border-color": "#f0a35c" } },
      { selector: "edge.ghost-edge", style: { "line-color": "#c58bff", "target-arrow-color": "#c58bff" } },
      { selector: "edge.ghost-edge.st-add", style: { "line-color": "#57d29a", "target-arrow-color": "#57d29a", "line-style": "dashed" } },
      { selector: "edge.ghost-edge.st-del", style: { "line-color": "#ff7a6b", "target-arrow-color": "#ff7a6b", "line-style": "dashed", opacity: 0.45 } },
      // Node TYPES. The border and the fill still show the STATE; the type is a coloured halo, plus a shape for the two structural types.
      { selector: "node.t-experiment", style: { "underlay-color": "#ffb454", "underlay-opacity": 0.5, "underlay-padding": 12, "underlay-shape": "round-rectangle" } },
      { selector: "node.t-graphnode", style: { "underlay-color": "#b388ff", "underlay-opacity": 0.55, "underlay-padding": 14, "underlay-shape": "round-rectangle" } },
      { selector: "node.t-variant", style: { shape: "cut-rectangle", "underlay-color": "#ff6fb5", "underlay-opacity": 0.55, "underlay-padding": 12, "underlay-shape": "round-rectangle" } },
      { selector: "node.t-idea", style: { "underlay-color": "#c6ef5b", "underlay-opacity": 0.5, "underlay-padding": 12, "underlay-shape": "round-rectangle" } },
      { selector: "node.t-recovery", style: { "underlay-color": "#22d3ee", "underlay-opacity": 0.4, "underlay-padding": 10, "underlay-shape": "round-rectangle" } },
      { selector: "edge.to-variant", style: { "line-dash-pattern": [1, 13], "line-cap": "round", "target-arrow-shape": "diamond", "line-color": "#ff6fb5", "target-arrow-color": "#ff6fb5", "line-style": "dashed", width: 7 } },
      { selector: "node.dim", style: { opacity: 0.16 } },
      { selector: "node.lit", style: { "border-width": 9 } },
      { selector: "node:selected", style: { "border-width": 9 } },
      { selector: "node.found", style: { "border-width": 16, "border-color": "#ffe14d", "overlay-color": "#ffe14d", "overlay-opacity": 0.28, "overlay-padding": 14 } },
      // EDGE TYPES: dependency = blue; to a Variant = pink dashed; loop climb = amber; a report on the edge = green / red;
      // decision pointers = violet; recovery pointer = cyan dashed; link between whole graphs = orange dashed. The arrow colour always matches the line.
      // Every fade (Ctrl+L hover, quiet wires, the Chain of decisions light) eases in and out instead of jumping.
      { selector: "node, edge", style: { "transition-property": "opacity", "transition-duration": 320, "transition-timing-function": "ease-in-out-sine" } },
      { selector: "edge", style: { width: 7, "line-color": "#4da3ff", "target-arrow-color": "#4da3ff", "target-arrow-shape": "triangle", "arrow-scale": 1.2, "curve-style": "bezier", "line-cap": "butt" } },
      // The loop box: a tinted fill in the loop's colour, a border that is rescaled with the zoom (strokeLoops) and a colour pill behind the label, so it reads at any zoom.
      { selector: "node.loop", style: { shape: "round-rectangle", "background-color": "#0e141c", "background-opacity": 0.6, "border-width": 8, "border-color": "#6aa8ff", "text-valign": "top", "text-halign": "center", "text-max-width": "1500px", "font-size": 34, "font-weight": "bold", color: "#06121a", "text-background-opacity": 0.95, "text-background-shape": "roundrectangle", "text-background-padding": "14px", "text-margin-y": -14, padding: "70px" } },
      { selector: "node.loop-1", style: { "border-color": "#5fc9a0", "background-color": "#5fc9a0", "background-opacity": 0.09, "text-background-color": "#5fc9a0" } },
      { selector: "node.loop-2", style: { "border-color": "#6aa8ff", "background-color": "#6aa8ff", "background-opacity": 0.09, "text-background-color": "#6aa8ff" } },
      { selector: "node.loop-3", style: { "border-color": "#c4a7ff", "background-color": "#c4a7ff", "background-opacity": 0.09, "text-background-color": "#c4a7ff" } },
      { selector: "node.loop-4", style: { "border-color": "#ffb454", "background-color": "#ffb454", "background-opacity": 0.09, "text-background-color": "#ffb454" } },
      { selector: "node.loop.folded", style: { width: 700, height: 120, "text-valign": "center", "text-max-width": "660px", "font-size": 26, "border-style": "dashed", padding: "10px", "text-margin-y": 0, "background-opacity": 0.16 } },
      { selector: "edge.climb", style: { "line-outline-width": 2, "line-outline-color": "#fff1d0", "source-arrow-shape": "circle", "source-arrow-color": "#ffb454", "target-arrow-shape": "triangle-backcurve", "line-color": "#ffb454", "target-arrow-color": "#ffb454", "arrow-scale": 1, width: 4, label: "data(label)", "font-size": 18, "font-weight": 600, color: "#ffd9a0", "text-wrap": "wrap", "text-max-width": "420px", "text-background-color": "#0b0f14", "text-background-opacity": 0.92, "text-background-padding": "5px", "text-rotation": "none" } },
      { selector: "edge.skip", style: { "line-style": "dashed" } },
      { selector: "edge.rep-ok", style: { "target-arrow-shape": "chevron", label: "data(label)", "font-size": 14, color: "#34d399", width: 8, "line-color": "#34d399", "target-arrow-color": "#34d399", "text-wrap": "wrap", "text-background-color": "#0f1217", "text-background-opacity": 0.85, "text-background-padding": "2px" } },
      { selector: "edge.rep-bad", style: { "line-style": "dashed", "line-dash-pattern": [10, 8], "target-arrow-shape": "triangle-cross", label: "data(label)", "font-size": 14, color: "#ff6b5e", width: 8, "line-color": "#ff6b5e", "target-arrow-color": "#ff6b5e", "text-wrap": "wrap", "text-background-color": "#0f1217", "text-background-opacity": 0.85, "text-background-padding": "2px" } },
      { selector: "edge.affects", style: { "line-dash-pattern": [18, 6, 3, 6], "target-arrow-shape": "vee", "line-style": "dashed", "line-color": "#c08cff", "target-arrow-color": "#c08cff", width: 6 } },
      { selector: "edge.implies", style: { width: 9, "line-color": "#d4b0ff", "target-arrow-color": "#d4b0ff" } },
      { selector: "edge.gtarget", style: { label: "data(label)", "font-size": 22, "font-weight": 600, color: "#9be8f5", "text-background-color": "#05070a", "text-background-opacity": 0.9, "text-background-padding": "4px", "text-rotation": "autorotate" } },
      { selector: "edge.target", style: { "line-dash-pattern": [3, 9], "line-cap": "round", "target-arrow-shape": "square", width: 7, "line-style": "dashed", "line-color": RECOVERY_BORDER, "target-arrow-color": RECOVERY_BORDER } },
      { selector: "edge.dim", style: { opacity: 0.12 } },
      { selector: "edge.quiet", style: { opacity: 0, events: "no" } },
      { selector: "node.hfade", style: { opacity: 0.16 } },
      { selector: "edge.hfade", style: { opacity: 0.1 } },   // a wiring hidden by Ctrl+L / the quiet rule: only the most recent in-working node's wires, and the hovered node's, are drawn
] as unknown as cytoscape.CytoscapeOptions["style"];

function ensure(): cytoscape.Core {
  if (cy) return cy;
  const box = document.getElementById("canvas")!;
  cy = cytoscape({
    container: box,
    minZoom: MIN_ZOOM,   // zooming out keeps going; below RECT_ZOOM each graph is drawn as one rectangle (graph-rects.ts)
    maxZoom: 3,
    // A plain wheel scrolls the view. Ctrl + wheel (or a pinch) zooms, handled below.
    userZoomingEnabled: false,
    style: STYLE,
  });
  // The resize runs on the next frame, not inside the observer's callback: resizing there changed the layout in the same frame and raised the browser's
  // "ResizeObserver loop completed with undelivered notifications". One queued resize per frame, like barcards and dock.
  let resizeQueued = false;
  new ResizeObserver(() => { if (resizeQueued) return; resizeQueued = true; requestAnimationFrame(() => { resizeQueued = false; cy?.resize(); }); }).observe(box);
  wireHover(cy); wireWiringHover(cy);
  (window as unknown as { __cwCy?: cytoscape.Core }).__cwCy = cy;   // read-only handle for the live UI probes (Playwright DOM checks cannot see canvas drawings)
  // The pan and zoom are remembered for this project and Show mode, so a reload or a data refresh does not throw the human back to a fitted view.
  cy.on("pan zoom", () => {
    window.clearTimeout(savingTimer);
    savingTimer = window.setTimeout(() => { if (cy && viewportKnown && !cy.elements(":visible").empty()) { const p = cy.pan(); saveViewport(state.slug, viewKey, { zoom: cy.zoom(), x: p.x, y: p.y }); } }, 400);
  });
  // Dragging a work graph's box moves the whole graph; the move is remembered.
  cy.on("dragfree", "node", () => { if (cy) routeWires(cy); });
  cy.on("grabon", "node.graph, node.labsum", (ev) => { grabbedAt = { ...ev.target.position() }; });
  cy.on("dragfreeon", "node.graph, node.labsum", (ev) => {
    if (!grabbedAt) return;
    const key = ev.target.data("key") as string;
    const now = ev.target.position();
    const dx = now.x - grabbedAt.x, dy = now.y - grabbedAt.y;
    const moves = loadMoves();
    const old = moves[key] ?? { x: 0, y: 0 };
    moves[key] = { x: old.x + dx, y: old.y + dy };
    saveMoves(moves);
    // The graph's own move carries its nodes with it: their layout positions move by the same amount, so their own offsets stay what the human made them.
    if (ev.target.hasClass("graph")) arrangement.shiftBase(ev.target, dx, dy);
    grabbedAt = null;
    syncScroll();
  });
  // A node or decision dropped somewhere else is remembered, so a new layout (a Show mode change, a refresh) keeps it there.
  cy.on("dragfreeon", "node", (ev) => { if (!ev.target.hasClass("graph") && !ev.target.hasClass("labsum") && cy) { if (state.data) { tidyGraphs(cy, state.data); keepGraphsApart(cy); } arrangement.remember(cy); } });
  cy.on("pan zoom", () => { hovered = null; drawCard(); mirrorToOverlay(); });
  cy.on("zoom", () => { strokeLoops(cy!); if (overlay) strokeLoops(overlay); });
  cy.on("pan zoom resize", syncScroll);
  cy.on("pan zoom resize", () => { if (cy) drawGraphRects(cy, onGraphTap); });
  // Stacks bubble: dragging or panning hides it; it returns after the movement rests.
  // The Edge hover card: only an Edge between two work nodes of one graph.
  cy.on("mouseover", "edge", (ev) => { const a = ev.target.source(), b = ev.target.target(), g = a.data("hrGraph"); if (a.data("key") && b.data("key") && g && g === b.data("hrGraph") && !ev.target.hasClass("affects") && !ev.target.hasClass("implies") && !ev.target.hasClass("target")) { const m = ev.originalEvent as MouseEvent | undefined; edgeHover(String(g), String(a.data("key")), String(b.data("key")), { x: m?.clientX ?? 0, y: m?.clientY ?? 0 }); } });
  cy.on("mouseout", "edge", () => edgeLeave());
  cy.on("tapstart", press);
  cy.on("tapdrag", dragged);
  cy.on("pan zoom", dragged);
  cy.on("tapend", release);
  window.addEventListener("pointerup", release, true); // a release outside the diagram still ends the drag
  const view = document.getElementById("viewport")!;
  view.addEventListener("scroll", applyScroll);
  view.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    wheelZoom(e);
  }, { passive: false });
  cy.on("tap", "node", (ev) => {
    const t = ev.target;
    if (t.hasClass("graph") || t.hasClass("labsum")) onGraphTap(t.data("key"));
    else if (t.hasClass("decision")) onDecisionTap(t.data("refId"));
    else if (t.hasClass("ghost") || t.hasClass("embed") || t.hasClass("embed-box")) return;
    else if (t.data("embeds")) { onGraphTap(String(t.data("embeds"))); }
    else if (tapGuard?.(t)) return;
    else onTap(Number(t.data("refId") ?? t.id()));
  });
  return cy;
}

// ---------- moved work graphs (remembered per browser, per project) ----------
type Moves = Record<string, { x: number; y: number }>;
let grabbedAt: { x: number; y: number } | null = null;
// The saved drags are offsets from a layout. The layout changed on 2026-11-23 (loops side by side, three rows high), so drags saved against the old one would scramble it: the keys carry a LAYOUT VERSION and old ones are ignored.
export const LAYOUT_VERSION = "v3";
const movesKey = (): string => `cw-graph-moves-${LAYOUT_VERSION}:${state.slug}`;

function loadMoves(): Moves {
  try {
    const parsed = JSON.parse(localStorage.getItem(movesKey()) ?? "{}") as Moves;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveMoves(moves: Moves): void {
  try {
    localStorage.setItem(movesKey(), JSON.stringify(moves));
  } catch { /* the move holds until the next reload */ }
}

// The remembered arrangement is ONE rule for every draggable thing:
//   graph box (or a collapsed lab-graph box)  -> `cw-graph-moves:<project>`   offset from the graph's default slot, keyed by graph key
//   a node or decision inside a graph         -> `cw-node-moves:<project>`    offset from where the default layout put it (after the graph's own move), keyed by element id
// Both are applied after every layout, whatever the Show mode, so a re-layout never throws a hand-made arrangement away. "Default layout" and "Arrange graphs" forget them.
const nodeMovesKey = (): string => `cw-node-moves-${LAYOUT_VERSION}:${state.slug}`;
const arrangement = new Arrangement({
  load: () => { try { const parsed = JSON.parse(localStorage.getItem(nodeMovesKey()) ?? "{}") as Offsets; return parsed && typeof parsed === "object" ? parsed : {}; } catch { return {}; } },
  save: (o) => { try { localStorage.setItem(nodeMovesKey(), JSON.stringify(o)); } catch { /* the move holds until the next reload */ } },
});

export function arrangeGraphs(): void {
  try {
    localStorage.removeItem(movesKey());
    arrangement.forgetAll();
  } catch { /* nothing was remembered */ }
  lastPlacement = "";
  refit = true;
  rerender();
}

/** The loop boxes keep a visible border and label at any zoom: their stroke is drawn in graph units, so it is scaled up as the diagram is zoomed out (loopbox.ts). */
function strokeLoops(core: cytoscape.Core): void {
  const s = loopStroke(core.zoom());
  core.nodes(".loop").forEach((n) => { if (!n.hasClass("folded")) n.style({ "border-width": s.border, "font-size": s.font, "text-margin-y": -Math.round(s.font * 0.4) }); else n.style({ "border-width": s.border }); });
}

function wireHover(core: cytoscape.Core): void {
  onHoverChange((on) => { if (!on) { window.clearTimeout(cardHideTimer); hovered = null; drawCard(); } });   // Ctrl+H: the hover card goes at once
  core.on("mouseover", "node", (ev) => {
    if (!hoverEnabled()) return;
    const t = ev.target;
    if (t.hasClass("graph") || t.hasClass("decision")) return;
    window.clearTimeout(cardHideTimer);
    hovered = { id: Number(t.data("refId") ?? t.id()), x: ev.renderedPosition.x, y: ev.renderedPosition.y };
    document.getElementById("hovercard")!.scrollTop = 0;
    drawCard();
  });
  // The card stays while the pointer travels onto it: the hide waits a moment, and the card itself holds it open.
  core.on("mouseout", "node", () => scheduleCardHide());
  const card = document.getElementById("hovercard")!;
  card.addEventListener("mouseenter", () => window.clearTimeout(cardHideTimer));
  card.addEventListener("mouseleave", () => scheduleCardHide(120));
}
let cardHideTimer = 0;
function scheduleCardHide(ms = 450): void {
  window.clearTimeout(cardHideTimer);
  cardHideTimer = window.setTimeout(() => { hovered = null; drawCard(); }, ms);
}

function wheelZoom(e: WheelEvent): void {
  const rect = document.getElementById("viewport")!.getBoundingClientRect();
  // The wheel delta grows as the browser zooms out, so it is capped: one notch is the same small step at any size.
  const delta = Math.max(-WHEEL_CAP, Math.min(WHEEL_CAP, e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY));
  cy!.zoom({ level: cy!.zoom() * Math.exp(-delta * WHEEL_ZOOM_RATE), renderedPosition: { x: e.clientX - rect.left, y: e.clientY - rect.top } });
}

// ---------- chain layer: sharp vertices above the blurred work graph ----------
let overlay: cytoscape.Core | null = null;
let mirroring = false;

function ensureOverlay(): cytoscape.Core {
  if (overlay) return overlay;
  const host = document.getElementById("chain-overlay")!;
  const layer = cytoscape({ container: host, minZoom: MIN_ZOOM, maxZoom: 3, userZoomingEnabled: false, boxSelectionEnabled: false, autoungrabify: true, style: STYLE });
  overlay = layer;
  layer.on("tap", "node", (ev) => {
    const t = ev.target;
    if (t.hasClass("decision")) onDecisionTap(t.data("refId"));
    else onTap(Number(t.data("refId")));
  });
  wireHover(layer); wireWiringHover(layer);
  // Dragging the empty area of this layer moves the blurred graph with it.
  layer.on("pan", () => { if (!mirroring) ensure().pan(layer.pan()); });
  layer.on("tapstart", press);
  layer.on("tapdrag pan", dragged);
  layer.on("tapend", release);
  host.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.ctrlKey) wheelZoom(e);
    else document.getElementById("viewport")!.scrollBy({ left: e.deltaX, top: e.deltaY });
  }, { passive: false });
  return layer;
}

// The layer covers exactly the visible diagram, leaving the scrollbars free, and shows the same pan and zoom.
function mirrorToOverlay(): void {
  const host = document.getElementById("chain-overlay")!;
  if (!overlay || host.hidden || !cy) return;
  const view = document.getElementById("viewport")!;
  const width = `${view.clientWidth}px`;
  const height = `${view.clientHeight}px`;
  if (host.style.width !== width || host.style.height !== height) {
    host.style.width = width;
    host.style.height = height;
    overlay.resize();
  }
  mirroring = true;
  overlay.viewport({ zoom: cy.zoom(), pan: cy.pan() });
  mirroring = false;
}

// Fit the given elements, but keep the text large; when they do not all fit, start at their top-left and let the user pan.
function frame(target?: cytoscape.NodeCollection): void {
  const c = ensure();
  const eles: cytoscape.Collection = target && target.length > 0 ? (target as unknown as cytoscape.Collection) : c.elements(":visible");
  if (eles.length === 0) return;
  const readable = READABLE_ZOOM * textScale();
  const largest = MAX_FIT_ZOOM * textScale();
  c.fit(eles, MARGIN);
  if (c.zoom() > largest) {
    c.zoom(largest);
    c.center(eles);
  } else if (c.zoom() < readable) {
    c.zoom(readable);
    const bb = eles.boundingBox();
    c.pan({ x: MARGIN - bb.x1 * readable, y: MARGIN - bb.y1 * readable });
  }
  syncScroll();
}

// ---------- the diagram as a scroll view ----------
// The scrollbars and the canvas pan are two views of one position; these keep them equal without feeding back.
let settingScroll = false;
let settingPan = false;

function extent(c: cytoscape.Core) {
  const view = document.getElementById("viewport")!;
  const bb = c.elements(":visible").boundingBox();
  const z = c.zoom();
  const originX = MARGIN - bb.x1 * z;
  const originY = MARGIN - bb.y1 * z;
  return { view, originX, originY, width: bb.w * z + 2 * MARGIN, height: bb.h * z + 2 * MARGIN };
}

function syncScroll(): void {
  if (settingPan || !cy || cy.elements(":visible").empty()) return;
  const { view, originX, originY, width, height } = extent(cy);
  const spacer = document.getElementById("scroll-size")!;
  spacer.style.width = `${Math.ceil(width)}px`;
  spacer.style.height = `${Math.ceil(height)}px`;
  settingScroll = true;
  const pan = cy.pan();
  view.scrollLeft = width > view.clientWidth ? originX - pan.x : 0;
  view.scrollTop = height > view.clientHeight ? originY - pan.y : 0;
  // The scroll event fires after this function returns.
  requestAnimationFrame(() => { settingScroll = false; });
  mirrorToOverlay();
}

function applyScroll(): void {
  if (settingScroll || !cy || cy.elements(":visible").empty()) return;
  const { view, originX, originY, width, height } = extent(cy);
  const pan = cy.pan();
  settingPan = true;
  cy.pan({
    x: width > view.clientWidth ? originX - view.scrollLeft : pan.x,
    y: height > view.clientHeight ? originY - view.scrollTop : pan.y,
  });
  settingPan = false;
}

// For the browser test: the diagram's zoom level, and where a work graph's box is on screen.
const testHooks = window as unknown as { __cwZoom: () => number; __cwGraphBox: (key: string) => unknown };
(window as unknown as { __cwCy: () => cytoscape.Core | null }).__cwCy = () => cy;
testHooks.__cwZoom = () => cy?.zoom() ?? 0;
testHooks.__cwGraphBox = (key) => cy?.nodes(".graph").filter((n) => n.data("key") === key).renderedBoundingBox({ includeLabels: false }) ?? null;

export function zoomBy(factor: number): void {
  const c = ensure();
  c.zoom({ level: c.zoom() * factor, renderedPosition: { x: c.width() / 2, y: c.height() / 2 } });
}

export function fitAll(): void {
  frame();
}


function shownState(n: WorkNode): string {
  if (n.marks.some((m) => m.state === "rejected")) return "rejected";
  if (n.marks.some((m) => m.state === "paused")) return "paused";
  if (n.red.length > 0) return "blocked";
  return n.state;
}

function shortTitle(title: string): string {
  return title.length > TITLE_LIMIT ? `${title.slice(0, TITLE_LIMIT - 1)}…` : title;
}

function matchesFilter(n: WorkNode): boolean {
  const { tag, state: wanted } = state.filter;
  return (!tag || n.tags.includes(tag)) && (!wanted || n.state === wanted);
}

// The Original-idea audit layer (ideaaudit.ts) draws on this canvas after every render.
let afterRender: ((c: cytoscape.Core, d: Overview) => void) | null = null;
export function setCanvasHook(fn: (c: cytoscape.Core, d: Overview) => void): void { afterRender = fn; }
export function getCy(): cytoscape.Core { const c = ensure(); (window as unknown as { __cy?: cytoscape.Core }).__cy = c; return c; }
// A node that cites other graphs opens them on click instead of its pop-up (the audit layer decides).
let tapGuard: ((n: cytoscape.NodeSingular) => boolean) | null = null;
export function setTapGuard(fn: (n: cytoscape.NodeSingular) => boolean): void { tapGuard = fn; }
export const LAYOUT = { w: NODE_W, h: NODE_H, gx: GAP_X, gy: GAP_Y };

// ---------- loop bands ----------
// A three-level graph is drawn as stacked bands inside its box, Loop 1 on top, each with its description. Hovering a band offers to hide or show what is
// inside; hidden, the band shows its description and what is going on in it, and the wires of its nodes run from the band instead.
/** The loops the person folded, as "graph:loop". */
export const foldedBands = new Set<string>();
export const bandId = (graphId: number, loop: number): string => `loop-${graphId}-${loop}`;
export function toggleBand(graphKey: string, loop: number): void {
  const k = `${graphKey}:${loop}`;
  if (foldedBands.has(k)) foldedBands.delete(k); else foldedBands.add(k);
  rerender();
}
const loopOf = (n: WorkNode): number => n.loop ?? 1;
const FOLDED_W = 700;            // a hidden loop is a slim one-line band
const FOLDED_H = 120;
const LOOP_GAP_X = 170;          // the gap between two loops, side by side
const ROWS_MAX = 3;              // the fixed height of a graph: at most this many rows; a level with more nodes wraps into more columns

export function filterIsOn(): boolean {
  const f = state.filter;
  return Boolean(f.tag || f.state);
}

const decisionId = (id: number, graphId: number): string => `dec-${id}-${graphId}`;

/** The nodes of one graph in its loop boxes: the loops sit SIDE BY SIDE, Loop 1 on the left; inside a loop the dependency levels run left to right, and a level
 *  with more than ROWS_MAX nodes wraps into extra columns beside it instead of growing downward, so the graph is never taller than ROWS_MAX rows. Returns the next top. */
function placeBands(c: cytoscape.Core, d: Overview, g: Graph, members: WorkNode[], top0: number): number {
  const top = top0;
  // A Variant hangs from its Graph-node: it is placed one tab to the right and UNDER it, in the same column, so all Variants of a Graph-node read as belonging to it.
  const hostOf = (n: WorkNode): WorkNode | undefined => (n.variant ? members.find((x) => x.key === n.variant!.node && loopOf(x) === loopOf(n)) : undefined);
  const variantsOf = new Map<string, WorkNode[]>();
  for (const n of members) { const h = hostOf(n); if (h) variantsOf.set(h.key, [...(variantsOf.get(h.key) ?? []), n]); }
  const flow = members.filter((n) => !hostOf(n));
  const depth = chainDepths(flow.map((n) => n.key), d.edges);
  const byKey = new Map(members.map((n) => [n.key, n]));
  let left = 0, used = 0;
  for (const l of [...new Set(members.map(loopOf))].sort((a, b) => a - b)) {
    const inLoop = members.filter((n) => loopOf(n) === l);
    if (foldedBands.has(`${g.key}:${l}`)) { c.getElementById(bandId(g.id, l)).position({ x: left + FOLDED_W / 2, y: top + FOLDED_H / 2 }); left += FOLDED_W + LOOP_GAP_X; used = Math.max(used, FOLDED_H); continue; }
    const flowLoop = inLoop.filter((n) => !hostOf(n));
    // Empty levels are squeezed out so the loop is as small as its nodes allow.
    const rank = new Map([...new Set(flowLoop.map((n) => depth.get(n.key)!))].sort((a, b) => a - b).map((v, i) => [v, i] as const));
    const levels = new Map<number, string[]>();
    for (const n of flowLoop) { const lv = rank.get(depth.get(n.key)!)!; levels.set(lv, [...(levels.get(lv) ?? []), n.key]); }
    const inside = new Set(flowLoop.map((n) => n.key));
    const ordered = orderLevels(levels, d.edges.filter((e) => inside.has(e.src) && inside.has(e.dst)).map((e) => [e.src, e.dst] as [string, string]));
    let cursor = left, rows = 0;
    for (const [, keys] of [...ordered].sort((a, b) => a[0] - b[0])) {
      const items: { n: WorkNode; variant: boolean }[] = [];
      for (const k of keys) { items.push({ n: byKey.get(k)!, variant: false }); for (const v of variantsOf.get(k) ?? []) if (loopOf(v) === l) items.push({ n: v, variant: true }); }
      for (const chunk of chunkRows(items.length, ROWS_MAX)) {
        const slice = items.slice(chunk.from, chunk.to), tab = slice.some((x) => x.variant) ? INDENT : 0;
        slice.forEach((x, r) => c.getElementById(String(x.n.id)).position({ x: cursor + (x.variant ? INDENT : 0), y: top + r * (NODE_H + GAP_Y) }));
        rows = Math.max(rows, slice.length); cursor += NODE_W + tab + GAP_X;
      }
    }
    left = cursor - GAP_X + LOOP_GAP_X;
    used = Math.max(used, rows * (NODE_H + GAP_Y) - GAP_Y);
  }
  return top + used + GRAPH_GAP;
}

/**
 * Every wire points the natural way and keeps clear of the Work nodes of its own graph. The plain line when it is clear; else the gentlest curve that clears
 * every node (it bends to the side with room); else, as a last resort, a right-angle route with rounded corners that leaves and enters the sides facing the
 * other node. Wires sharing a gutter take separate lanes.
 */
function routeWires(c: cytoscape.Core): void {
  const graphOfNode = (n: cytoscape.NodeSingular): string => n.ancestors(".graph").first().id();
  const boxOf = (n: cytoscape.NodeSingular): Box => ({ id: n.id(), x: n.position("x"), y: n.position("y"), w: n.width() + 2 * SHAPE_BUFFER, h: n.height() + 2 * SHAPE_BUFFER });   // libavoid's "shape buffer distance": a wire keeps clear of a node by this margin
  const obstacles = new Map<string, Box[]>();
  const rk = inWorkKey();
  const inWork = (e: cytoscape.EdgeSingular | cytoscape.SingularElementArgument): boolean => e.hasClass("climb") && isInWorkWire({ src: String(e.data("srcKey")), dst: String(e.data("dstKey")) }, rk);
  routedFor = rk;
  const climbLane = laneOfClimbs(c.edges(".climb").toArray().filter((e) => inWork(e)).map((e) => ({ id: e.id(), target: e.target().id(), source: e.source().id() })));
  c.edges(".wire").forEach((e) => {
    const s = e.source(), t = e.target();
    e.removeStyle("curve-style segment-distances segment-weights segment-radii control-point-distances control-point-weights edge-distances");
    if (s.hasClass("off") || t.hasClass("off")) return;
    const gid = graphOfNode(s);
    if (!obstacles.has(gid)) obstacles.set(gid, c.nodes().filter((n) => !n.hasClass("graph") && !n.hasClass("decision") && n.isChildless() && graphOfNode(n) === gid).map(boxOf));
    const obs = obstacles.get(gid)!, sb = boxOf(s), tb = boxOf(t);
    if (e.hasClass("climb") && !inWork(e)) return;   // a wiring of the hover view is drawn plain: everything else is faded then, so collisions do not matter
    if (e.hasClass("climb")) {   // the in-working node's wirings never cross a Work node: they take the obstacle-avoiding right-angle route, in their own lane so climbs into one target run side by side, not over each other
      const lane = climbLane.get(e.id()) ?? 0, route = routeOrthogonal(obs, sb, tb, lane), seg = route && route.length >= 2 ? toSegments(s.position(), t.position(), route) : null;
      if (seg) { e.style({ "curve-style": "round-segments", "edge-distances": "node-position", "segment-distances": seg.distances, "segment-weights": seg.weights, "segment-radii": seg.distances.map(() => 14) }); return; }
    }
    const bend = curveClear(obs, sb, tb);
    if (bend === 0) return;                                  // the plain line is clear
    if (bend !== null) { e.style({ "curve-style": "unbundled-bezier", "edge-distances": "node-position", "control-point-distances": [bend], "control-point-weights": [0.5] }); return; }
    let lane = 0;
    for (const ch of e.id()) lane = (lane * 31 + ch.charCodeAt(0)) % 4;
    const route = routeOrthogonal(obs, sb, tb, lane);
    const seg = route && route.length >= 2 ? toSegments(s.position(), t.position(), route) : null;
    if (seg) e.style({ "curve-style": "round-segments", "edge-distances": "node-position", "segment-distances": seg.distances, "segment-weights": seg.weights, "segment-radii": seg.distances.map(() => 18) });
  });
}

/** The hover option "Default layout": forget this graph's drags and pack it into its default, smallest layout. */
export function resetLayout(graphKey: string): void {
  const moves = loadMoves();
  delete moves[graphKey];
  saveMoves(moves);
  cy?.nodes().filter((x) => (x.hasClass("graph") || x.hasClass("labsum")) && x.data("key") === graphKey).forEach((box) => arrangement.forget(box.hasClass("graph") ? box : cy!.getElementById(`graph-${String(box.id()).replace("labsum-", "")}`)));
  lastPlacement = "";
  refit = true;
  rerender();
}

// The diagram shows the graphs the left panel lists, in the same order. Inside one, work flows left to right by dependency depth.
function placeGraphs(c: cytoscape.Core, d: Overview, graphs: Graph[]): void {
  const moves = loadMoves();
  let top = 0;
  for (const g of graphs) {
    const members = d.nodes.filter((n) => n.graph === g.key);
    if (members.length === 0) continue;
    if (reducedLab(d, g.key)) {
      const mv = moves[g.key];
      c.getElementById(`labsum-${g.id}`).position({ x: mv?.x ?? 0, y: top + (mv?.y ?? 0) });
      top += NODE_H + GRAPH_GAP;
      if (mv) c.getElementById(`graph-${g.id}`).children().forEach((child) => { const p = child.position(); child.position({ x: p.x + mv.x, y: p.y + mv.y }); });
      continue;
    }
    // Decisions sit in their own band above the steps they point to.
    const decisions = decisionsOfGraph(d, g.key);
    const decisionDepth = chainDepths(decisions.map((x) => x.key), d.decisionLinks);
    const decisionRow = new Map<number, number>();
    let decisionRows = 0;
    for (const x of decisions) {
      const level = decisionDepth.get(x.key)!;
      const row = decisionRow.get(level) ?? 0;
      decisionRow.set(level, row + 1);
      decisionRows = Math.max(decisionRows, row + 1);
      c.getElementById(decisionId(x.id, g.id)).position({ x: level * (NODE_W + GAP_X), y: top + row * (NODE_H + GAP_Y) });
    }
    if (decisionRows > 0) top += decisionRows * (NODE_H + GAP_Y) + DECISION_BAND_GAP;
    top = placeBands(c, d, g, members, top);
    const move = moves[g.key];
    if (move) c.getElementById(`graph-${g.id}`).descendants().filter((x) => x.isChildless()).forEach((x) => { const p = x.position(); x.position({ x: p.x + move.x, y: p.y + move.y }); });
  }
  arrangement.apply(c);
  tidyGraphs(c, d);
  keepGraphsApart(c);
}

/** Graphs never touch each other on the canvas: after the layout, the remembered drags and the packing, any two graph boxes that overlap or come closer than GRAPH_SPACE are pushed apart (the later graph moves, down or right). */
/** Which wirings are drawn: the quiet rule. */
let wireHoverKey: string | null = null;
/** The most recently in-working Work node (its wirings are the ones always drawn and routed). */
function inWorkKey(): string | null { const d = state.data; return d ? recentWorkNode(d.nodes.map((n) => ({ key: n.key, state: n.state, last_activity: n.last_activity }))) : null; }
let routedFor: string | null = null;   // the in-working node the wires were last routed for
export function refreshWires(): void {
  const d = state.data; if (!d) return;
  const recent = inWorkKey();
  if (cy && recent !== routedFor) routeWires(cy);   // another node became the in-working one: its wirings are routed around boxes, the old one's go plain
  const hoverOn = wiringHoverOn();   // Ctrl+L: only the 1 s hover effect is switched; it does not depend on Ctrl+H (which only hides the node cards and graph options)
  const near = wireHoverKey !== null && hoverOn ? neighbourKeys(d.edges, wireHoverKey) : null;   // the hovered node and the nodes it is wired to stay lit; everything else fades, as in the Chain of decisions
  const apply = (core: cytoscape.Core | null): void => {
    if (!core) return;
    // Only the WIRINGS (edges that cross from one loop to another) are ever hidden; the edges inside a loop stay drawn (they only fade with their nodes while a node's wirings are shown).
    core.edges(".wire").forEach((e) => {
      const s = String(e.data("srcKey")), t = String(e.data("dstKey"));
      e.toggleClass("quiet", e.hasClass("climb") && !wireShown({ src: s, dst: t }, recent, wireHoverKey, hoverOn));
      e.toggleClass("hfade", near !== null && !(near.has(s) && near.has(t) && (s === wireHoverKey || t === wireHoverKey)));
    });
    const sends = new Set<string>(), gets = new Set<string>();   // which nodes carry a loop climb, and in which direction (the ring stays whether the climb is shown or quiet)
    core.edges(".climb").forEach((e) => { sends.add(String(e.data("srcKey"))); gets.add(String(e.data("dstKey"))); });
    core.nodes().filter((n) => n.isChildless() && !n.hasClass("graph") && !n.hasClass("loop") && typeof n.data("key") === "string").forEach((n) => {
      const k = String(n.data("key")), o = sends.has(k), i = gets.has(k);
      n.toggleClass("wire-out", o && !i); n.toggleClass("wire-in", i && !o); n.toggleClass("wire-both", o && i);
      n.toggleClass("hfade", near !== null && !near.has(k));
    });
  };
  apply(cy); apply(overlay);
}
let wireHoverTimer = 0;
function wireWiringHover(core: cytoscape.Core): void {
  // The effect starts only after the pointer has RESTED on the node for WIRE_HOVER_MS (1 s); leaving the node first cancels it, and leaving afterwards fades it out smoothly.
  core.on("mouseover", "node", (ev) => {
    const k = ev.target.data("key"); if (typeof k !== "string" || ev.target.hasClass("graph") || ev.target.hasClass("loop")) return;
    window.clearTimeout(wireHoverTimer);
    wireHoverTimer = window.setTimeout(() => { wireHoverKey = k; refreshWires(); }, WIRE_HOVER_MS);
  });
  core.on("mouseout", "node", () => { window.clearTimeout(wireHoverTimer); if (wireHoverKey !== null) { wireHoverKey = null; refreshWires(); } });
}

/** The depth rule and the overlap rule inside each graph. Run after every layout and every drag; a drag that breaks the rule is put right.
 *  Depth is the chain depth over the graph's wires. Method: clamp deeper nodes right (clampDepthOrder), then remove overlaps by the smallest push down or right (the displacement-minimizing idea of VPSC overlap removal,
 *  Dwyer, Marriott and Stuckey, 2005), repeated until both hold. */
export function tidyGraphs(c: cytoscape.Core, d: Overview): void {
  for (const g of d.graphs) {
    const members = d.nodes.filter((n) => n.graph === g.key);
    if (members.length < 2 || reducedLab(d, g.key)) continue;
    const depth = chainDepths(members.map((n) => n.key), d.edges);
    const els = members.map((n) => ({ n, el: c.getElementById(String(n.id)) })).filter((x) => x.el.nonempty() && x.el.visible());
    if (els.length < 2) continue;
    const decs = decisionsOfGraph(d, g.key).map((x) => c.getElementById(decisionId(x.id, g.id))).filter((x) => x.nonempty() && x.visible());
    for (let pass = 0; pass < 4; pass++) {
      const moved = clampDepthOrder(els.map((x) => ({ id: String(x.n.id), x: x.el.position("x"), depth: depth.get(x.n.key) ?? 0 })));
      for (const [id, nx] of moved) c.getElementById(id).position("x", nx);
      const all = [...els.map((x) => x.el), ...decs].sort((a, b) => a.position("x") - b.position("x") || a.position("y") - b.position("y"));
      const rects = all.map((e) => ({ id: e.id(), x1: e.position("x") - e.width() / 2, y1: e.position("y") - e.height() / 2, x2: e.position("x") + e.width() / 2, y2: e.position("y") + e.height() / 2 }));
      const shifts = separateBoxes(rects, NODE_SPACE);
      for (const [id, s] of shifts) { const e = c.getElementById(id); e.position({ x: e.position("x") + s.dx, y: e.position("y") + s.dy }); }
      if (moved.size === 0 && shifts.size === 0) break;
    }
  }
}

function keepGraphsApart(c: cytoscape.Core): void {
  const boxes = c.nodes(".graph, .labsum").filter((n) => !n.hasClass("off") && n.visible());
  const rects = boxes.map((n) => { const b = n.boundingBox({ includeLabels: true, includeOverlays: false }); return { id: n.id(), x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 }; });
  const shifts = separateBoxes(rects, GRAPH_SPACE);
  for (const [id, sh] of shifts) {
    const box = c.getElementById(id);
    const targets = box.isChildless() ? box : box.descendants().filter((x) => x.isChildless());
    targets.forEach((x) => { const p = x.position(); x.position({ x: p.x + sh.dx, y: p.y + sh.dy }); });
  }
}

/** The key a remembered pan and zoom is stored under: the Show mode AND the sheet, because each sheet lays out different graphs (live defect 2026-11-18: a new sheet opened on empty canvas, framed by the pan and zoom saved for the same Show mode on another sheet). */
let viewKey = "";

export function renderCanvas(d: Overview): void {
  const c = ensure();
  viewKey = `${listFilter.view}@${currentSheet(d)?.key ?? ""}`;
  if (d.id !== lastSlug) {
    c.elements().remove();
    lastSlug = d.id;
    lastPlacement = "";
  }
  const idOf = new Map(d.nodes.map((n) => [n.key, String(n.id)]));
  const wanted = new Set<string>();
  const parentOf = new Map(d.graphs.map((g) => [g.key, `graph-${g.id}`]));
  const graphOf = new Map(d.graphs.map((g) => [g.key, g]));
  const isFolded = (n: WorkNode): boolean => { const g = graphOf.get(n.graph); return !!g && foldedBands.has(`${g.key}:${loopOf(n)}`); };
  const holder = (n: WorkNode): string => { const g = graphOf.get(n.graph); return g ? bandId(g.id, loopOf(n)) : parentOf.get(n.graph)!; };
  const chain = state.tab === "chains" && state.selectedChain ? allChains(d).find((x) => x.id === state.selectedChain) : undefined;
  const shown = chain ? d.graphs.filter((g) => g.key === chain.graphs[0]) : state.tab === "chains" ? [] : state.selectedGraph ? d.graphs.filter((g) => g.key === state.selectedGraph) : listGraphs(d).rows;
  const shownKeys = new Set(shown.map((g) => g.key));
  c.batch(() => {
    for (const g of d.graphs) {
      if (!d.nodes.some((n) => n.graph === g.key)) continue;
      const id = parentOf.get(g.key)!;
      wanted.add(id);
      const icon = g.lab_kind ? { original_idea: "💡 ", idea_implementation: "🛠 ", experiment: "🧪 " }[g.lab_kind] : "";
      const pr = d.peers?.find((x) => x.graph === g.key);
      const dot = pr ? ({ working: "▶", reviewing: "◔", idle: "…", attention: "⚠", finished: "✔" } as Record<string, string>)[pr.status] ?? "" : "";
      const label = `${icon}${g.rank === null ? g.title : `${g.rank}. ${g.title}`}${pr ? `\n${dot} ${pr.peer} · ${pr.status}` : ""}`;
      const box = c.getElementById(id);
      const boxData = { id, key: g.key, label };
      if (box.empty()) c.add({ group: "nodes", data: boxData, classes: `graph${g.lab_kind ? ` kind-${g.lab_kind}` : ""}`, selectable: false });
      else { box.data(boxData); box.removeClass("kind-original_idea kind-idea_implementation kind-experiment"); if (g.lab_kind) box.addClass(`kind-${g.lab_kind}`); }
      c.getElementById(id).toggleClass("off", !shownKeys.has(g.key));
    }
    // The loops of a three-level graph: stacked bands inside the graph box, Loop 1 on top.
    for (const g of d.graphs) {
      if (!d.nodes.some((n) => n.graph === g.key) || reducedLab(d, g.key)) continue;
      const here = d.nodes.filter((n) => n.graph === g.key);
      for (const l of [...new Set(here.map(loopOf))].sort((a, b) => a - b)) {
        const inLoop = here.filter((n) => loopOf(n) === l), id = bandId(g.id, l), folded = foldedBands.has(`${g.key}:${l}`);
        const desc = g.loops?.find((x) => x.loop === l)?.description ?? "";
        const pct = Math.round(inLoop.reduce((sum, n) => sum + n.percent, 0) / inLoop.length);
        const label = loopLabel({ loop: l, description: desc, nodes: inLoop.length, percent: pct, active: inLoop.filter((n) => n.state === "active").length, blocked: inLoop.filter((n) => n.state === "blocked" || n.red.length > 0).length, folded });
        wanted.add(id);
        const data = { id, parent: parentOf.get(g.key), graph: g.key, loop: l, label };
        let band = c.getElementById(id);
        if (band.empty()) band = c.add({ group: "nodes", data, classes: "loop", selectable: false });
        else band.data(data);
        band.removeClass("folded loop-1 loop-2 loop-3 loop-4");
        band.addClass(`loop-${l}`);
        if (folded) band.addClass("folded");
        band.toggleClass("off", !shownKeys.has(g.key) || !inLoop.some((n) => visibleNode(d, n)));
      }
    }
    for (const n of d.nodes) {
      if (isFolded(n)) continue;                      // a hidden loop shows no nodes
      const id = String(n.id);
      wanted.add(id);
      const label = shownState(n);
      const data = { id, key: n.key, parent: holder(n), label: n.embeds ? `⧉ ${shortTitle(n.title)}\n${(graphOf.get(n.embeds)?.description || "no description yet").slice(0, 90)}` : `${n.recovery ? "RECOVERY · " : ""}${n.lab_node_kind === "experiment" ? "◆ " : ""}${n.variant ? "◈ " : ""}${graphOf.get(n.graph)?.lab_kind === "original_idea" ? "💡 " : ""}${n.conclusion ? `${({ warning: "\u26a0", suspicious: "\u2753", verified: "\u2714" } as Record<string, string>)[n.conclusion]} ` : ""}${n.ref_count ? `📖${n.ref_count} ` : ""}${n.sub_count ? `⧉${n.sub_count} ` : ""}${shortTitle(n.title)}\n${n.percent}% · ${label}`, color: n.recovery ? RECOVERY_BORDER : BORDER[label] ?? BORDER.pending, sub: n.sub_count ?? 0, embeds: n.embeds ?? "", hrTitle: n.title, hrState: label, hrGraph: n.graph };
      let node = c.getElementById(id);
      if (node.empty()) {
        node = c.add({ group: "nodes", data });
      } else {
        node.data(data);
        if (node.parent().first().id() !== data.parent) node.move({ parent: data.parent });   // its loop changed
      }
      // The node fills from the left with its percentage.
      const tint = n.recovery ? RECOVERY_TINT : TINT[label] ?? TINT.pending!;
      node.style({
        "background-fill": "linear-gradient",
        "background-gradient-direction": "to-right",
        "background-gradient-stop-colors": `${tint} ${tint} ${UNFILLED} ${UNFILLED}`,
        "background-gradient-stop-positions": `0% ${n.percent}% ${n.percent}% 100%`,
      });
      node.removeClass("t-experiment t-graphnode t-variant t-idea t-recovery");
      const type = n.variant ? "variant" : n.embeds ? "graphnode" : n.recovery ? "recovery" : n.lab_node_kind === "experiment" ? "experiment" : graphOf.get(n.graph)?.lab_kind === "original_idea" ? "idea" : "";
      if (type) node.addClass(`t-${type}`);
      node.toggleClass("mark-paused", label === "paused");
      node.toggleClass("mark-rejected", label === "rejected");
      node.toggleClass("off", !shownKeys.has(n.graph) || !visibleNode(d, n));
      const lit = state.light?.keys.has(n.key) ?? false;
      node.toggleClass("lit", lit);
      node.toggleClass("dim", !matchesFilter(n) || (state.light !== null && !lit));
    }
    // A Laboratory graph in a Recovery or Build plan mode is one reduced box that opens its own mode when clicked.
    for (const g of d.graphs) {
      if (!g.lab_kind || !reducedLab(d, g.key) || !d.nodes.some((n) => n.graph === g.key)) continue;
      const id = `labsum-${g.id}`;
      wanted.add(id);
      const data = { id, key: g.key, parent: parentOf.get(g.key), label: `${KIND_LABEL[g.lab_kind]}\n${g.node_count} nodes · ${g.percent}%\nclick to open` };
      let box = c.getElementById(id);
      if (box.empty()) box = c.add({ group: "nodes", data, classes: "labsum" });
      else box.data(data);
      box.toggleClass("off", !shownKeys.has(g.key));
    }
    for (const g of d.graphs) {
      const parent = parentOf.get(g.key)!;
      if (!wanted.has(parent)) continue;
      const decisions = decisionsOfGraph(d, g.key);
      const here = new Set(d.nodes.filter((n) => n.graph === g.key).map((n) => n.key));
      for (const x of decisions) {
        const id = decisionId(x.id, g.id);
        wanted.add(id);
        const data = { id, parent, refId: x.id, label: `Decision: ${shortTitle(x.text)}\n${x.state}`, color: DECISION_BORDER[x.state] ?? BORDER.pending, hrText: x.text, hrState: x.state };
        let box = c.getElementById(id);
        if (box.empty()) box = c.add({ group: "nodes", data, classes: "decision" });
        else box.data(data);
        box.toggleClass("mark-paused", x.state === "paused");
        box.toggleClass("mark-rejected", x.state === "rejected");
        box.toggleClass("off", !shownKeys.has(g.key) || reducedLab(d, g.key));
        const lit = state.light?.keys.has(`decision:${x.key}`) ?? false;
        box.toggleClass("lit", lit);
        box.toggleClass("dim", state.light !== null && !lit);
        for (const k of x.scope) {
          const target = idOf.get(k);
          if (!here.has(k) || !target) continue;
          const edgeId = `${id}>${target}`;
          wanted.add(edgeId);
          if (c.getElementById(edgeId).empty()) c.add({ group: "edges", data: { id: edgeId, source: id, target }, classes: "affects" });
        }
      }
      const byKey = new Map(decisions.map((x) => [x.key, x]));
      for (const l of d.decisionLinks) {
        const a = byKey.get(l.src);
        const b = byKey.get(l.dst);
        if (!a || !b) continue;
        const edgeId = `${decisionId(a.id, g.id)}>${decisionId(b.id, g.id)}`;
        wanted.add(edgeId);
        if (c.getElementById(edgeId).empty()) c.add({ group: "edges", data: { id: edgeId, source: decisionId(a.id, g.id), target: decisionId(b.id, g.id) }, classes: "implies" });
      }
    }
    // A recovery pointer. Inside one graph it is a dashed cyan edge between the two nodes. Across graphs it is NEVER a node-to-node line:
    // the two graph boxes are linked once, with the number of pointers in between, and the nodes stay where they are.
    const boxOf = (key: string): string | null => { const g = d.graphs.find((x) => x.key === key); if (!g) return null; const id = reducedLab(d, key) ? `labsum-${g.id}` : `graph-${g.id}`; return wanted.has(id) || !c.getElementById(id).empty() ? id : null; };
    const between = new Map<string, { source: string; target: string; n: number }>();
    for (const t of d.targets) {
      const a = d.nodes.find((n) => n.key === t.src), b = d.nodes.find((n) => n.key === t.dst);
      if (!a || !b || listFilter.view === "plan" || !visibleNode(d, a) || !visibleNode(d, b)) continue;
      if (a.graph === b.graph) {
        const source = String(a.id), target = String(b.id), id = `tgt-${source}>${target}`;
        wanted.add(id);
        if (c.getElementById(id).empty()) c.add({ group: "edges", data: { id, source, target }, classes: "target" });
        continue;
      }
      const source = boxOf(a.graph), target = boxOf(b.graph);
      if (!source || !target) continue;
      const key = `${source}>${target}`, row = between.get(key) ?? { source, target, n: 0 };
      row.n += 1; between.set(key, row);
    }
    for (const [key, row] of between) {
      const id = `gtgt-${key}`, data = { id, source: row.source, target: row.target, label: row.n === 1 ? "recovery pointer" : `${row.n} recovery pointers` };
      wanted.add(id);
      const edge = c.getElementById(id);
      if (edge.empty()) c.add({ group: "edges", data, classes: "target gtarget" }); else edge.data(data);
    }
    for (const e of d.edges) {
      const source = idOf.get(e.src);
      const target = idOf.get(e.dst);
      if (!source || !target) continue;
      const from = d.nodes.find((n) => n.key === e.src), to = d.nodes.find((n) => n.key === e.dst);
      if (!from || !to || !visibleNode(d, from) || !visibleNode(d, to)) continue;
      // A wire of a hidden loop runs from the loop's band; a wire inside one hidden loop is not drawn.
      const g0 = graphOf.get(from.graph);
      const sId = isFolded(from) ? bandId(g0!.id, loopOf(from)) : source, tId = isFolded(to) ? bandId(g0!.id, loopOf(to)) : target;
      if (sId === tId) continue;
      const climbs = !!g0 && loopOf(from) < loopOf(to);
      const id = `${sId}>${tId}`;
      wanted.add(id);
      const reps = (d.edgeReports ?? []).filter((r) => r.src === e.src && r.dst === e.dst);
      const label = climbs ? climbLabel(e.reason) : reps.map((r) => r.text).join("\n");
      if (c.getElementById(id).empty()) c.add({ group: "edges", data: { id, source: sId, target: tId, label, srcKey: e.src, dstKey: e.dst } });
      const ed = c.getElementById(id);
      ed.data("label", label); ed.data({ srcKey: e.src, dstKey: e.dst });
      ed.removeClass("rep-ok rep-bad");
      if (reps.length) ed.addClass(reps.every((r) => r.pass) ? "rep-ok" : "rep-bad");
      ed.toggleClass("to-variant", !!to.variant);
      ed.toggleClass("climb", climbs);
      ed.toggleClass("skip", climbs && loopOf(to) - loopOf(from) >= 2);
      ed.addClass("wire");
    }
    // Links between whole graphs: an edge between the two graph boxes, drawn when both boxes are on the canvas.
    for (const l of d.graphLinks ?? []) {
      const a = d.graphs.find((g) => g.key === l.src), b = d.graphs.find((g) => g.key === l.dst);
      if (!a || !b || !shownKeys.has(a.key) || !shownKeys.has(b.key) || !wanted.has(`graph-${a.id}`) || !wanted.has(`graph-${b.id}`)) continue;
      if (listFilter.view !== "links") continue;                // Linked Graphs are drawn only in their own view mode
      const id = `glink-${a.id}>${b.id}`;
      wanted.add(id);
      const data = { id, source: `graph-${a.id}`, target: `graph-${b.id}`, label: l.note };
      const edge = c.getElementById(id);
      if (edge.empty()) c.add({ group: "edges", data, classes: "glink" }); else edge.data(data);
    }
    c.elements().filter((x) => !wanted.has(x.id())).remove();
    c.edges().forEach((edge) => {
      edge.toggleClass("dim", state.light !== null && !(edge.source().hasClass("lit") && edge.target().hasClass("lit")));
    });
  });
  // Rearrange only when the structure or the priority changed, so a live update never moves what the user dragged.
  const placement = JSON.stringify([listFilter.view, shown.map((g) => g.key), d.nodes.map((n) => [n.key, n.loop ?? 1, n.embeds ?? ""]), [...foldedBands], d.edges, d.decisions.map((x) => [x.key, x.state === "superseded", x.scope]), d.decisionLinks]);
  const replaced = placement !== lastPlacement;
  if (replaced) {
    lastPlacement = placement;
    placeGraphs(c, d, shown);
  }
  const chainChanged = drawChain(c, d, chain);
  // Frame the canvas when the human asked for a new layout, opened a chain, or switched project or Show mode (restoring that mode's remembered view). A structure change in the SAME mode keeps their pan and zoom.
  const mode = `${state.slug}|${viewKey}`;
  if (chain) { if (replaced || chainChanged) frame(chainVertices(c, d, chain)); }
  else if (mode !== lastViewMode || !viewportKnown || refit) {
    const saved = refit ? null : loadViewport(state.slug, viewKey);
    if (saved && !c.elements(":visible").empty()) {
      c.zoom(saved.zoom); c.pan({ x: saved.x, y: saved.y });
      // A remembered view that shows none of the drawn nodes is stale (graphs moved, a sheet changed): frame everything instead of an empty canvas.
      if (!framesAnything(c.nodes(":visible").map((n) => n.renderedBoundingBox()), c.width(), c.height())) frame();
      syncScroll();
    } else if (replaced || chainChanged || !viewportKnown) frame();
    viewportKnown = !c.elements(":visible").empty();
    refit = false;
  }
  lastViewMode = mode;
  routeWires(c);
  mirrorToOverlay();
  drawGraphRects(c, onGraphTap); strokeLoops(c); refreshWires();
  const empty = document.getElementById("empty")!;
  const hint = state.tab === "chains" && !chain;
  empty.textContent = hint ? "Pick a chain on the left to see it here." : "No work has been reported yet.";
  empty.hidden = !hint && d.nodes.length > 0;
  drawCard();
  renderFocusBar();
  afterRender?.(c, d);
}

// Where each chain vertex sits in the work graph. A chain lies within one graph, which holds a copy of each of its decisions.
function vertexIds(d: Overview, chain: Chain): string[] {
  const graph = d.graphs.find((g) => g.key === chain.graphs[0]);
  return chain.vertices.map((v) => (v.kind === "decision" ? decisionId(v.id, graph?.id ?? 0) : String(v.id)));
}

function chainVertices(c: cytoscape.Core, d: Overview, chain: Chain): cytoscape.NodeCollection {
  const ids = new Set(vertexIds(d, chain));
  return c.nodes().filter((n) => ids.has(n.id()));
}

// Blurs the work graph and redraws the chain, in its real positions, on the clear layer above.
function drawChain(c: cytoscape.Core, d: Overview, chain: Chain | undefined): boolean {
  const ids = chain ? vertexIds(d, chain) : [];
  const positions = ids.map((id) => c.getElementById(id).position());
  const signature = chain ? JSON.stringify([chain.vertices, positions, chain.vertices.map((v) => d.nodes.find((n) => n.id === v.id && v.kind === "node")?.red.length ?? 0)]) : "";
  if (signature === lastChain) return false;
  lastChain = signature;
  const host = document.getElementById("chain-overlay")!;
  host.hidden = !chain;
  document.getElementById("canvas")!.classList.toggle("blurred", Boolean(chain));
  if (!chain) {
    overlay?.elements().remove();
    return true;
  }
  const layer = ensureOverlay();
  layer.elements().remove();
  chain.vertices.forEach((v, i) => {
    const id = ids[i]!;
    const decision = v.kind === "decision";
    const node = decision ? undefined : d.nodes.find((n) => n.id === v.id);
    const label = node ? shownState(node) : v.state;
    const border = decision ? DECISION_BORDER[v.state] ?? BORDER.pending : BORDER[label] ?? BORDER.pending;
    const text = decision ? `Decision: ${shortTitle(v.title)}\n${v.state}` : `${shortTitle(v.title)}\n${v.percent}% · ${label}`;
    const added = layer.add({ group: "nodes", data: { id, refId: v.id, label: text, color: border }, classes: decision ? "decision" : "", position: { ...positions[i]! } });
    if (!decision) {
      const tint = TINT[label] ?? TINT.pending!;
      added.style({
        "background-fill": "linear-gradient",
        "background-gradient-direction": "to-right",
        "background-gradient-stop-colors": `${tint} ${tint} ${UNFILLED} ${UNFILLED}`,
        "background-gradient-stop-positions": `0% ${v.percent}% ${v.percent}% 100%`,
      });
    }
    added.toggleClass("mark-paused", label === "paused");
    added.toggleClass("mark-rejected", label === "rejected");
    if (i > 0) layer.add({ group: "edges", data: { id: `chain-edge-${i}`, source: ids[i - 1]!, target: id }, classes: v.link === "then" ? "" : v.link });
  });
  return true;
}

// The attempts of the node under the pointer. Redrawn on every data update, so new notes appear while hovering.
function drawCard(): void {
  const card = document.getElementById("hovercard")!;
  const node = hovered ? state.data?.nodes.find((n) => n.id === hovered!.id) : undefined;
  if (!hovered || !node) { card.hidden = true; return; }
  card.style.setProperty("--nc", STATE_COLOR[node.state] ?? "var(--pending)");
  const keepScroll = card.scrollTop;
  card.replaceChildren(...nodeCardChildren(node));
  card.hidden = false;
  card.scrollTop = keepScroll;
  const stage = document.getElementById("stage")!;
  const gap = 10;
  const left = Math.max(gap, Math.min(hovered.x + gap, stage.clientWidth - card.offsetWidth - gap));
  const top = Math.max(gap, Math.min(hovered.y + gap, stage.clientHeight - card.offsetHeight - gap));
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function renderFocusBar(): void {
  const host = document.getElementById("focusbar")!;
  const text = [state.light?.label, filterIsOn() ? "Filter on" : ""].filter(Boolean).join(" · ");
  host.hidden = !text;
  if (text) host.replaceChildren(el("span", {}, text), el("button", { type: "button", onclick: clearFocus }, "Clear"));
}

// Close the pop-up, and show only these nodes brightly on the canvas.
export function lightUp(keys: string[], label: string): void {
  state.light = { keys: new Set(keys), label };
  state.selectedGraph = null;
  closePopup();
  if (!state.data) return;
  rerender();
  frame(ensure().nodes(".lit"));
}

export function clearFocus(): void {
  state.light = null;
  state.filter = { tag: "", state: "" };
  if (state.data) renderCanvas(state.data);
  frame();
}

export function selectOnCanvas(id: number): void {
  const c = ensure();
  c.nodes().unselect();
  c.getElementById(String(id)).select();
}

let foundTimer = 0;
/** Find: select the Work node (or frame the boxes of some graphs) and mark it in yellow for a moment, so the eye lands on it. */
export function focusOnCanvas(target: { nodeId?: number; graphKeys?: string[] }): void {
  const c = ensure();
  c.nodes().unselect();
  let eles = c.collection();
  if (target.nodeId !== undefined) { const n = c.getElementById(String(target.nodeId)); if (n.nonempty()) { n.select(); eles = n; } }
  if (eles.empty() && target.graphKeys && state.data) {
    for (const k of target.graphKeys) { const g = state.data.graphs.find((x) => x.key === k); if (g) eles = eles.union(c.getElementById(`graph-${g.id}`)); }
  }
  if (eles.empty()) return;
  c.nodes().removeClass("found");                        // a second Find must not inherit the first one's timer
  eles.addClass("found");
  window.clearTimeout(foundTimer);
  foundTimer = window.setTimeout(() => c.nodes().removeClass("found"), 3000);
  frame(eles as unknown as cytoscape.NodeCollection);
}

/** Human references: the work nodes, decisions and edges inside a page rectangle. A node counts when its box meets the rectangle;
 *  an edge counts when both of its ends were picked (an edge alone is a thin line, so its ends are the clear signal). Graph boxes and loop bands are frames, not items. */
export function pickGraph(rect: DOMRect): { type: "node" | "edge" | "row"; [k: string]: unknown }[] {
  if (!cy) return [];
  const host = cy.container()?.getBoundingClientRect(); if (!host) return [];
  const meets = (bb: { x1: number; x2: number; y1: number; y2: number }): boolean => host.left + bb.x1 < rect.right && host.left + bb.x2 > rect.left && host.top + bb.y1 < rect.bottom && host.top + bb.y2 > rect.top;
  const out: { type: "node" | "edge" | "row"; [k: string]: unknown }[] = [], picked = new Map<string, string>();
  cy.nodes(":visible").forEach((n) => {
    if (n.hasClass("graph") || n.hasClass("labsum") || n.hasClass("loop") || !meets(n.renderedBoundingBox({ includeLabels: false }))) return;
    if (n.hasClass("decision")) { out.push({ type: "row", kind: "decision", key: String(n.data("refId")), label: String(n.data("hrText") ?? n.data("label")), state: n.data("hrState") ?? null }); picked.set(n.id(), `decision:${String(n.data("refId"))}`); return; }
    out.push({ type: "node", key: String(n.data("key")), title: String(n.data("hrTitle") ?? n.data("label")), state: String(n.data("hrState") ?? ""), graph: String(n.data("hrGraph") ?? "") });
    picked.set(n.id(), String(n.data("key")));
  });
  cy.edges(":visible").forEach((e) => { const a = picked.get(e.source().id()), b = picked.get(e.target().id()); if (a && b) out.push({ type: "edge", from: a, to: b, kind: e.classes().join(" ") || "work", label: String(e.data("label") ?? "") }); });
  return out;
}

// Left panel, two nested levels: the list of work graphs, then the details of one. The diagram lives on the right.
import { bar, el, pill, type Child } from "./dom.js";
import { KIND_LABEL, KIND_MODE, MODE_KIND, backTarget, latest, listChains, listFilter, listGraphs, listSteps, MAX_CHAIN_VERTICES, allChains, type Chain, type Order, type View, type Vertex } from "./filter.js";
import { currentSheet, rerender, state, when, type Graph, type Overview, type WorkNode } from "./store.js";
import { nodeGaps, readingsList } from "./readings.js";
import { imageRefsSection } from "./imagerefs.js";
import { saveUi } from "./memory.js";
import { completeFaster, showAttempts, showDecisionById, showNode, showPlan } from "./views.js";
import { attachTraceFlyout, showTraces } from "./traces.js";
import { needsThrobber, showThrobber } from "./throbber.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stamp = (iso: string): string => (iso ? when(iso) : "no activity yet");
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

// The Back button keeps a history: every click that changes the shown graph saves where the person was.
const history: { view: View; graph: string | null }[] = [];
export function clearHistory(): void { history.length = 0; }

/** EVERY move of the left panel to a different Work graph shows the throbber first: a click on a graph in the zoomed-out or the diagram view, in the list, in the Search pop-up, in a
 *  link or a conclusion, the Back button. Going to the list of graphs, or to the graph already shown, does not. `go` runs when the throbber has filled (Esc cancels it and nothing moves). */
export function viaThrobber(key: string | null, go: () => void): void {
  const left = document.getElementById("left");
  if (!left || !needsThrobber(state.selectedGraph, key)) { go(); return; }
  showThrobber(left, `Opening ${state.data?.graphs.find((g) => g.key === key)?.title ?? key}`, go);
}
export function selectGraph(key: string | null, record = true): void { viaThrobber(key, () => selectGraphNow(key, record)); }

export function selectGraphNow(key: string | null, record = true): void {
  if (record && key !== state.selectedGraph) { history.push({ view: listFilter.view, graph: state.selectedGraph }); if (history.length > 200) history.shift(); }
  // Clicking a Laboratory graph (reduced in the Recovery and Build plan modes) switches the drop-down to that kind's mode and shows the graph.
  const kind = key && state.data ? state.data.graphs.find((g) => g.key === key)?.lab_kind : null;
  if (kind && MODE_KIND[listFilter.view] !== kind) {
    listFilter.previousView = listFilter.view;
    listFilter.view = KIND_MODE[kind];
    $<HTMLSelectElement>("f-view").value = listFilter.view;
  }
  state.selectedGraph = key;
  state.light = null;
  $("nav").scrollTop = 0;
  rerender();
}

/** The canvas Back button: leave the focused graph and return to the mode the person came from. */
export function goBack(): void {
  const peek = history[history.length - 1];
  if (peek) {   // going back to another graph is a move to a graph too: the throbber, then the step back (the history entry is taken only when it happens)
    viaThrobber(peek.graph, () => { const prev = history.pop(); if (!prev) return; listFilter.view = prev.view; listFilter.previousView = null; $<HTMLSelectElement>("f-view").value = prev.view; state.selectedGraph = prev.graph; state.light = null; rerender(); });
    return;
  }
  listFilter.view = backTarget(listFilter.view, listFilter.previousView);
  listFilter.previousView = null;
  $<HTMLSelectElement>("f-view").value = listFilter.view;
  selectGraph(null, false);
}

export function selectChain(id: string | null): void {
  state.selectedChain = id;
  $("nav").scrollTop = 0;
  rerender();
}

function selectTab(tab: "graphs" | "chains"): void {
  if (state.tab === tab) return;
  state.tab = tab;
  state.selectedChain = null;
  state.light = null;
  listFilter.q = "";
  $<HTMLInputElement>("f-search").value = "";
  $("nav").scrollTop = 0;
  rerender();
}

function navRow(label: string, open: () => void, target: { graph?: string; node?: string; nodeId?: number; finished?: boolean } | null, ...children: Child[]): HTMLElement {
  const row = el("div", {
    class: "nav-row", role: "button", tabindex: 0, "aria-label": label, onclick: open,
    onkeydown: (e) => {
      const key = e as KeyboardEvent;
      if (key.target === row && (key.key === "Enter" || key.key === " ")) { key.preventDefault(); open(); }
    },
  }, ...children);
  const hoverButton = (text: string, cls: string, run: () => void) =>
    el("button", { class: cls, type: "button", onclick: (e) => { e.stopPropagation(); run(); } }, text);
  const buttons: HTMLElement[] = [];
  if (target?.nodeId !== undefined) buttons.push(hoverButton("Attempts", "", () => showAttempts(target.nodeId!)));
  if (target?.nodeId !== undefined) buttons.push(hoverButton("Traces", "", () => showTraces(target.nodeId!, label)));
  if (target && !target.finished) buttons.push(hoverButton("Faster", "faster", () => void completeFaster({ graph: target.graph, node: target.node })));
  if (buttons.length) row.append(el("div", { class: "row-actions" }, ...buttons));
  if (target?.nodeId !== undefined) attachTraceFlyout(row, target.nodeId, label);   // hover: the node's trace logs open on the right, live
  return row;
}

function graphStatus(d: Overview, g: Graph): HTMLElement {
  const nodes = d.nodes.filter((n) => n.graph === g.key);
  const active = nodes.filter((n) => n.state === "active");
  const stuck = nodes.filter((n) => n.red.length > 0).length;
  if (nodes.length > 0 && nodes.every((n) => n.state === "done")) return el("div", { class: "nav-status idle" }, "Finished");
  if (active.length > 0) {
    const more = active.length > 1 ? ` and ${active.length - 1} more` : "";
    return el("div", { class: "nav-status working" }, `Working on: ${active[0]!.title}${more}`);
  }
  if (stuck > 0) return el("div", { class: "nav-status blocked" }, `Not being worked on: ${stuck} blocked`);
  return el("div", { class: "nav-status idle" }, "Not being worked on");
}

const graphDone = (d: Overview, g: Graph): boolean => {
  const nodes = d.nodes.filter((n) => n.graph === g.key);
  return nodes.length === 0 || nodes.every((n) => n.state === "done");
};

// Empty list (sheet 7 bug, ): a sheet with graphs can still show none when the Show mode hides them all
// (for example "Recovery and their targets" shows only recovery work). Say so, and offer the build plan in one click.
function emptyList(d: Overview): HTMLElement[] {
  const sheetGraphs = currentSheet(d)?.graphs.length ?? 0;
  if (!d.graphs.length) return [el("div", { class: "empty" }, "No work graphs yet.")];
  if (sheetGraphs === 0 || listFilter.view === "plan") return [el("div", { class: "empty" }, "No work graph matches this filter.")];
  const go = el("button", { type: "button", class: "primary" }, "Show the build plan");
  go.addEventListener("click", () => { listFilter.view = "plan"; rerender(); });
  return [el("div", { class: "empty" }, `This sheet has ${plural(sheetGraphs, "work graph")}, but the Show mode hides them: it shows only recovery work and its targets. Switch to the build plan to see them.`), go];
}

function renderList(d: Overview): HTMLElement[] {
  const { rows, total } = listGraphs(d);
  const plan = d.plan.find((p) => p.key === listFilter.plan);
  const heading = plan ? `Work graphs of: ${plan.title}` : "Work graphs";
  return [
    el("h2", {}, heading),
    el("div", { class: "meta" }, rows.length === total ? plural(total, "work graph") : `${rows.length} of ${total} work graphs`),
    ...(rows.length
      ? rows.map((g) => navRow(g.title, () => selectGraph(g.key), graphDone(d, g) ? null : { graph: g.key },
          el("div", { class: "nav-head" }, g.rank !== null ? el("span", { class: "nav-rank" }, g.rank) : null, el("span", { class: "row-title" }, g.title)),
          bar(g.percent),
          el("div", { class: "meta" }, `${g.percent}% · `, ...(g.soon_percent !== undefined && g.soon_percent > g.percent ? [el("span", { class: "soon-tag" }, `${g.soon_percent}% soon`), " · "] : []), `${plural(g.node_count, "step")} · ${stamp(latest(d, g.key))}`),
          graphStatus(d, g),
        ))
      : emptyList(d)),
  ];
}

function stepStatus(n: WorkNode): HTMLElement {
  if (n.state === "active") return el("div", { class: "nav-status working" }, "Being worked on");
  if (n.red.length > 0 || n.state === "blocked") return el("div", { class: "nav-status blocked" }, "Not being worked on: blocked");
  if (n.state === "done") return el("div", { class: "nav-status idle" }, "Finished");
  if (n.state === "paused") return el("div", { class: "nav-status idle" }, "Not being worked on: paused");
  return el("div", { class: "nav-status idle" }, "Not being worked on");
}

/** The node's type as a small coloured chip (same colours as the halos on the canvas). */
function typeChip(n: WorkNode): HTMLElement | null {
  const t = n.variant ? ["variant", "Variant"] : n.embeds ? ["graphnode", "Graph-node"] : n.recovery ? ["recovery", "Recovery"] : n.lab_node_kind === "experiment" ? ["experiment", "Experiment"] : null;
  return t ? el("span", { class: `type-chip t-${t[0]}` }, t[1]) : null;
}
/** A Variant follows its Graph-node in the list (the card is indented), so the Variants of a Graph-node read as its children. */
function underHosts(rows: WorkNode[]): WorkNode[] {
  const kids = new Map<string, WorkNode[]>();
  for (const n of rows) if (n.variant && rows.some((x) => x.key === n.variant!.node)) kids.set(n.variant.node, [...(kids.get(n.variant.node) ?? []), n]);
  return rows.flatMap((n) => (n.variant && rows.some((x) => x.key === n.variant!.node) ? [] : [n, ...(kids.get(n.key) ?? [])]));
}

function renderDetails(d: Overview, g: Graph): HTMLElement[] {
  const plans = d.plan.filter((p) => p.graphs.includes(g.key));
  const { rows, total } = listSteps(d, g.key);
  return [
    el("button", { class: "nav-back", type: "button", onclick: () => selectGraph(null) }, "← All work graphs"),
    el("h2", {}, g.title),
    el("div", { class: "meta" }, `${g.lab_kind ? `${KIND_LABEL[g.lab_kind]} graph · ` : "Build plan graph · "}${g.rank !== null ? `Link order ${g.rank} · ` : ""}${g.percent}% · ${stamp(latest(d, g.key))}`),
    ...(g.lab_kind === "original_idea" ? [el("p", { class: "meta" }, "Audit on the canvas: hover a node, an edge or the graph box for its buttons. Long text opens in a pop-up.")] : []),
    bar(g.percent),
    ...(g.three_level ? [el("div", { class: "meta" }, `Reading references: ${g.readings?.have ?? 0} (over ${g.readings?.items ?? 0} atomic tasks)${(g.rules ?? []).length ? ` · ${(g.rules ?? []).length} rule(s) not met` : ""}`)] : []),
    g.description ? el("p", {}, g.description) : el("p", { class: "meta" }, "No description yet."),
    ...(graphDone(d, g) ? [] : [el("button", { type: "button", onclick: () => void completeFaster({ graph: g.key }) }, "Complete faster")]),
    el("h3", {}, "In the Build plan"),
    ...(plans.length
      ? plans.map((p) => navRow(p.title, showPlan, null,
          el("div", { class: "row-title" }, p.title),
          el("div", { class: "meta" }, `Plan item at ${p.percent}%, weight ${p.weight}. It draws on ${plural(p.graphs.length, "work graph")}.`),
        ))
      : [el("div", { class: "empty" }, "Not linked to any Build plan item.")]),
    el("h3", {}, rows.length === total ? `Steps in this chain (${total})` : `Steps in this chain (${rows.length} of ${total})`),
    ...(rows.length
      ? underHosts(rows).map((n) => el("div", { class: `step-card${n.variant ? " variant-card" : ""}`, "data-node": n.key },
          navRow(n.title, () => void showNode(n.id), { node: n.key, nodeId: n.id, finished: n.state === "done" },
            el("div", { class: "nav-head" }, pill(n.state), el("span", { class: "row-title" }, n.title), typeChip(n)),
            el("div", { class: "meta" }, `${n.percent}% · `, ...(n.soon ? [el("span", { class: "soon-tag", title: n.soon }, "Soon completion"), " · "] : []), stamp(n.last_activity)),
            stepStatus(n),
          ),
          nodeGaps((d.steps ?? []).filter((s) => s.node === n.key)),
          stepsDropdown(d, n),
          imageRefsSection(n),
        ))
      : [el("div", { class: "empty" }, "No step matches this filter.")]),
  ];
}

// The atomic tasks of one node, folded under its card.
function stepsDropdown(d: Overview, n: WorkNode): HTMLElement | null {
  const steps = (d.steps ?? []).filter((s) => s.node === n.key);
  if (!steps.length) return el("div", { class: "steps-none meta" }, "No atomic tasks yet");
  const done = steps.filter((s) => s.done).length;
  const box = el("details", { class: "steps" },
    el("summary", {}, el("span", { class: "steps-label" }, "ATOMIC TASKS"), el("span", { class: "steps-count" }, `${done} of ${steps.length} done`)),
    ...steps.map((s, i) => el("div", { class: `step ${s.done ? "done" : "open"}`, "data-item": s.key },
      el("div", { class: "step-head" }, el("span", { class: "step-no" }, String(i + 1)), el("span", { class: "step-title" }, s.title), el("span", { class: "mark" }, s.done ? "\u2713 done" : "\u25cb open")),
      readingsList(s.readings ?? [], s.gaps ?? []),
    )),
  );
  if (steps.some((s) => (s.gaps?.length ?? 0) > 0)) box.open = true;
  box.addEventListener("click", (e) => e.stopPropagation());
  return box;
}

let planOptions = "";

function renderChains(d: Overview): HTMLElement[] {
  const { rows, total } = listChains(d);
  const plan = d.plan.find((x) => x.key === listFilter.plan);
  return [
    el("h2", {}, plan ? `Chains in: ${plan.title}` : "Chains of decisions"),
    el("div", { class: "meta" }, rows.length === total ? plural(total, "chain") : `${rows.length} of ${total} chains`),
    ...(rows.length
      ? rows.map((c) => navRow(c.vertices[0]!.title, () => selectChain(c.id), null,
          el("div", { class: "row-title" }, c.vertices[0]!.title),
          el("div", { class: "meta" }, c.vertices.slice(1).map((v) => v.title).join(" \u2192 ")),
          el("div", { class: "meta" }, chainCounts(c)),
        ))
      : [el("div", { class: "empty" }, d.decisions.length ? "No chain matches this filter." : "No decisions yet.")]),
  ];
}

function chainCounts(c: Chain): string {
  const decisions = c.vertices.filter((v) => v.kind === "decision").length;
  return `${plural(decisions, "decision")}, ${plural(c.vertices.length - decisions, "work item")}${c.cut ? `; continues past the ${MAX_CHAIN_VERTICES}-vertex cap` : ""}`;
}

const LINK_WORD: Record<Vertex["link"], string> = { "": "Starts the chain", implies: "Implied by the one above", affects: "Affected by the decision above", then: "Follows the step above" };

function renderChainDetails(c: Chain): HTMLElement[] {
  return [
    el("button", { class: "nav-back", type: "button", onclick: () => selectChain(null) }, "\u2190 All chains"),
    el("h2", {}, "Chain of decisions"),
    el("div", { class: "meta" }, chainCounts(c)),
    ...c.vertices.map((v) => navRow(v.title, () => (v.kind === "decision" ? showDecisionById(v.id) : void showNode(v.id)), v.kind === "node" ? { node: v.key, nodeId: v.id, finished: v.state === "done" } : null,
      el("div", { class: "nav-head" }, pill(v.kind === "decision" ? "decision" : v.state, v.kind === "decision" ? "Decision" : v.state), el("span", { class: "row-title" }, v.title)),
      el("div", { class: "meta" }, v.kind === "decision" ? `${LINK_WORD[v.link]} \u00b7 ${v.state}` : `${LINK_WORD[v.link]} \u00b7 ${v.percent}%`),
    )),
  ];
}

function syncFilters(d: Overview, inDetails: boolean): void {
  const sig = JSON.stringify(d.plan.map((p) => [p.key, p.title]));
  const select = $<HTMLSelectElement>("f-plan");
  if (sig !== planOptions) {
    planOptions = sig;
    select.replaceChildren(el("option", { value: "" }, "All plan items"), ...d.plan.map((p) => el("option", { value: p.key }, p.title)));
  }
  if (listFilter.plan && !d.plan.some((p) => p.key === listFilter.plan)) listFilter.plan = "";
  select.value = listFilter.plan;
  $("f-plan-field").hidden = inDetails;
  $<HTMLInputElement>("f-search").placeholder = state.tab === "chains" ? "Search chains" : inDetails ? "Search steps" : "Search work graphs";
  $("f-order").querySelector('option[value="link"]')!.textContent = inDetails ? "Chain order" : "Link order";
}

export function renderPanel(d: Overview): void {
  $("canvas-back").hidden = !state.selectedGraph && history.length === 0;
  const selected = state.selectedGraph ? d.graphs.find((g) => g.key === state.selectedGraph) : undefined;
  if (state.selectedGraph && !selected) state.selectedGraph = null;
  const chain = state.selectedChain ? allChains(d).find((c) => c.id === state.selectedChain) : undefined;
  if (state.selectedChain && !chain) state.selectedChain = null;
  const onChains = state.tab === "chains";
  $("tab-graphs").setAttribute("aria-selected", String(!onChains));
  $("tab-chains").setAttribute("aria-selected", String(onChains));
  syncFilters(d, !onChains && Boolean(selected));
  $("filters").hidden = onChains && Boolean(chain);
  const nav = $("nav");
  const top = nav.scrollTop;
  nav.replaceChildren(...(onChains ? (chain ? renderChainDetails(chain) : renderChains(d)) : selected ? renderDetails(d, selected) : renderList(d)));
  nav.scrollTop = top;
}

// The divider sets how much of the main space the left panel takes, separately for each orientation.
const COMPACT_QUERY = "(max-width: 1100px), (max-aspect-ratio: 8/5)";
const MIN_PERCENT = 15;
const MAX_PERCENT = 85;

function wireDivider(): void {
  const split = $("split");
  const divider = $("divider");
  const compact = window.matchMedia(COMPACT_QUERY);
  const property = () => (compact.matches ? "--left-height" : "--left-width");
  const memory = () => (compact.matches ? "cw-split-vertical" : "cw-split-horizontal");
  const set = (percent: number, save = true) => {
    const value = Math.max(MIN_PERCENT, Math.min(MAX_PERCENT, percent));
    split.style.setProperty(property(), `${value}%`);
    divider.setAttribute("aria-valuenow", String(Math.round(value)));
    if (save) try { localStorage.setItem(memory(), String(value)); } catch { /* the ratio simply is not remembered */ }
  };
  const current = () => {
    const box = split.getBoundingClientRect();
    const left = $("left").getBoundingClientRect();
    return compact.matches ? (100 * left.height) / box.height : (100 * left.width) / box.width;
  };
  const restore = () => {
    let saved: string | null = null;
    try { saved = localStorage.getItem(memory()); } catch { /* start from the default */ }
    const percent = Number(saved);
    if (saved !== null && Number.isFinite(percent)) set(percent, false);
  };
  restore();
  compact.addEventListener("change", restore);
  divider.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    divider.setPointerCapture(e.pointerId);
    divider.classList.add("dragging");
  });
  divider.addEventListener("pointermove", (e) => {
    if (!divider.classList.contains("dragging")) return;
    const box = split.getBoundingClientRect();
    set(compact.matches ? (100 * (e.clientY - box.top)) / box.height : (100 * (e.clientX - box.left)) / box.width);
  });
  const stop = () => divider.classList.remove("dragging");
  divider.addEventListener("pointerup", stop);
  divider.addEventListener("pointercancel", stop);
  divider.addEventListener("dblclick", () => {
    split.style.removeProperty(property());
    try { localStorage.removeItem(memory()); } catch { /* nothing was remembered */ }
  });
  divider.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -2 : e.key === "ArrowRight" || e.key === "ArrowDown" ? 2 : 0;
    if (step) { e.preventDefault(); set(current() + step); }
  });
}

export function wirePanel(): void {
  wireDivider();
  $("tab-graphs").addEventListener("click", () => selectTab("graphs"));
  $("tab-chains").addEventListener("click", () => selectTab("chains"));
  $<HTMLInputElement>("f-search").addEventListener("input", (e) => { listFilter.q = (e.target as HTMLInputElement).value; rerender(); });
  $<HTMLSelectElement>("f-plan").addEventListener("change", (e) => { listFilter.plan = (e.target as HTMLSelectElement).value; rerender(); });
  $<HTMLSelectElement>("f-view").addEventListener("change", (e) => { listFilter.view = (e.target as HTMLSelectElement).value as View; listFilter.previousView = null; clearHistory(); state.selectedGraph = null; saveUi(state.slug, { view: listFilter.view, order: listFilter.order }); rerender(); });
  $("canvas-back").addEventListener("click", goBack);
  $<HTMLSelectElement>("f-order").addEventListener("change", (e) => { listFilter.order = (e.target as HTMLSelectElement).value as Order; saveUi(state.slug, { view: listFilter.view, order: listFilter.order }); rerender(); });
  $<HTMLInputElement>("f-limit").addEventListener("input", (e) => {
    const n = Math.floor(Number((e.target as HTMLInputElement).value));
    listFilter.limit = Number.isFinite(n) && n > 0 ? n : 0;
    rerender();
  });
}

let panelFoundTimer = 0;
/** Find: scroll the left panel to a Work node, open its atomic tasks when a task or Reading reference was asked for, and flash it. */
export function revealInPanel(nodeKey: string, itemKey?: string, readingId?: number): void {
  const card = document.querySelector<HTMLElement>(`.step-card[data-node="${CSS.escape(nodeKey)}"]`);
  if (!card) return;
  let target: HTMLElement = card;
  const steps = card.querySelector<HTMLDetailsElement>("details.steps");
  if (steps && (itemKey || readingId !== undefined)) {
    steps.open = true;
    const r = readingId !== undefined ? steps.querySelector<HTMLElement>(`[data-reading="${readingId}"]`) : null;
    const it = itemKey ? steps.querySelector<HTMLElement>(`[data-item="${CSS.escape(itemKey)}"]`) : null;
    target = r ?? it ?? card;
  }
  target.scrollIntoView({ block: "center" });
  document.querySelectorAll(".found").forEach((e) => e.classList.remove("found"));
  target.classList.add("found");
  window.clearTimeout(panelFoundTimer);
  panelFoundTimer = window.setTimeout(() => target.classList.remove("found"), 3000);
}

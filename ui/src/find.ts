// Find (Ctrl+F): one search over everything the main canvas and its left panel show. A click goes to the item on the canvas (and the left panel), it does not only open a pop-up.
import { api, el, snack } from "./dom.js";
import { focusOnCanvas, fitAll, lightUp, renderCanvas } from "./canvas.js";
import { listFilter } from "./filter.js";
import { revealInPanel, selectGraphNow, viaThrobber } from "./panel.js";
import { closePopup, openPopup, popupIsOpen, pushPopup } from "./popup.js";
import { projectApi, rerender, state, type Overview } from "./store.js";
import { showDecisionById } from "./views.js";

export interface FindTarget { graph?: string; node?: string; nodeId?: number; item?: string; reading?: number; other?: string; decision?: number; lightKeys?: string[]; sheet?: string; tag?: string; plan?: string }
interface FindHit { kind: string; kind_label: string; label: string; detail: string; target: FindTarget | null; rank: number }

const setView = (v: typeof listFilter.view): void => { listFilter.view = v; listFilter.previousView = null; (document.getElementById("f-view") as HTMLSelectElement).value = v; };

/** Take the page to a target. Find overrides the filters that could hide it (search box, plan, tag, state, limit, the Chains tab). */
export function goTo(t: FindTarget, label = ""): void {
  const d = state.data as Overview | null;
  if (!d) return;
  listFilter.q = ""; listFilter.plan = ""; listFilter.limit = 0;
  (document.getElementById("f-search") as HTMLInputElement).value = "";
  state.filter = { tag: "", state: "" };
  state.tab = "graphs"; state.selectedChain = null; state.light = null;
  if (t.sheet) { state.sheet = t.sheet; state.selectedGraph = null; closePopup(); rerender(); fitAll(); return; }
  if (t.tag) { state.filter = { tag: t.tag, state: "" }; state.selectedGraph = null; closePopup(); setView("both"); rerender(); fitAll(); return; }
  if (t.decision !== undefined && !t.lightKeys?.length) { showDecisionById(t.decision); return; }
  if (t.lightKeys?.length) { setView("both"); lightUp(t.lightKeys, label ? `Decision: ${label}` : "Decision"); return; }
  if (t.other && t.graph) {
    closePopup(); setView("links"); state.selectedGraph = null; rerender();
    focusOnCanvas({ graphKeys: [t.graph, t.other] }); return;
  }
  const g = t.graph ? d.graphs.find((x) => x.key === t.graph) : undefined;
  if (!g) { snack("That item is not on the canvas.", { error: true }); return; }
  closePopup();
  // A move to a different graph shows the throbber first; the rest of the step, which needs the graph to be shown, waits for it.
  viaThrobber(g.key, () => {
    selectGraphNow(g.key);                              // records Back history; a Laboratory graph switches the Show drop-down to its own mode
    if (!g.lab_kind && listFilter.view !== "both") { setView("both"); rerender(); }
    const node = t.node ? d.nodes.find((n) => n.key === t.node) : undefined;
    focusOnCanvas(node ? { nodeId: node.id } : { graphKeys: [g.key] });
    if (node) revealInPanel(node.key, t.item, t.reading);
  });
}

function filtersBox(d: Overview): HTMLElement[] {
  const select = (label: string, all: string, options: [string, string][], value: string, change: (v: string) => void): HTMLElement => {
    const box = el("select", { "aria-label": label, onchange: (e) => change((e.target as HTMLSelectElement).value) }, el("option", { value: "" }, all), ...options.map(([v, t]) => el("option", { value: v }, t)));
    box.value = value;
    return el("div", { class: "field" }, el("label", {}, label), box);
  };
  const apply = (k: "tag" | "state") => (v: string) => { state.filter[k] = v; renderCanvas(d); };
  return [
    el("h3", {}, "Filter the canvas"),
    select("System", "All systems", d.tags.map((t) => [t.name, t.name]), state.filter.tag, apply("tag")),
    select("State", "All states", ["pending", "active", "blocked", "paused", "done"].map((s) => [s, s]), state.filter.state, apply("state")),
  ];
}

function findPage(): HTMLElement {
  const d = state.data as Overview;
  const results = el("div", { class: "find-results", role: "listbox" });
  const count = el("div", { class: "meta" }, "Type to search everything: Work graphs, Work nodes, atomic tasks, Reading references, Linked graphs, decisions, comments, the Build plan, sheets, references, action traces, research peer peers, system tags.");
  let hits: FindHit[] = [], sel = 0, timer = 0;
  const go = (h: FindHit | undefined): void => { if (h?.target) goTo(h.target, h.label); };
  const paint = (): void => {
    results.replaceChildren(...hits.map((h, i) => el("button", { class: `row find-hit${i === sel ? " sel" : ""}`, type: "button", role: "option", disabled: !h.target, "data-kind": h.kind, onclick: () => go(h) },
      el("div", { class: "find-head" }, el("span", { class: `find-kind k-${h.kind}` }, h.kind_label), el("span", { class: "find-label" }, h.label)),
      el("div", { class: "meta" }, h.target ? h.detail : `${h.detail} · not placed on the canvas yet`))));
    results.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  };
  const input = el("input", { type: "search", class: "find-input", "aria-label": "Find", placeholder: "Find anything: a title, a key, an address, a decision…", autocomplete: "off",
    oninput: () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        const q = input.value;
        if (!q.trim()) { hits = []; results.replaceChildren(); count.textContent = "Type to search everything on the canvas."; return; }
        try {
          const res = await api<{ results: FindHit[] }>(projectApi(`/find?q=${encodeURIComponent(q)}`));
          if (input.value !== q) return;
          hits = res.results; sel = 0;
          count.textContent = hits.length ? `${hits.length} match${hits.length === 1 ? "" : "es"} · ↑ ↓ choose · Enter go to it · Esc close` : "No matches.";
          paint();
        } catch (e) { snack((e as Error).message, { error: true }); }
      }, 120);
    },
    onkeydown: (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === "ArrowDown" || k === "ArrowUp") { e.preventDefault(); if (hits.length) { sel = (sel + (k === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; paint(); } }
      else if (k === "Enter") { e.preventDefault(); go(hits[sel]); }
    } });
  const root = el("div", {}, el("h2", {}, "Find"), input, count, results, ...filtersBox(d));
  window.setTimeout(() => input.focus(), 0);
  return root;
}

/** The Find button and Ctrl+F. Over another pop-up it is pushed, so Back returns to that pop-up. */
export function showFind(): void {
  const open = popupIsOpen() ? document.querySelector<HTMLInputElement>("#popup-body .find-input") : null;
  if (open) { open.focus(); open.select(); return; }          // Find is already showing: Ctrl+F again just selects the text so the next word replaces it
  const view = { render: findPage };
  void (popupIsOpen() ? pushPopup(view) : openPopup(view));
}

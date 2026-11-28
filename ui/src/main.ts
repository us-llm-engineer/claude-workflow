// Browser UI: the canvas fills the screen; each topic opens as one large pop-up; passing events are snackbars.
import { registerCollector, wireHumanRefsPanel, wirePicker } from "./humanrefs.js";
import { mountViewGrid } from "./viewgrid.js";
import { mountBarCards } from "./barcards.js";
import { mountDock } from "./dock.js";
import { NO_FILTER, active, facet, filterRefs, hostOf, type RefFilter, type RefRow } from "./extrefs-model.js";
import { refreshTraceFlyout } from "./traces.js";
import "./style.css";
import { installClientLog } from "./clientlog.js";
installClientLog();   // every uncaught page error goes into the server's event log with an id the human can quote
import { api, el, snack } from "./dom.js";
import { arrangeGraphs, fitAll, pickGraph, refreshWires, renderCanvas, setNodeTap, zoomBy } from "./canvas.js";
import { refreshPopup, wirePopup, closePopup, openPopup } from "./popup.js";
import { renderPanel, selectGraph, wirePanel } from "./panel.js";
import { currentSheet, onData, reload, rerender, state, type Note, type Overview } from "./store.js";
import { showFind } from "./find.js";
import { applyHoverClass, hoverEnabled, isHoverKey, setHover } from "./loopbox.js";
import { isWiringKey, setWiringHover, wiringHoverOn } from "./wiring.js";
import { mountLegend } from "./legend.js";
import { refreshModeChip, showMode, showSystemLog } from "./modes.js";
import { loadUi } from "./memory.js";
import { listFilter } from "./filter.js";
import { isStuck, noteHasTarget, openNote, showActivity, showDecisionById, showNode, showPlan, showStuck, showInterviews, interviewCount } from "./views.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function setButton(id: string, label: string, count: number): void {
  const b = $(id);
  b.replaceChildren(label, ...(count > 0 ? [el("span", { class: "badge" }, count)] : []));
}

/** The sheet drop-down at the top of the page. Picking one filters the graphs and switches the top percent. */
function renderSheets(d: Overview): void {
  const pick = $<HTMLSelectElement>("sheet-pick");
  const sheets = d.sheets ?? [];
  pick.hidden = sheets.length === 0;
  const cur = currentSheet(d);
  pick.replaceChildren(...sheets.map((x) => {
    const opt = el("option", { value: x.key, title: `${x.title}: ${x.percent}% (${x.graphs.length || "all"} graphs)` }, `${x.title} · ${x.percent}%`);
    opt.selected = x.key === cur?.key;
    return opt;
  }));
  if (pick.dataset.wired !== "1") {
    pick.dataset.wired = "1";
    pick.addEventListener("change", () => {
      state.sheet = pick.value;
      state.selectedGraph = null;
      try { localStorage.setItem(`sheet:${state.slug}`, pick.value); } catch { /* storage blocked */ }
      rerender();
    });
  }
}

function renderTop(d: Overview): void {
  $("title").textContent = d.title;
  // The top percent is the selected sheet's progress; without sheets it is the whole build.
  const sheet = currentSheet(d);
  const pct = sheet ? sheet.percent : d.build;
  document.title = `${pct}% ${d.title}`;
  $("build-pct").textContent = `${pct}%`;
  // The second progress: the real progress stays; this one counts every node that only waits for one more test or event as done.
  const soon = sheet ? sheet.soon_percent : d.build_soon;
  $("build-soon").hidden = !(typeof soon === "number" && soon > pct);
  $("build-soon").textContent = `${soon}% soon`;
  $("build-soon").title = "Progress if every node that only waits for one more test or event were finished (Soon completion)";
  $("build-pct").title = sheet ? `Progress of the sheet "${sheet.title}" (whole build ${d.build}%)` : "Build progress";
  renderSheets(d);

  const waiting = 0;   // there are no open questions any more: the corner is the Interviews button, always shown
  $("btn-wait").hidden = false;
  void interviewCount().then((n) => { $("btn-wait").textContent = n === null ? "Interviews" : `Interviews · ${n}`; });
  const stuck = d.nodes.filter(isStuck).length;
  $("btn-stuck").hidden = stuck === 0;
  $("btn-stuck").textContent = `${stuck} stuck`;
  $("inbox-badge").hidden = d.changedSinceVisit === 0;
  $("inbox-badge").textContent = String(d.changedSinceVisit);
  setButton("menu-toggle", "Menu", waiting + stuck);

  const agent = d.presence.filter((p) => p.role === "agent").sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))[0];
  const live = agent !== undefined && Date.now() - Date.parse(agent.last_seen_at) < 10 * 60_000;
  const status = agent ? `Agent ${live ? "live" : "quiet"}` : "Agent not seen yet";
  $("presence").className = live ? "" : "quiet";
  $("presence").title = status;
  $("presence").setAttribute("aria-label", status);
  linkLost = false;
  warnUndelivered(d);
}

// A change that has not reached the agent must not look as if it had.
let warnedWaiting = false;
function warnUndelivered(d: Overview): void {
  if (d.channel.waiting === 0) { warnedWaiting = false; return; }
  if (warnedWaiting || !d.channel.problem) return;
  warnedWaiting = true;
  snack(`${d.channel.waiting} update${d.channel.waiting === 1 ? "" : "s"} waiting for Claude Code: ${d.channel.problem}`, { error: true });
}

// ---------- new events: snackbars and browser alerts ----------

const BROWSER_ALERTS = new Set(["decision_made", "decision_changed", "decision_paused", "decision_resumed", "decision_rejected", "blocker_opened", "open_decision", "deadline_near", "deadline_passed", "node_state"]);
const MAX_SNACKS_PER_UPDATE = 3;
const seen = new Set<number>();
let primed = false;

function actionFor(n: Note) {
  if (!noteHasTarget(n)) return undefined;
  return { label: n.open_decision_id ? "Answer" : "Open", run: () => openNote(n) };
}

// Code statistics: every landing of a coder's report and every decision on it is announced; a click opens the attempt with what landed and what was verified or replayed.
interface CodeEvent { id: number; read_attempt_id: number; peer: string; kind: string; actor: string; message: string; at: string }
const seenCode = new Set<number>();
let primedCode = false;
function openCodeEvent(e: CodeEvent): void {
  window.focus();
  location.hash = `#stacks/code-statistics?tab=attempts&receiver=${encodeURIComponent(e.peer)}&attempt=${e.read_attempt_id}`;
}
function announceCode(d: Overview): void {
  const events = ((d as unknown as { code_events?: CodeEvent[] }).code_events ?? []);
  const fresh = events.filter((e) => !seenCode.has(e.id)).reverse();
  fresh.forEach((e) => seenCode.add(e.id));
  if (!primedCode) { primedCode = true; return; }
  fresh.slice(0, MAX_SNACKS_PER_UPDATE).forEach((e) => snack(e.message, { action: { label: "What landed", run: () => openCodeEvent(e) } }));
  if (fresh.length > MAX_SNACKS_PER_UPDATE) snack(`${fresh.length - MAX_SNACKS_PER_UPDATE} more Code attempt updates`, { action: { label: "Open", run: () => { location.hash = "#stacks/code-statistics?tab=attempts"; } } });
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  for (const e of fresh) {
    const n = new Notification("Code statistics", { body: e.message, tag: `cw-code-${e.id}` });
    n.onclick = () => { n.close(); openCodeEvent(e); };
  }
}

function announce(d: Overview): void {
  announceCode(d);
  const fresh = d.notifications.filter((n) => !seen.has(n.id)).reverse();
  fresh.forEach((n) => seen.add(n.id));
  if (!primed) { primed = true; return; }
  fresh.slice(0, MAX_SNACKS_PER_UPDATE).forEach((n) => snack(n.message, { action: actionFor(n) }));
  if (fresh.length > MAX_SNACKS_PER_UPDATE) snack(`${fresh.length - MAX_SNACKS_PER_UPDATE} more updates`, { action: { label: "Activity", run: showActivity } });
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  for (const n of fresh) {
    if (BROWSER_ALERTS.has(n.kind)) new Notification("Work flow", { body: n.message, tag: `cw-${n.id}` });
  }
}

function offerBrowserAlerts(): void {
  if (typeof Notification === "undefined" || Notification.permission !== "default") return;
  let asked = false;
  try { asked = localStorage.getItem("cw-alerts-asked") === "1"; } catch { /* the offer simply repeats */ }
  if (asked) return;
  try { localStorage.setItem("cw-alerts-asked", "1"); } catch { /* the offer simply repeats */ }
  snack("Get a browser alert when something needs you?", {
    ms: 20_000,
    action: { label: "Turn on", run: async () => {
      const r = await Notification.requestPermission();
      snack(r === "granted" ? "Browser alerts are on" : "Browser alerts are off; the page still works");
    } },
  });
}

// ---------- prompts: the human's cached reminders; Reply sends one to the agent ----------

interface PromptRow { key: string; title: string; text: string; sends: number; last_sent: string | null }

async function promptsView(): Promise<HTMLElement> {
  const res = await api<{ prompts: PromptRow[] }>(`/api/projects/${state.slug}/prompts`);
  const box = el("div", { class: "prompts" }, el("h2", {}, "Prompts"),
    el("p", { class: "muted" }, "Edit a prompt if you like. Save keeps your edit, Copy puts the text on the clipboard, Replay sends it to Claude Code. Delete moves it to the Trash and is never sent to Claude Code."));
  if (res.prompts.length === 0) box.append(el("p", {}, "No prompts cached yet."));
  for (const p of res.prompts) {
    const text = el("textarea", { "aria-label": p.title });
    text.value = p.text;
    const send = el("button", { class: "primary", type: "button" }, "Replay");
    send.addEventListener("click", async () => {
      send.setAttribute("disabled", "");
      try {
        await api(`/api/projects/${state.slug}/prompts/${p.key}/send`, { method: "POST", body: { text: text.value } });
        snack(`Sent "${p.title}" to Claude Code`);
      } catch (e) { snack((e as Error).message, { error: true }); }
      finally { send.removeAttribute("disabled"); }
    });
    const meta = p.sends > 0 ? `sent ${p.sends}x, last ${p.last_sent?.slice(0, 16).replace("T", " ")}Z` : "not sent yet";
    const del = el("button", { type: "button", class: "danger" }, "Delete");
    del.addEventListener("click", async () => {
      try {
        await api(`/api/projects/${state.slug}/prompts/${p.key}/delete`, { method: "POST", body: {} });
        snack(`Moved "${p.title}" to the Trash`, { action: { label: "Undo", run: () => void restorePrompt(p.key, p.title).then(showPrompts) } });
        showPrompts();
      } catch (e) { snack((e as Error).message, { error: true }); }
    });
    const copy = el("button", { type: "button" }, "Copy");
    copy.addEventListener("click", async () => {
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text.value);
        else { text.select(); if (!document.execCommand("copy")) throw new Error("copy is blocked by the browser"); }
        snack(`Copied "${p.title}"`);
      } catch (e) { snack(`Could not copy: ${(e as Error).message}`, { error: true }); }
    });
    let saved = p.text;
    const save = el("button", { type: "button", disabled: "" }, "Save");
    text.addEventListener("input", () => { if (text.value.trim() === saved.trim()) save.setAttribute("disabled", ""); else save.removeAttribute("disabled"); });
    save.addEventListener("click", async () => {
      save.setAttribute("disabled", "");
      try {
        await api(`/api/projects/${state.slug}/prompts/${p.key}/save`, { method: "POST", body: { text: text.value } });
        saved = text.value;
        snack(`Saved "${p.title}"`);
      } catch (e) { save.removeAttribute("disabled"); snack((e as Error).message, { error: true }); }
    });
    box.append(el("section", { class: "prompt-card" }, el("h3", {}, p.title), el("p", { class: "muted" }, meta), text, el("div", { class: "prompt-actions" }, del, copy, save, send)));
  }
  return box;
}

async function restorePrompt(key: string, title: string): Promise<void> {
  try {
    await api(`/api/projects/${state.slug}/prompts/${key}/restore`, { method: "POST", body: {} });
    snack(`Restored "${title}" to Prompts`);
  } catch (e) { snack((e as Error).message, { error: true }); }
}

// The Trash: one tab per kind of deleted thing. Only Prompts for now.
async function trashView(): Promise<HTMLElement> {
  const res = await api<{ prompts: { key: string; title: string; text: string; deleted_at: string }[] }>(`/api/projects/${state.slug}/trash/prompts`);
  const tabs = el("div", { class: "trash-tabs", role: "tablist", "aria-label": "Trash" },
    el("button", { type: "button", role: "tab", "aria-selected": "true", class: "on" }, `Prompts (${res.prompts.length})`));
  const box = el("div", { class: "prompts" }, el("h2", {}, "Trash"), tabs);
  if (res.prompts.length === 0) box.append(el("p", { class: "muted" }, "No deleted prompts."));
  for (const p of res.prompts) {
    const back = el("button", { type: "button", class: "primary" }, "Restore");
    back.addEventListener("click", async () => { await restorePrompt(p.key, p.title); showTrash(); });
    box.append(el("section", { class: "prompt-card" }, el("h3", {}, p.title),
      el("p", { class: "muted" }, `deleted ${p.deleted_at.slice(0, 16).replace("T", " ")}Z`), el("p", { class: "prompt-text" }, p.text),
      el("div", { class: "prompt-actions" }, back)));
  }
  return box;
}

function showTrash(): void { void openPopup({ render: trashView }).catch((e: Error) => snack(e.message, { error: true })); }

interface OptionalRow { id: number; key: string; title: string; state: string; graph_title: string; reason: string; created_at: string }

async function optionalView(): Promise<HTMLElement> {
  const res = await api<{ nodes: OptionalRow[] }>(`/api/projects/${state.slug}/optional`);
  const box = el("div", { class: "prompts" }, el("h2", {}, `Optional features (${res.nodes.length})`),
    el("p", { class: "muted" }, "Work set aside so the core ships first. Open a node to see it."));
  if (res.nodes.length === 0) box.append(el("p", { class: "muted" }, "The queue is empty."));
  let graph = "";
  for (const n of res.nodes) {
    if (n.graph_title !== graph) { graph = n.graph_title; box.append(el("h3", {}, graph)); }
    const open = el("button", { type: "button" }, "Open");
    open.addEventListener("click", () => void showNode(n.id));
    box.append(el("section", { class: "prompt-card" }, el("strong", {}, n.title), el("p", { class: "muted" }, `${n.state} · queued ${n.created_at.slice(0, 16).replace("T", " ")}Z · ${n.reason}`), el("div", { class: "prompt-actions" }, open)));
  }
  return box;
}

function showOptional(): void { void openPopup({ render: optionalView }).catch((e: Error) => snack(e.message, { error: true })); }


async function referencesView(): Promise<HTMLElement> {
  const res = await api<{ references: RefRow[] }>(`/api/projects/${state.slug}/references`), all = res.references;
  let f: RefFilter = { ...NO_FILTER };
  const root = el("div", { class: "prompts er" }), list = el("div", { class: "er-list" }), filters = el("div", { class: "er-filters" }), count = el("span", { class: "er-count", role: "status" });
  const search = el("input", { type: "search", class: "er-search", placeholder: "Search title, link, who added it, passages, citing nodes", "aria-label": "Search external references" }) as HTMLInputElement;
  const chip = (label: string, on: boolean, set: () => void): HTMLElement => el("button", { type: "button", class: "er-chip", "aria-pressed": String(on), onclick: set }, label);
  const group = (name: string, chips: HTMLElement[]): HTMLElement => el("div", { class: "er-group" }, el("span", { class: "er-group-name" }, name), ...chips);
  const toggle = <K extends keyof RefFilter>(k: K, v: RefFilter[K]) => () => { f = { ...f, [k]: f[k] === v ? NO_FILTER[k] : v }; paint(); };
  const paintFilters = (): void => {
    const hosts = facet(all, (r) => hostOf(r.link)), by = facet(all, (r) => r.added_by);
    filters.replaceChildren(
      group("Citations", [chip("Cited by a node", f.cited === "cited", toggle("cited", "cited")), chip("Not cited yet", f.cited === "uncited", toggle("cited", "uncited"))]),
      group("Quoted passages", [chip("With passages", f.passages === "with", toggle("passages", "with")), chip("None recorded", f.passages === "without", toggle("passages", "without"))]),
      ...(hosts.length > 1 ? [group("Source", hosts.map((h) => chip(`${h.value} · ${h.n}`, f.host === h.value, toggle("host", h.value))))] : []),
      ...(by.length > 1 ? [group("Added by", by.map((h) => chip(`${h.value} · ${h.n}`, f.by === h.value, toggle("by", h.value))))] : []),
      ...(active(f) ? [el("button", { type: "button", class: "er-clear", onclick: () => { f = { ...NO_FILTER }; search.value = ""; paint(); } }, "Clear filters")] : []));
  };
  const paint = (): void => {
    const shown = filterRefs(all, f); count.textContent = `${shown.length} of ${all.length} shown`; paintFilters();
    list.replaceChildren(...(all.length === 0 ? [el("p", { class: "er-empty" }, "No external reference recorded yet. An agent adds one with add_reference and cites it with cite_reference.")]
      : shown.length === 0 ? [el("p", { class: "er-empty" }, "Nothing matches these filters. Clear them to see all references.")]
      : shown.map((r) => {
        const a = el("a", { href: r.link, target: "_blank", rel: "noopener noreferrer" }, r.link);
        return el("section", { class: "er-card" }, el("div", { class: "er-card-head" }, el("strong", { class: "er-title" }, r.title), el("span", { class: "er-host" }, hostOf(r.link))), el("p", { class: "er-link" }, a),
          el("p", {}, r.traces.length ? `Quoted passages: ${r.traces.join(", ")}` : "No quoted passage recorded."),
          el("p", {}, r.cited_by.length ? `Cited by: ${r.cited_by.map((c) => `${c.title} (${c.graph})`).join("; ")}` : "Not cited by any node yet."),
          el("p", { class: "muted" }, `Added by ${r.added_by}`));
      })));
  };
  search.addEventListener("input", () => { f = { ...f, q: search.value }; paint(); });
  root.append(el("div", { class: "er-head" }, el("h2", {}, `External references (${all.length})`), count),
    el("p", { class: "er-lead" }, "External sources the work rests on: a link, a title, the quoted passages (read with qr) and the nodes that cite it. The Laboratory graphs show a 📖 badge on a citing node."), search, filters, list);
  paint(); return root;
}
function showReferences(): void { void openPopup({ render: referencesView }).catch((e: Error) => snack(e.message, { error: true })); }


function showPrompts(): void { void openPopup({ render: promptsView }).catch((e: Error) => snack(e.message, { error: true })); }

// ---------- loading ----------

let source: EventSource | null = null;
let linkLost = false;

function connect(): void {
  source?.close();
  source = new EventSource(`/api/projects/${state.slug}/events`);
  let timer: number | undefined;
  source.addEventListener("update", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { reload().catch((e: Error) => snack(e.message, { error: true })); refreshTraceFlyout(); }, 150);
  });
  source.onerror = () => {
    if (linkLost) return;
    linkLost = true;
    snack("Live link lost; retrying", { error: true });
  };
}

function switchProject(slug: string): void {
  state.slug = slug;
  try { state.sheet = localStorage.getItem(`sheet:${slug}`); } catch { state.sheet = null; }
  const mem = loadUi(slug);      // the Show mode and the list order the human last chose for this project
  if (mem.view) { listFilter.view = mem.view; (document.getElementById("f-view") as HTMLSelectElement).value = mem.view; }
  if (mem.order) { listFilter.order = mem.order; (document.getElementById("f-order") as HTMLSelectElement).value = mem.order; }
  state.data = null;
  state.light = null;
  window.setTimeout(() => void refreshModeChip(), 0);
  state.filter = { tag: "", state: "" };
  state.selectedGraph = null;
  state.selectedChain = null;
  seen.clear();
  primed = false;
  closePopup();
  history.replaceState(null, "", `?project=${slug}${location.hash}`);
  connect();
}

async function loadProjects(): Promise<void> {
  const res = await api<{ projects: { id: string; dir: string; title: string; alias?: string }[] }>("/api/projects");
  if (res.projects.length === 0) {
    snack("No projects registered yet; see the README to register one", { error: true, ms: 60_000 });
    return;
  }
  const sel = $<HTMLSelectElement>("project");
  sel.replaceChildren(...res.projects.map((p) => el("option", { value: p.id }, p.title)));
  sel.hidden = res.projects.length < 2;
  const fromUrl = new URLSearchParams(location.search).get("project");
  // ?project= takes the UUID, or the short name the project was created under (old links such as ?project=acme-takehome).
  const slug = (res.projects.find((p) => p.id === fromUrl) ?? res.projects.find((p) => p.alias === fromUrl) ?? res.projects[0]!).id;
  sel.value = slug;
  switchProject(slug);
}

function wire(): void {
  // A click handler that is async and throws would otherwise fail silently (the static check no-misused-promises found many such handlers): show it as an error snack-bar.
  window.addEventListener("unhandledrejection", (e) => { snack(`Something failed: ${(e.reason as Error | undefined)?.message ?? String(e.reason)}`, { error: true }); });
  wirePopup();
  wirePicker(); wireHumanRefsPanel(); registerCollector("work-graph", pickGraph);   // human references (the plan): Ctrl+drag anywhere, the amber button lists them
  setNodeTap((id) => void showNode(id), selectGraph, showDecisionById);
  wirePanel();
  onData(renderPanel);
  onData(renderCanvas);
  onData(renderTop);
  onData(announce);
  onData(refreshPopup);
  void refreshModeChip(); window.setInterval(() => void refreshModeChip(), 15_000);
  mountLegend(document.getElementById("view-legend")!);
  const clicks: Record<string, () => void> = {
    "btn-wait": () => showInterviews(),
    "btn-stuck": showStuck,
    "btn-plan": showPlan,
    inbox: showActivity,
    "btn-prompts": showPrompts,
    "btn-mode": showMode,
    "btn-syslog": showSystemLog,
    "btn-references": showReferences,
    "btn-optional": showOptional,
    trash: showTrash,
    "zoom-in": () => zoomBy(1.25),
    "zoom-out": () => zoomBy(0.8),
    "zoom-fit": fitAll,
    arrange: arrangeGraphs,
  };
  for (const [id, fn] of Object.entries(clicks)) $(id).addEventListener("click", fn);
  // Below the compact width the top-right buttons live in a dropdown; picking one closes it.
  const menu = $("menu");
  const toggle = $("menu-toggle");
  const setMenu = (open: boolean) => {
    menu.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", (e) => { e.stopPropagation(); setMenu(!menu.classList.contains("open")); });
  menu.addEventListener("click", () => setMenu(false));
  document.addEventListener("click", () => setMenu(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });
  mountViewGrid(); mountBarCards(); mountDock();
  // Ctrl+F (Cmd+F on a Mac) opens Find instead of the browser's own find box: the page's search reaches what the browser cannot (the canvas is drawn, not text).
  document.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); showFind(); } });
  // Ctrl+H (Cmd+H on a Mac) hides or shows the hover effects of Work nodes and Work graphs, so the diagram can be read cleanly. It is remembered per browser.
  applyHoverClass();
  // Ctrl+L (Ctrl+W is Chrome's close-tab key, which a page cannot take) switches the WIRINGS, the edges that cross from one loop to another: quiet (only the latest in-working node's, the rest on a 1.3 s hover) or all. The edges inside a loop are never hidden.
  // Listened for on the window in the capture phase so nothing in the page can swallow it before it is seen.
  window.addEventListener("keydown", (e) => { if (isWiringKey(e)) { e.preventDefault(); e.stopPropagation(); setWiringHover(!wiringHoverOn()); refreshWires(); snack(wiringHoverOn() ? "Wiring hover on: rest on a node 1 s to see its wirings (Ctrl+L to switch off)" : "Wiring hover off: only the latest in-working node's wirings (Ctrl+L to switch on)"); } }, true);
  document.addEventListener("keydown", (e) => { if (isHoverKey(e)) { e.preventDefault(); setHover(!hoverEnabled()); snack(hoverEnabled() ? "Hover effects shown (Ctrl+H to hide)" : "Hover effects hidden (Ctrl+H to show)"); } });
  $<HTMLSelectElement>("project").addEventListener("change", (e) => switchProject((e.target as HTMLSelectElement).value));
}

wire();
loadProjects()
  .then(offerBrowserAlerts)
  .catch((e: Error) => snack(e.message, { error: true }));

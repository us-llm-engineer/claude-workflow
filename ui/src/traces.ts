// Action traces on the page: hover a Work item in the left panel and its trace logs open on the right, live; the Traces button lists every trace in a pop-up with pages.
import { api, el, snack } from "./dom.js";
import { openPopup } from "./popup.js";
import { projectApi, state, when } from "./store.js";
import { nodeCardChildren, STATE_COLOR } from "./nodecard.js";

export type TraceState = "doing" | "clear" | "pursuit" | "confusing" | "done" | "discarded";
export interface TraceRow { id: number; label: string; state: TraceState; pinned: boolean; created_at: string; updated_at: string; logs: number }
export interface TraceData {
  node: { id: number; key: string; title: string };
  live: boolean; last_log_at: string | null;
  pinned: TraceRow[];
  logs: { id: number; seq: number; summary: string; created_at: string; entries: { trace: number; label: string; state: TraceState }[] }[];
  traces: { items: TraceRow[]; total: number; page: number; pages: number; page_size: number };
}

/** Pure: the page numbers to show under a long list (first, last, and two either side of the current one; null marks a gap). */
export function pageWindow(page: number, pages: number): (number | null)[] {
  const keep = new Set<number>([1, pages]);
  for (let i = page - 2; i <= page + 2; i++) if (i >= 1 && i <= pages) keep.add(i);
  const out: (number | null)[] = [];
  let prev = 0;
  for (const n of [...keep].sort((a, b) => a - b)) { if (n - prev > 1) out.push(null); out.push(n); prev = n; }
  return out;
}

const chip = (s: TraceState): HTMLElement => el("span", { class: `tchip t-${s}` }, s);
const traceLine = (id: number, state: TraceState, label: string): HTMLElement =>
  el("div", { class: "tline", "data-hr-type": "row", "data-hr-kind": "trace", "data-hr-key": `T-${id}`, "data-hr-label": `${label} [${state}]` }, el("span", { class: "tid" }, `T-${id}`), chip(state), el("span", { class: "tlabel" }, label));
const fetchTraces = (nodeId: number, page = 1, size = 15): Promise<TraceData> => api<TraceData>(projectApi(`/nodes/${nodeId}/traces?page=${page}&page_size=${size}`));

// ---------- the hover flyout ----------

let box: HTMLElement | null = null;
let shown: { nodeId: number; title: string; row: HTMLElement } | null = null;
let openTimer: number | undefined, closeTimer: number | undefined;
let pinnedOpen = true, paused = false;

function ensureBox(): HTMLElement {
  if (box) return box;
  box = el("div", { id: "trace-flyout", class: "trace-flyout", role: "dialog", "aria-label": "Trace logs", hidden: true });
  box.addEventListener("mouseenter", () => window.clearTimeout(closeTimer));
  box.addEventListener("mouseleave", () => scheduleHide());
  document.body.append(box);
  return box;
}

function place(row: HTMLElement): void {
  const f = ensureBox(), nav = document.getElementById("nav")?.getBoundingClientRect(), r = row.getBoundingClientRect();
  f.style.left = `${Math.round((nav?.right ?? r.right) + 6)}px`;
  const h = f.offsetHeight || window.innerHeight * 0.8;
  f.style.top = `${Math.round(Math.max(8, Math.min(r.top - 8, window.innerHeight - h - 8)))}px`;
}

/** The left-panel hover: the node card, large, instead of the trace logs. The trace logs stay in the Traces pop-up. */
function drawCard(): void {
  if (!shown) return;
  const f = ensureBox(), node = state.data?.nodes.find((n) => n.id === shown!.nodeId);
  if (!node) { f.hidden = true; return; }
  f.classList.add("node-card");
  f.style.setProperty("--nc", STATE_COLOR[node.state] ?? "var(--pending)");
  f.replaceChildren(...nodeCardChildren(node));
  f.hidden = false;
  place(shown.row);
}

async function refresh(): Promise<void> { if (!shown) return; drawCard(); }

function show(nodeId: number, title: string, row: HTMLElement): void {
  window.clearTimeout(closeTimer);
  if (shown?.nodeId === nodeId) return;
  shown = { nodeId, title, row }; paused = false;
  void refresh();
}
function hide(): void { window.clearTimeout(openTimer); shown = null; if (box) box.hidden = true; }
function scheduleHide(): void { window.clearTimeout(openTimer); window.clearTimeout(closeTimer); closeTimer = window.setTimeout(hide, 300); }

/** Called when the page learns of a change (the live link): an open flyout re-reads itself. */
export function refreshTraceFlyout(): void { void refresh(); }

/** Hover (or keyboard focus) on a node row opens its trace logs to the right of the left panel. */
export function attachTraceFlyout(row: HTMLElement, nodeId: number, title: string): void {
  row.addEventListener("mouseenter", () => { window.clearTimeout(closeTimer); window.clearTimeout(openTimer); openTimer = window.setTimeout(() => show(nodeId, title, row), 220); });
  row.addEventListener("mouseleave", () => scheduleHide());
  row.addEventListener("focusin", () => show(nodeId, title, row));
  row.addEventListener("focusout", () => scheduleHide());
}

// ---------- the Traces pop-up: every trace of the node, with pages ----------

export function showTraces(nodeId: number, title: string): void {
  hide();
  let page = 1;
  const view = { render: async (): Promise<HTMLElement> => {
    const d = await fetchTraces(nodeId, page, 15);
    page = d.traces.page;
    const go = (to: number) => () => { page = to; void openPopup(view).catch((e: Error) => snack(e.message, { error: true })); };
    const t = d.traces;
    return el("div", {},
      el("h2", {}, "Traces"), el("div", { class: "meta" }, `${title} · ${t.total} trace${t.total === 1 ? "" : "s"}`),
      ...(t.items.length ? t.items.map((r) => el("div", { class: "trow", "data-hr-type": "row", "data-hr-kind": "trace", "data-hr-key": `T-${r.id}`, "data-hr-label": `${r.label} [${r.state}], ${r.logs} log${r.logs === 1 ? "" : "s"}` },
        el("span", { class: "tid" }, `T-${r.id}`), chip(r.state), r.pinned ? el("span", { class: "tpin", title: "pinned" }, "pinned") : null,
        el("span", { class: "tlabel" }, r.label), el("span", { class: "tmeta" }, `${r.logs} log${r.logs === 1 ? "" : "s"} · ${when(r.updated_at)}`))) : [el("div", { class: "empty" }, "No traces yet.")]),
      el("div", { class: "pager", role: "navigation", "aria-label": "Pages" },
        el("button", { type: "button", disabled: t.page <= 1, onclick: go(t.page - 1) }, "Previous"),
        ...pageWindow(t.page, t.pages).map((n) => n === null ? el("span", { class: "gap" }, "…") : el("button", { type: "button", class: n === t.page ? "primary" : "", "aria-current": n === t.page ? "page" : undefined, onclick: go(n) }, String(n))),
        el("button", { type: "button", disabled: t.page >= t.pages, onclick: go(t.page + 1) }, "Next"),
        el("span", { class: "meta" }, `Page ${t.page} of ${t.pages}`)));
  } };
  void openPopup(view).catch((e: Error) => snack(e.message, { error: true }));
}

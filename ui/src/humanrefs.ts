// Human references. ONE gesture on every surface: hold Ctrl and drag a rectangle. Every registered collector turns
// the rectangle into typed items (text spans, work nodes, edges, chart points, rows, code ranges); text that names nodes or [[terms]] also resolves those items.
// The pick form asks for a title, an optional intent and a fixed comment of 20 to 90 words. The amber Human references button lists every reference as cards
// with source and intent chips, text search, a date range and push filters; a card's Push form asks for a fresh 20 to 90 word clarification and every press counts.
// Only this page writes references (the server checks the page cookie); everything goes in as text, never as HTML.
import { api, el, snack } from "./dom.js";
import { openPopup, closePopup, pushPopup, swapPopup } from "./popup.js";
import { projectApi, state } from "./store.js";
import { MAX_WORDS, MIN_WORDS, resolveNamed, snapshotOf, suggestIntent, words, type ItemType, type PickItem } from "./humanrefs-model.js";
export type { PickItem } from "./humanrefs-model.js";

export type Collector = (rect: DOMRect) => PickItem[];
export interface Reference {
  id: number; uuid: string; title: string; intent: string | null; comment: string; snapshot: string; items: PickItem[]; kept: number[];
  source_surface: string; picked_at: string; qr: string | null; qr_error?: string; details?: Record<string, unknown>; pushes: { sent: number; cancelled: number; last_result: "sent" | "cancelled" | null; last_at: string | null };
  addins?: Addin[];
}
/** A detail added after the pick from the suggest-more drawer (hr-drawer); gathered when it was added. */
export interface Addin { kind: "node" | "ref" | "term" | "decision"; value: string; reason: string; added_at?: string; gathered?: Record<string, unknown> }

const collectors: { surface: string; fn: Collector }[] = [];
/** A surface adds its own collector (the graph canvas, the Definition View, a Stack). The text and data-hr collectors are always on. */
export function registerCollector(surface: string, fn: Collector): void { collectors.push({ surface, fn }); }

const hit = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Elements a renderer tagged with data-hr-type (and data-hr-key, data-hr-kind, data-hr-label): decision rows, questions, trace rows, code lines, commits, findings. */
function taggedItems(rect: DOMRect): PickItem[] {
  const out: PickItem[] = [];
  for (const e of Array.from(document.querySelectorAll<HTMLElement>("[data-hr-type]"))) {
    if (!(e.offsetParent || (e instanceof SVGElement && e.getClientRects().length)) || !hit(rect, e.getBoundingClientRect())) continue;   // an SVG shape has no offsetParent
    const d = e.dataset, type = d.hrType as ItemType;
    if (!["text", "node", "edge", "point", "row", "code"].includes(type)) continue;
    const item: PickItem = { type, label: (d.hrLabel ?? e.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 300) };
    for (const [k, v] of Object.entries(d)) if (k.startsWith("hr") && k !== "hrType" && k !== "hrLabel" && v !== undefined) item[k.slice(2, 3).toLowerCase() + k.slice(3)] = v;
    out.push(item);
  }
  return out;
}

/** Text under the rectangle in the panels and pop-ups: one text item per block, in reading order. */
function textItems(rect: DOMRect): PickItem[] {
  const roots = ["left", "popup-body", "stacks-body", "right", "view-legend"].map((id) => document.getElementById(id)).filter((x): x is HTMLElement => !!x && !!x.offsetParent);
  const blocks = new Map<Element, string[]>();
  for (const root of roots) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const t = n.textContent ?? ""; if (!t.trim()) continue;
      const parent = n.parentElement; if (!parent || parent.closest("[data-hr-type], script, style, button, select, option")) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      if (!Array.from(r.getClientRects()).some((x) => hit(rect, x))) continue;
      const block = parent.closest("p, li, td, th, h1, h2, h3, h4, pre, dd, dt, label, div") ?? parent;
      if (!blocks.has(block)) blocks.set(block, []);
      blocks.get(block)!.push(t.trim().replace(/\s+/g, " "));
    }
  }
  return Array.from(blocks.entries()).slice(0, 60).map(([b, parts]) => ({ type: "text" as const, text: parts.join(" ").slice(0, 2000), surface: b.closest("#left") ? "left-panel" : b.closest("#popup-body") ? "popup" : b.closest("#stacks-body") ? "stack" : "panel" }));
}

/** Where the pick was made (hr-gather-base provenance) and, for charts, the unpicked values per series, so the server can set the pick against the rest
 *  (hr-gather-stats). The server gathers everything else from the database and fixes it with the reference. */
function pickContext(rect: DOMRect): Record<string, unknown> {
  const f = Object.fromEntries(Object.entries(state.filter).filter(([, v]) => v));
  const rest: Record<string, number[]> = {};
  for (const e of Array.from(document.querySelectorAll<HTMLElement>('[data-hr-type="point"]'))) {
    const r = e.getBoundingClientRect(); if (!r.width && !r.height) continue;
    if (hit(rect, r)) continue;   // picked: it is an item, not the rest
    const y = Number(e.dataset.hrY); if (!Number.isFinite(y)) continue;
    const s = e.dataset.hrSeries ?? ""; (rest[s] ??= []).push(y);
  }
  return { view: { tab: state.tab, graph: state.selectedGraph, sheet: state.sheet, chain: state.selectedChain, hash: location.hash || null }, ...(Object.keys(f).length ? { filters: f } : {}), ...(Object.keys(rest).length ? { rest } : {}) };
}

/** The gathered details of a saved reference, one short line per source. */
export function gatheredLines(d: Record<string, unknown> | undefined): string[] {
  if (!d) return [];
  const out: string[] = [], arr = (k: string) => (Array.isArray(d[k]) ? (d[k] as Record<string, unknown>[]) : []);
  for (const r of arr("relations")) out.push(`node ${String(r.node)} [${String(r.state)}] in ${String(r.graph)}: ${String(r.in_degree)} in, ${String(r.out_degree)} out; tasks ${String((r.tasks as { done: number }).done)}/${String((r.tasks as { total: number }).total)}; readings ${String((r.readings as { read: number }).read)}/${String((r.readings as { total: number }).total)} read`);
  for (const h of arr("history")) out.push(h.node ? `history ${String(h.node)}: ${String(h.attempts)} attempts, ${String(h.comments)} comments` : h.code ? `code ${String(h.code)}: ${String(h.attempts)} attempts` : `decision ${String(h.decision)}: ${String(h.comments)} comments, improved ${String(h.improved_by)} times`);
  for (const s of arr("stats")) { const p = s.picked as { count: number; mean: number | null }, r = s.rest as { count: number; mean: number | null }; out.push(`series ${String(s.series)}: ${p.count} picked (mean ${String(p.mean)}) vs ${r.count} others (mean ${String(r.mean)}), share ${String(s.share)}, percentile ${String(s.percentile)}`); }
  for (const x of arr("definitions")) out.push(`definition ${String(x.term)} [${String(x.state)}]: ${String(x.agent_lookups)} agent look-ups, ${String(x.human_lookups)} by you, ${String(x.links)} links`);
  for (const x of arr("findings")) out.push(`finding ${String(x.ref)}: cited by ${(x.cited_by as unknown[]).length} task${(x.cited_by as unknown[]).length === 1 ? "" : "s"}`);
  for (const e of Array.isArray(d.errors) ? (d.errors as string[]) : []) out.push(`not gathered: ${e}`);
  return out;
}

let intentsCache: string[] = [];
async function intents(): Promise<string[]> {
  if (!intentsCache.length) intentsCache = (await api<{ intents: string[] }>(projectApi("/human-refs"))).intents;
  return intentsCache;
}

function counter(area: HTMLTextAreaElement, out: HTMLElement, button: HTMLButtonElement): () => void {
  const update = (): void => { const n = words(area.value), ok = n >= MIN_WORDS && n <= MAX_WORDS; out.textContent = `${n} words (${MIN_WORDS} to ${MAX_WORDS})`; out.className = ok ? "hr-count ok" : "hr-count bad"; button.disabled = !ok; };
  area.addEventListener("input", update); update(); return update;
}

/** The pick form (hr-hover): title, intent (pre-filled only on a clear signal), fixed comment with a live counter, and More (the picked items). */
async function openPickForm(items: PickItem[], surface: string, context: Record<string, unknown>): Promise<void> {
  const all = await intents().catch(() => [] as string[]);
  const first = items[0]!, title = el("input", { class: "hr-title", maxlength: 200, value: String(first.title ?? first.label ?? first.text ?? first.key ?? "Picked items").slice(0, 120) }) as HTMLInputElement;
  const intent = el("select", { class: "hr-intent" }, el("option", { value: "" }, "No intent"), ...all.map((x) => el("option", { value: x }, x))) as HTMLSelectElement;
  intent.value = suggestIntent(items, all);
  const comment = el("textarea", { class: "hr-comment", rows: 5, placeholder: "Why this matters: 20 to 90 words. It is fixed once saved." }) as HTMLTextAreaElement;
  const count = el("span", { class: "hr-count" }), save = el("button", { type: "button", class: "primary" }, "Save reference") as HTMLButtonElement;
  counter(comment, count, save);
  const more = el("details", { class: "hr-more" }, el("summary", {}, `More: ${items.length} picked item${items.length === 1 ? "" : "s"}`), el("pre", { class: "hr-snapshot" }, snapshotOf(items)));
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      const r = await api<Reference>(projectApi("/human-refs"), { method: "POST", body: { title: title.value, intent: intent.value || null, comment: comment.value, snapshot: snapshotOf(items), items, details: context, source_surface: surface, picked_at: new Date().toISOString() } });
      closePopup(); snack(r.qr ? `Saved. Agents read it at ${r.qr}` : `Saved (${r.qr_error ?? "not in the by-human system yet"})`); void refreshBadge();
    } catch (e) { snack((e as Error).message, { error: true }); save.disabled = false; }
  });
  await openPopup({ narrow: true, render: () => el("div", { class: "hr-form" }, el("h2", {}, "New human reference"), el("label", {}, "Title", title), el("label", {}, "Intent", intent), el("label", {}, "Comment", comment), count, more, el("div", { class: "hr-actions" }, save)) });
  comment.focus();
}

/** One Ctrl+drag, any surface. The rectangle is drawn above everything; plain drags, text selection and the canvas are untouched without Ctrl. */
export function wirePicker(): void {
  let start: { x: number; y: number } | null = null, box: HTMLElement | null = null, surface = "page";
  document.addEventListener("mousedown", (ev) => {
    if (!ev.ctrlKey || ev.button !== 0 || !state.slug) return;
    const t = ev.target as HTMLElement; if (t.closest("input, textarea, select, .hr-form")) return;
    ev.preventDefault(); ev.stopPropagation();
    start = { x: ev.clientX, y: ev.clientY }; surface = t.closest("[data-hr-surface]")?.getAttribute("data-hr-surface") ?? (t.closest("#canvas") ? "work-graph" : t.closest("#left") ? "left-panel" : t.closest("#popup-body") ? "popup" : t.closest("#stacks-dialog") ? "stack" : "page");
    // A modal dialog (Stacks, the pop-up) sits in the browser's top layer, above any z-index; a manual popover joins the top layer after it, so the rectangle
    // shows over Stacks too. Without popover support it falls back to a plain fixed box.
    box = el("div", { class: "hr-rect", popover: "manual" }); document.body.append(box);
    try { box.showPopover(); } catch { /* no popover support: the fixed box still shows outside modals */ }
  }, true);
  document.addEventListener("mousemove", (ev) => {
    if (!start || !box) return;
    const l = Math.min(start.x, ev.clientX), t = Math.min(start.y, ev.clientY);
    box.style.setProperty("--l", `${l}px`); box.style.setProperty("--t", `${t}px`); box.style.setProperty("--w", `${Math.abs(ev.clientX - start.x)}px`); box.style.setProperty("--h", `${Math.abs(ev.clientY - start.y)}px`);
  }, true);
  document.addEventListener("mouseup", (ev) => {
    if (!start || !box) return;
    const rect = new DOMRect(Math.min(start.x, ev.clientX), Math.min(start.y, ev.clientY), Math.abs(ev.clientX - start.x), Math.abs(ev.clientY - start.y));
    box.remove(); box = null; start = null;
    if (rect.width < 6 && rect.height < 6) return;
    ev.preventDefault(); ev.stopPropagation();
    let items: PickItem[] = [];
    for (const c of collectors) { try { items.push(...c.fn(rect)); } catch { /* one surface failing never stops the pick */ } }
    items.push(...taggedItems(rect), ...textItems(rect));
    items.push(...resolveNamed(items, (state.data?.nodes ?? []).map((n) => ({ key: n.key, title: n.title, state: n.state, graph: n.graph }))));
    items = items.slice(0, 500);
    if (!items.length) { snack("Nothing pickable inside the rectangle"); return; }
    void openPickForm(items, surface, pickContext(rect));
  }, true);
}

// ---------------------------------------------------------------- the panel (hr-panel)
const filters = { source: "", intent: "", q: "", from: "", to: "", pushed: "" };

export async function refreshBadge(): Promise<void> {
  const b = document.getElementById("hr-badge"); if (!b || !state.slug) return;
  try { const r = await api<{ references: Reference[] }>(projectApi("/human-refs")); const presses = r.references.reduce((s, x) => s + x.pushes.sent + x.pushes.cancelled, 0); b.textContent = String(presses); b.hidden = presses === 0; } catch { /* the badge stays */ }
}

/** The add-ins of a reference, one line each: what was added, why, and what was gathered for it. */
export function addinLines(addins: Addin[] | undefined): string[] {
  return (addins ?? []).map((a) => { const g = gatheredLines(a.gathered); return `${a.kind} ${a.value}${a.reason ? ` (${a.reason})` : ""}${g.length ? `: ${g.join("; ")}` : ""}`; });
}

function card(r: Reference): HTMLElement {
  const reply = r.pushes.sent ? "sent" : r.pushes.cancelled ? "cancelled only" : "not sent", gathered = [...gatheredLines(r.details), ...addinLines(r.addins).map((l) => `added: ${l}`)];
  return el("article", { class: "hr-card" },
    el("header", {}, el("strong", {}, r.title), r.intent ? el("span", { class: "hr-chip" }, r.intent) : null, el("span", { class: "hr-chip src" }, r.source_surface)),
    el("p", { class: "hr-comment-text" }, r.comment),
    el("p", { class: "hr-meta" }, `picked ${r.picked_at.replace("T", " ").slice(0, 16)} · ${r.items.length} items · push presses ${r.pushes.sent + r.pushes.cancelled} (${reply})${r.qr ? ` · ${r.qr}` : ""}`),
    gathered.length ? el("details", { class: "hr-more" }, el("summary", {}, `Gathered: ${gathered.length} detail${gathered.length === 1 ? "" : "s"}`), el("ul", { class: "hr-gathered" }, ...gathered.map((g) => el("li", {}, g)))) : null,
    el("div", { class: "hr-actions" }, el("button", { type: "button", onclick: () => void pushPopup(drawerView(r.id)) }, "Suggest more"), el("button", { type: "button", onclick: () => void swapPopup(pushView(r)) }, "Push to the Creator")));
}

/** The suggest-more drawer (hr-drawer): the reference on the left, a drawer on the right with what its pick did not gather (unpicked neighbours, DOC~UUIDs and
 *  [[terms]] named in the picked text). Add gathers that one detail now and appends it as an add-in; the pick's own details stay fixed. A manual row adds any
 *  node, DOC~UUID, term or decision by name. */
function drawerView(id: number): { render: () => Promise<HTMLElement>; live: boolean } {
  const view = {
    live: false,
    render: async (): Promise<HTMLElement> => {
      const s = await api<{ reference: Reference; suggestions: Addin[] }>(projectApi(`/human-refs/${id}/suggestions`)), r = s.reference;
      const add = async (kind: string, value: string, reason: string, b?: HTMLButtonElement): Promise<void> => {
        if (b) b.disabled = true;
        try { await api<Reference>(projectApi(`/human-refs/${id}/addins`), { method: "POST", body: { kind, value, reason } }); snack(`Added ${kind} ${value}`); void swapPopup(drawerView(id)); }
        catch (e) { snack((e as Error).message, { error: true }); if (b) b.disabled = false; }
      };
      const kind = el("select", {}, ...["node", "ref", "term", "decision"].map((k) => el("option", { value: k }, k))) as HTMLSelectElement;
      const value = el("input", { placeholder: "node key, DOC~UUID, term or decision" }) as HTMLInputElement;
      const manual = el("button", { type: "button" }, "Add") as HTMLButtonElement;
      manual.addEventListener("click", () => { if (value.value.trim()) void add(kind.value, value.value.trim(), "added by name", manual); });
      const added = addinLines(r.addins);
      return el("div", { class: "hr-drawer-wrap" },
        el("section", { class: "hr-drawer-main" },
          el("h2", {}, r.title), el("p", { class: "hr-comment-text" }, r.comment),
          el("h3", {}, `Gathered at the pick (${gatheredLines(r.details).length})`), el("ul", { class: "hr-gathered" }, ...gatheredLines(r.details).map((g) => el("li", {}, g))),
          el("h3", {}, `Added later (${added.length})`), added.length ? el("ul", { class: "hr-gathered" }, ...added.map((g) => el("li", {}, g))) : el("p", { class: "hr-empty" }, "Nothing added yet.")),
        el("aside", { class: "hr-drawer", "aria-label": "Suggested details" },
          el("h3", {}, `Suggested (${s.suggestions.length})`),
          ...(s.suggestions.length ? s.suggestions.map((x) => { const b = el("button", { type: "button", class: "primary" }, "Add") as HTMLButtonElement; b.addEventListener("click", () => void add(x.kind, x.value, x.reason, b)); return el("div", { class: "hr-sugg" }, el("span", { class: "hr-chip" }, x.kind), el("strong", {}, x.value), el("span", { class: "hr-meta" }, x.reason), b); }) : [el("p", { class: "hr-empty" }, "Nothing more to suggest for this pick.")]),
          el("h3", {}, "Add by name"), el("div", { class: "hr-sugg" }, kind, value, manual)));
    },
  };
  return view;
}

function histogram(refs: Reference[]): HTMLElement {
  const days = new Map<string, number>(); for (const r of refs) { const d = r.picked_at.slice(0, 10); days.set(d, (days.get(d) ?? 0) + 1); }
  const max = Math.max(1, ...days.values());
  return el("div", { class: "hr-hist", "aria-label": "Picks per day" }, ...Array.from(days.entries()).sort().map(([d, n]) => el("span", { class: `hr-bar h${Math.ceil((n / max) * 4)}`, title: `${d}: ${n}`, "data-hr-type": "point", "data-hr-series": "picks per day", "data-hr-x": d, "data-hr-y": String(n) })));
}

function listView(): { render: () => Promise<HTMLElement>; live: boolean } {
  return {
    live: false,
    render: async () => {
      const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
      const [all, shown] = await Promise.all([api<{ intents: string[]; references: Reference[] }>(projectApi("/human-refs")), api<{ references: Reference[] }>(projectApi(`/human-refs${qs ? `?${qs}` : ""}`))]);
      const sources = Array.from(new Set(all.references.map((r) => r.source_surface))).sort();
      const chip = (key: keyof typeof filters, value: string, label: string): HTMLElement => el("button", { type: "button", class: `hr-chip${filters[key] === value ? " on" : ""}`, onclick: () => { filters[key] = filters[key] === value ? "" : value; void swapPopup(listView()); } }, label);
      const search = el("input", { type: "search", placeholder: "Search comment, title and snapshot", value: filters.q }) as HTMLInputElement;
      search.addEventListener("change", () => { filters.q = search.value; void swapPopup(listView()); });
      const date = (key: "from" | "to"): HTMLInputElement => { const i = el("input", { type: "date", value: filters[key].slice(0, 10) }) as HTMLInputElement; i.addEventListener("change", () => { filters[key] = i.value ? (key === "from" ? `${i.value}T00:00:00Z` : `${i.value}T23:59:59Z`) : ""; void swapPopup(listView()); }); return i; };
      return el("div", { class: "hr-panel" },
        el("h2", {}, `Human references (${shown.references.length} of ${all.references.length})`),
        el("div", { class: "hr-filters" }, el("span", {}, "Source"), ...sources.map((s) => chip("source", s, s))),
        el("div", { class: "hr-filters" }, el("span", {}, "Intent"), ...all.intents.map((i) => chip("intent", i, i)), chip("intent", "none", "No intent")),
        el("div", { class: "hr-filters" }, el("span", {}, "Push"), chip("pushed", "never", "Not sent"), chip("pushed", "sent", "Sent"), chip("pushed", "cancelled-only", "Cancelled only")),
        el("div", { class: "hr-filters" }, search, el("label", {}, "From", date("from")), el("label", {}, "To", date("to"))),
        histogram(all.references),
        ...(shown.references.length ? shown.references.map(card) : [el("p", { class: "hr-empty" }, all.references.length ? "No reference matches these filters." : "No references yet. Hold Ctrl and drag a rectangle over anything on the page.")]));
    },
  };
}

/** The Push form (hr-push-ui): a fresh clarification of 20 to 90 words; Send and Cancel are both presses and both are counted. */
function pushView(r: Reference): { render: () => HTMLElement } {
  return {
    render: () => {
      const area = el("textarea", { class: "hr-comment", rows: 5, placeholder: "What you want the Creator to do with it: 20 to 90 words" }) as HTMLTextAreaElement;
      const count = el("span", { class: "hr-count" }), send = el("button", { type: "button", class: "primary" }, "Send to the Creator") as HTMLButtonElement;
      counter(area, count, send);
      const press = async (cancel?: string): Promise<void> => {
        try {
          const p = await api<{ result: string; reason: string; presses: number }>(projectApi(`/human-refs/${r.id}/push`), { method: "POST", body: { clarification: area.value, ...(cancel !== undefined ? { cancel } : {}) } });
          snack(p.result === "sent" ? `Sent to the Creator (press ${p.presses})` : `Cancelled: ${p.reason} (press ${p.presses})`); void refreshBadge(); void swapPopup(listView());
        } catch (e) { snack((e as Error).message, { error: true }); }
      };
      send.addEventListener("click", () => void press());
      return el("div", { class: "hr-form" }, el("h2", {}, `Push: ${r.title}`), el("p", { class: "hr-comment-text" }, r.comment), area, count,
        el("div", { class: "hr-actions" }, send, el("button", { type: "button", onclick: () => void press("cancelled by the human") }, "Cancel (counted)")));
    },
  };
}

export function wireHumanRefsPanel(): void {
  const btn = document.getElementById("btn-human-refs"); if (!btn) return;
  btn.addEventListener("click", () => void openPopup(listView()));
  void refreshBadge();
}

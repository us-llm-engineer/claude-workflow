// The node card shared by the canvas hover and the left-panel hover: what a Work node IS, large and calm. Not the attempt log, not the trace logs.
import { el } from "./dom.js";
import { describeParts } from "./describe.js";
import { state, when, type WorkNode } from "./store.js";

/** The progress bar: the width goes in through a CSS variable set from script, never an inline style attribute (el() forbids it). */
const bar = (pct: number): HTMLElement => { const fill = el("i", {}); fill.style.setProperty("--w", `${pct}%`); return el("div", { class: "nc-bar" }, fill); };
const fact = (k: string, v: string): HTMLElement => el("div", { class: "nc-fact" }, el("span", { class: "nc-fk" }, k), el("span", { class: "nc-fv" }, v));

export const STATE_COLOR: Record<string, string> = { pending: "var(--pending)", active: "var(--active)", blocked: "var(--blocked)", paused: "var(--paused)", done: "var(--done)", rejected: "var(--rejected)", superseded: "var(--superseded)" };

/** The children of a node card (band and body). The caller sets --nc on the container to STATE_COLOR[node.state]. */
export function nodeCardChildren(node: WorkNode): HTMLElement[] {
  const graph = state.data?.graphs.find((g) => g.key === node.graph);
  const pct = Math.max(0, Math.min(100, Math.round(node.percent ?? 0)));
  const chips = [...node.tags.slice(0, 3).map((t) => el("span", { class: "nc-chip" }, t)), ...(node.tags.length > 3 ? [el("span", { class: "nc-chip" }, `+${node.tags.length - 3}`)] : [])]
;
  return [
    el("div", { class: "nc-band" }),
    el("div", { class: "nc-body" },
      el("div", { class: "nc-head" }, el("div", { class: "nc-title" }, node.title), el("span", { class: "nc-state" }, node.state)),
      ...(graph ? [el("div", { class: "nc-graph" }, graph.title)] : []),
      bar(pct),
      el("div", { class: "nc-count" }, node.items ? `${node.done_items} of ${node.items} tasks done \u00b7 ${pct}%` : "No tasks yet"),
      ...describeParts(node.description).map((p) => el("div", {}, el("div", { class: "nc-label" }, p.label), el("div", { class: "nc-text" }, p.body))),
      ...(node.soon ? [el("div", {}, el("div", { class: "nc-label" }, "Soon"), el("div", { class: "nc-text" }, node.soon))] : []),
      ...(node.red.length ? [el("div", {}, el("div", { class: "nc-label warn" }, "Red"), ...node.red.slice(0, 2).map((r) => el("div", { class: "nc-red" }, r.reason)), ...(node.red.length > 2 ? [el("div", { class: "nc-count" }, `+${node.red.length - 2} more`)] : []))] : []),
      el("div", { class: "nc-facts" },
        fact("Last activity", node.last_activity ? when(node.last_activity) : "none yet"),
        ...(node.ref_count !== undefined ? [fact("References", String(node.ref_count))] : []),
        ...(node.marks.length ? [fact("Decisions", String(node.marks.length))] : []),
        ...(node.loop && node.loop > 1 ? [fact("Loop", String(node.loop))] : []),
        ...(node.recovery ? [fact("Kind", "recovery work")] : []),
        ...(node.deadline ? [fact(`${node.deadline.kind} due`, node.deadline.due_at.slice(0, 10))] : [])),
      ...(chips.length ? [el("div", { class: "nc-chips" }, ...chips)] : []),
    ),
  ];
}

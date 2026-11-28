// Reading references and their gaps, drawn the same way everywhere (the node card's task list and the node pop-up).
// A Reading reference is a source that is present in the system; a GAP is a source that is still missing for a topic. A gap is drawn as a reading row in red. A task may have many of both.
import { el } from "./dom.js";
import type { Reading, ReadingGap, ReadTouch, Step } from "./store.js";

/** The hover text of a Reading reference: its last reads and verifies, newest first (time, who, READ or VERIFY, passed or failed). */
export const traceText = (t: ReadTouch[] | undefined): string => (t && t.length ? t.map((x) => `${x.at.replace("T", " ").slice(0, 19)}  ${x.peer ?? "unattributed"}  ${x.verb.toUpperCase()}  ${x.ok ? "ok" : "failed"}`).join("\n") : "Not read yet: no read or verify of this passage on record");

export const gapRow = (g: ReadingGap): HTMLElement =>
  el("div", { class: "reading gap", "data-gap": String(g.id) }, el("span", { class: "gap-tag" }, "\u26a0 MISSING SOURCE"), el("span", { class: "reading-title" }, g.title));
export const readingRow = (r: Reading): HTMLElement =>
  el("div", { class: `reading ${r.read ? "done" : "open"}`, "data-reading": String(r.id), title: traceText(r.trace) }, el("span", { class: "reading-line" }, el("span", { class: "reading-mark" }, r.read ? "\u2713" : "\u25cb"), el("span", { class: "reading-title" }, r.title)), el("code", { class: "reading-addr" }, r.address));

/** The Reading references of ONE atomic task, with its gaps in red after them. */
export function readingsList(rd: Reading[], gaps: ReadingGap[] = []): HTMLElement {
  if (!rd.length && !gaps.length) return el("div", { class: "readings none" }, "No Reading references");
  return el("div", { class: "readings" },
    el("div", { class: "readings-head" }, `Reading references: ${rd.filter((r) => r.read).length} of ${rd.length} read${gaps.length ? `, ${gaps.length} missing` : ""}`),
    ...rd.map(readingRow), ...gaps.map(gapRow));
}

/** Every task's Reading references and gaps for the node pop-up: the sources present, then the missing ones in red, under the task they belong to. */
export function nodeReadings(steps: Step[]): HTMLElement {
  const rd = steps.flatMap((s) => s.readings ?? []), gaps = steps.flatMap((s) => s.gaps ?? []);
  const head = `Reading references (${rd.length}${gaps.length ? `, ${gaps.length} missing` : ""})`;
  const withAny = steps.filter((s) => (s.readings?.length ?? 0) + (s.gaps?.length ?? 0) > 0);
  return el("div", { class: "box readings-box" }, el("h3", {}, head),
    ...(withAny.length ? withAny.map((s) => el("div", { class: "readings-task" }, el("div", { class: "meta" }, s.title), ...(s.readings ?? []).map(readingRow), ...(s.gaps ?? []).map(gapRow))) : [el("div", { class: "meta" }, "No Reading references or gaps yet")]));
}

/** One red line on the node card when the node misses sources; the rows themselves sit under their task (that dropdown opens by itself when there is a gap). Null when there is none. */
export function nodeGaps(steps: Step[]): HTMLElement | null {
  const n = steps.reduce((a, s) => a + (s.gaps?.length ?? 0), 0);
  return n ? el("div", { class: "node-gaps" }, `\u26a0 ${n} missing source${n === 1 ? "" : "s"}: see the atomic tasks below`) : null;
}

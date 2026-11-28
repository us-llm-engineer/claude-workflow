// The bottom-left round buttons in one dock with an UP arrow. The real buttons are MOVED, never copied: between the dock and the panel behind the arrow, so every
// handler, badge and dot keeps working. The room is the width of the left panel. The panel lists ONLY the buttons that do not fit (each with its label and a hint); the arrow carries their count.
// The panel and the dock appear with a transition (fade and rise, rows one after another), not by popping in.
import { DOCK_ITEMS, fit } from "./dock-model.js";

const make = (tag: string, cls: string, text = ""): HTMLElement => { const e = document.createElement(tag); e.className = cls; if (text) e.textContent = text; return e; };

export function mountDock(): void {
  if (document.getElementById("dock")) return;
  const buttons = DOCK_ITEMS.map((d) => ({ d, b: document.getElementById(d.id) })).filter((x): x is { d: (typeof DOCK_ITEMS)[number]; b: HTMLElement } => !!x.b);
  if (buttons.length < 3) return;
  for (const { d, b } of buttons) b.style.setProperty("--c", d.hue);   // each bubble keeps its own tint in the dock and in the panel
  const dock = make("div", ""); dock.id = "dock"; dock.setAttribute("role", "toolbar"); dock.setAttribute("aria-label", "Activity, trash and logs");
  const up = document.createElement("button"); up.type = "button"; up.id = "dock-more"; up.className = "dock-more"; up.setAttribute("aria-haspopup", "true"); up.setAttribute("aria-expanded", "false");
  const arrow = make("span", "dock-arrow", "▴"); arrow.setAttribute("aria-hidden", "true"); const count = make("span", "dock-count"); up.append(arrow, count);
  const panel = make("div", "dock-panel"); panel.id = "dock-panel"; panel.setAttribute("role", "group"); panel.setAttribute("aria-label", "More buttons"); panel.inert = true; panel.setAttribute("aria-hidden", "true");
  const head = make("div", "dock-panel-head"), list = make("div", "dock-list"); panel.append(head, list);
  document.body.append(dock, panel);
  for (const { b } of buttons) dock.append(b);
  dock.append(up);

  let before = "";   // which buttons were behind the arrow at the last layout: the panel is rebuilt only when that changes
  const layout = (): void => {
    for (const { b } of buttons) if (b.parentElement !== dock) dock.insertBefore(b, up);   // all in the dock to measure their natural widths
    up.hidden = false;
    const left = document.getElementById("left"), room = Math.min(left ? left.clientWidth : innerWidth, innerWidth) - 16;
    const gap = parseFloat(getComputedStyle(dock).columnGap) || 12;
    const shown = fit(buttons.map(({ b }) => b.offsetWidth || 54), Math.max(room, 0), gap, up.offsetWidth || 54);
    const waiting = buttons.slice(Math.max(0, shown)).map((x) => x.d), key = waiting.map((d) => d.id).join(",");   // only the buttons that exist and do not fit
    const changed = key !== before; before = key;
    const rows = waiting.map((d, i) => {
      const b = buttons.find((x) => x.d.id === d.id)!.b, row = make("div", "dock-row"); row.style.setProperty("--i", String(i));
      const text = make("div", "dock-text"); text.append(make("span", "dock-label", d.label), make("span", "dock-hint", d.hint));
      if (changed) { b.classList.add("just-moved"); setTimeout(() => b.classList.remove("just-moved"), 400); }
      row.append(b, text); return row;
    });
    list.replaceChildren(...rows);   // rebuilt from scratch: only the buttons that wait behind the arrow, never a row for one that is in view
    up.hidden = waiting.length === 0; count.textContent = waiting.length ? `+${waiting.length}` : "";
    up.title = waiting.length ? `${waiting.length} more behind the arrow: ${waiting.map((d) => d.label).join(", ")}` : "";
    up.setAttribute("aria-label", waiting.length ? `Show ${waiting.length} more buttons` : "More buttons");
    head.replaceChildren(make("span", "dock-title", "More tools"), make("span", "dock-chip", String(waiting.length)));
    if (!waiting.length) setOpen(false);
    dock.classList.add("ready");
  };
  const relayout = (() => { let queued = false; return () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; layout(); }); }; })();
  const left = document.getElementById("left"); if (left) new ResizeObserver(relayout).observe(left);
  window.addEventListener("resize", relayout); void document.fonts?.ready.then(relayout);

  function setOpen(open: boolean): void {
    if (open) { const r = up.getBoundingClientRect(); panel.style.setProperty("--dock-left", `${Math.max(8, r.left)}px`); panel.style.setProperty("--dock-bottom", `${innerHeight - r.top + 10}px`); }
    panel.classList.toggle("open", open); panel.inert = !open; panel.setAttribute("aria-hidden", String(!open)); up.setAttribute("aria-expanded", String(open));
    if (open) setTimeout(() => panel.querySelector<HTMLElement>(".dock-row button")?.focus({ preventScroll: true }), 120);
  }
  up.addEventListener("click", (e) => { e.stopPropagation(); setOpen(!panel.classList.contains("open")); });
  // Pressing a button in the panel does its job and closes the panel.
  panel.addEventListener("click", (e) => { if ((e.target as HTMLElement).closest(".dock-row button, .dock-text")) setTimeout(() => setOpen(false), 0); });
  document.addEventListener("pointerdown", (e) => { if (panel.classList.contains("open") && !panel.contains(e.target as Node) && !up.contains(e.target as Node)) setOpen(false); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && panel.classList.contains("open")) { setOpen(false); up.focus(); } }, true);
  layout();
}

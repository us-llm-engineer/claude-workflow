// The project buttons as two-line cards with a priority bar. The real buttons stay where main.ts bound them (same ids); this dresses
// them as cards, MEASURES the room the row has, keeps the cards that fit in view and moves the rest behind a down arrow that says how many are inside. The arrow opens a panel with EVERY item as a
// full card (with its hint); the ones that are currently behind the arrow are marked. A card in the panel presses the real button. Re-measured on resize and when the push counter changes.
import { BAR_ITEMS, RULES_BUTTON, fit } from "./barcards-model.js";

const make = (tag: string, cls: string, text = ""): HTMLElement => { const e = document.createElement(tag); e.className = cls; if (text) e.textContent = text; return e; };

function dress(btn: HTMLElement, glyph: string, title: string, sub: string): void {
  const badge = btn.querySelector<HTMLElement>("#hr-badge");   // the push counter lives in the Human references button: keep it, the page updates it by id
  btn.classList.add("bar-card");
  const icon = make("span", "bc-icon", glyph); icon.setAttribute("aria-hidden", "true");
  const text = make("span", "bc-text"); text.append(make("span", "bc-title", title), make("span", "bc-sub", sub));
  btn.replaceChildren(icon, text); if (badge) btn.append(badge);
}

export function mountBarCards(): void {
  const nav = document.getElementById("tools"); if (!nav || document.getElementById("bar-more")) return;
  const rules = document.getElementById(RULES_BUTTON.id); if (rules) dress(rules, RULES_BUTTON.glyph, RULES_BUTTON.title, RULES_BUTTON.sub);
  const buttons = BAR_ITEMS.map((it) => { const b = document.getElementById(it.id); if (b) dress(b, it.glyph, it.title, it.sub); return b; }).filter((b): b is HTMLElement => !!b);

  const more = document.createElement("button"); more.type = "button"; more.id = "bar-more"; more.className = "bar-card bar-more";
  more.setAttribute("aria-haspopup", "true"); more.setAttribute("aria-expanded", "false");
  const icon = make("span", "bc-icon", "▾"); icon.setAttribute("aria-hidden", "true"); const count = make("span", "bc-count");
  more.append(icon, count); nav.append(more);

  const panel = make("div", "vg-panel bar-panel"); panel.hidden = true; panel.setAttribute("role", "menu"); panel.setAttribute("aria-label", "Project views");
  const head = make("div", "bar-panel-head"); panel.append(head);
  const tiles = new Map<string, HTMLButtonElement>();
  for (const it of BAR_ITEMS) {
    const t = document.createElement("button"); t.type = "button"; t.className = "vg-tile"; t.dataset.id = it.id; t.setAttribute("role", "menuitem");
    const g = make("span", "vg-glyph", it.glyph); g.setAttribute("aria-hidden", "true");
    t.append(g, make("span", "vg-title", it.title), make("span", "vg-hint", it.hint));
    t.addEventListener("click", (e) => { e.stopPropagation(); setOpen(false); document.getElementById(it.id)?.click(); });
    tiles.set(it.id, t); panel.append(t);
  }

  /** Measure every card at its natural width, then decide how many stay in view. */
  const layout = (): void => {
    for (const b of buttons) b.classList.remove("bar-hidden");
    more.hidden = false;
    const gap = parseFloat(getComputedStyle(nav).columnGap) || 8;
    const shown = fit(buttons.map((b) => b.offsetWidth), nav.clientWidth, gap, more.offsetWidth);
    buttons.forEach((b, i) => { b.classList.toggle("bar-hidden", i >= shown); tiles.get(b.id)?.classList.toggle("behind", i >= shown); });
    const hidden = buttons.length - shown;
    more.hidden = hidden === 0; count.textContent = hidden ? `+${hidden}` : "";
    more.title = hidden ? `${hidden} more behind the arrow: ${buttons.slice(shown).map((b) => b.id === "btn-human-refs" ? "Human references" : b.querySelector(".bc-title")?.textContent).join(", ")}` : "Every project view";
    more.setAttribute("aria-label", hidden ? `Show ${hidden} more project views` : "Show every project view");
    head.textContent = hidden ? `${hidden} of ${buttons.length} do not fit in the bar and wait here` : "Every project view";
  };
  const relayout = (() => { let queued = false; return () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; layout(); }); }; })();
  new ResizeObserver(relayout).observe(nav); window.addEventListener("resize", relayout);
  const badge = document.getElementById("hr-badge"); if (badge) new MutationObserver(relayout).observe(badge, { childList: true, characterData: true, subtree: true, attributes: true });
  void document.fonts?.ready.then(relayout);
  layout();

  const place = (): void => {
    const r = more.getBoundingClientRect(), w = panel.offsetWidth || 0;
    panel.style.setProperty("--vg-left", `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`); panel.style.setProperty("--vg-top", `${r.bottom + 8}px`);
  };
  function setOpen(open: boolean): void {
    panel.hidden = !open; more.setAttribute("aria-expanded", String(open));
    if (open) { if (!panel.isConnected) document.body.append(panel); place(); (panel.querySelector<HTMLButtonElement>(".vg-tile.behind") ?? panel.querySelector<HTMLButtonElement>(".vg-tile"))?.focus(); }
  }
  more.addEventListener("click", (e) => { e.stopPropagation(); setOpen(panel.hidden); });
  window.addEventListener("resize", () => { if (!panel.hidden) place(); });
  panel.addEventListener("keydown", (e) => {
    const all = [...panel.querySelectorAll<HTMLButtonElement>(".vg-tile")], at = all.indexOf(document.activeElement as HTMLButtonElement);
    const step = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: 3, ArrowUp: -3 } as Record<string, number>)[e.key];
    if (step !== undefined && at >= 0) { e.preventDefault(); all[Math.max(0, Math.min(all.length - 1, at + step))]!.focus(); }
  });
  document.addEventListener("pointerdown", (e) => { if (!panel.hidden && !panel.contains(e.target as Node) && !more.contains(e.target as Node)) setOpen(false); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { setOpen(false); more.focus(); } }, true);
}

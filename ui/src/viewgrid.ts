// The "Show" drop-down as a grid of tiles, three to a row. The <select id="f-view"> stays in the page, hidden, so
// every reader of its value keeps working; a tile sets it and fires its change event. The Definition View is one of the tiles.
interface Tile { value: string; title: string; hint: string; glyph: string; badge?: string }

const TILES: Record<string, { hint: string; glyph: string }> = {
  both: { hint: "Recovery work beside the build plan", glyph: "◐" },
  targets: { hint: "Recovery nodes and what they point at", glyph: "◎" },
  plan: { hint: "Only the planned build", glyph: "▦" },
  original: { hint: "The original idea graphs", glyph: "✦" },
  research: { hint: "Idea-implementation research", glyph: "⚛" },
  experiment: { hint: "Experiment graphs", glyph: "⚗" },
  links: { hint: "Graphs linked to each other", glyph: "⛓" },
};

/** Pure: the tiles for a list of select options, with the Definition View added last. */
export function tilesFor(options: { value: string; label: string }[]): Tile[] {
  return [
    ...options.map((o) => ({ value: o.value, title: o.label, hint: TILES[o.value]?.hint ?? "", glyph: TILES[o.value]?.glyph ?? "□" })),
  ];
}

export function mountViewGrid(): void {
  const select = document.getElementById("f-view") as HTMLSelectElement | null;
  if (!select || document.getElementById("view-grid")) return;
  const tiles = tilesFor([...select.options].map((o) => ({ value: o.value, label: o.textContent ?? o.value })));
  const wrap = document.createElement("div"); wrap.id = "view-grid";
  const toggle = document.createElement("button"); toggle.type = "button"; toggle.className = "vg-toggle"; toggle.setAttribute("aria-haspopup", "true"); toggle.setAttribute("aria-expanded", "false");
  const panel = document.createElement("div"); panel.className = "vg-panel"; panel.hidden = true; panel.setAttribute("role", "menu"); panel.setAttribute("aria-label", "Choose what to show");
  const label = (v: string): string => tiles.find((t) => t.value === v)?.title ?? v;
  const paint = (): void => { toggle.textContent = `▦  ${label(select.value)}  ▾`; for (const b of panel.querySelectorAll<HTMLButtonElement>(".vg-tile")) b.setAttribute("aria-pressed", String(b.dataset.value === select.value)); };
  // The panel lives on <body> and is placed from the toggle's box, so no parent clips it or stacks the round buttons above it, and it never runs past the window edge.
  const place = (): void => {
    const r = toggle.getBoundingClientRect(), w = panel.offsetWidth || 0;
    panel.style.setProperty("--vg-left", `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`); panel.style.setProperty("--vg-top", `${r.bottom + 8}px`);
  };
  const setOpen = (open: boolean): void => {
    panel.hidden = !open; toggle.setAttribute("aria-expanded", String(open));
    if (open) { if (!panel.isConnected) document.body.append(panel); place(); (panel.querySelector<HTMLButtonElement>('.vg-tile[aria-pressed="true"]') ?? panel.querySelector<HTMLButtonElement>(".vg-tile"))?.focus(); }
  };
  window.addEventListener("resize", () => { if (!panel.hidden) place(); });
  tiles.forEach((t, i) => {
    const b = document.createElement("button"); b.type = "button"; b.className = "vg-tile"; b.dataset.value = t.value; b.setAttribute("role", "menuitem"); b.style.setProperty("--i", String(i));
    const g = document.createElement("span"); g.className = "vg-glyph"; g.textContent = t.glyph; g.setAttribute("aria-hidden", "true");
    const n = document.createElement("span"); n.className = "vg-title"; n.textContent = t.title;
    const h = document.createElement("span"); h.className = "vg-hint"; h.textContent = t.hint;
    b.append(g, n, h); if (t.badge) { const x = document.createElement("span"); x.className = "vg-badge"; x.textContent = t.badge; b.append(x); }
    b.addEventListener("click", (e) => {
      e.stopPropagation(); setOpen(false);
      if (select.value !== t.value) { select.value = t.value; select.dispatchEvent(new Event("change", { bubbles: true })); }
      paint();
    });
    panel.append(b);
  });
  panel.addEventListener("keydown", (e) => {
    const all = [...panel.querySelectorAll<HTMLButtonElement>(".vg-tile")], at = all.indexOf(document.activeElement as HTMLButtonElement);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 3, ArrowUp: -3 }[e.key as "ArrowRight"];
    if (step !== undefined && at >= 0) { e.preventDefault(); all[Math.max(0, Math.min(all.length - 1, at + step))]!.focus(); }
    if (e.key === "Escape") { e.stopPropagation(); setOpen(false); toggle.focus(); }
  });
  toggle.addEventListener("click", (e) => { e.stopPropagation(); setOpen(panel.hidden); });
  // An outside press closes it. pointerdown on the capture phase: the canvas and other widgets stop clicks from bubbling, which is why a plain click listener never fired. Esc closes it from anywhere.
  document.addEventListener("pointerdown", (e) => { if (!panel.hidden && !wrap.contains(e.target as Node) && !panel.contains(e.target as Node)) setOpen(false); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { setOpen(false); toggle.focus(); } }, true);
  select.addEventListener("change", paint);
  select.hidden = true; select.after(wrap); wrap.append(toggle); paint();
}

// The throbber: a thick ring that fills up gradually over 1.2 s, shown in the left-hand panel when More >> is pressed on a zoomed-out card, then the graph opens. Esc cancels.
// High-visibility colours on purpose: amber on a dark, blurred backdrop, a pale track and a white percentage in the middle. The pure part first (tested), then the overlay.
export const THROB_MS = 1200;
/** Pure: how far along (0 to 1) after `elapsed` milliseconds of `ms`. Linear, so the ring tells the time honestly. */
export const progressAt = (elapsed: number, ms: number = THROB_MS): number => (ms > 0 ? Math.max(0, Math.min(1, elapsed / ms)) : 1);
/** Pure: the number shown in the middle. */
export const percentText = (p: number): string => `${Math.round(Math.max(0, Math.min(1, p)) * 100)}%`;

/** Pure: does a move of the left panel from graph `current` to graph `next` get the throbber? Every move to a DIFFERENT Work graph does; going to the list (null) or to the graph already shown does not. */
export const needsThrobber = (current: string | null, next: string | null): boolean => next !== null && next !== current;

let active: { cancel: () => void } | null = null;

/** Fills a ring over `ms` on top of `host` (the left panel), then calls onDone. Returns a function that cancels it (onDone is not called). A second call replaces the first. */
export function showThrobber(host: HTMLElement, label: string, onDone: () => void, ms: number = THROB_MS): () => void {
  active?.cancel();
  const box = document.createElement("div"); box.id = "throb"; box.setAttribute("role", "progressbar"); box.setAttribute("aria-valuemin", "0"); box.setAttribute("aria-valuemax", "100"); box.setAttribute("aria-label", label);
  const wrap = document.createElement("div"); wrap.className = "throb-wrap";
  const ring = document.createElement("div"); ring.className = "throb-ring"; const pct = document.createElement("span"); pct.className = "throb-pct"; wrap.append(ring, pct);   // the number sits beside the ring, not inside it: the ring's mask would hide it
  const text = document.createElement("div"); text.className = "throb-label"; text.textContent = label;
  const hint = document.createElement("div"); hint.className = "throb-hint"; hint.textContent = "Esc to cancel";
  box.append(wrap, text, hint);
  const place = (): void => { const r = host.getBoundingClientRect(); box.style.setProperty("--l", `${r.left}px`); box.style.setProperty("--t", `${r.top}px`); box.style.setProperty("--w", `${r.width}px`); box.style.setProperty("--h", `${r.height}px`); };
  place(); document.body.append(box); requestAnimationFrame(() => box.classList.add("on"));
  const t0 = performance.now(); let raf = 0, done = false;
  const end = (finished: boolean): void => {
    if (done) return; done = true; cancelAnimationFrame(raf); document.removeEventListener("keydown", onKey, true); window.removeEventListener("resize", place);
    box.classList.remove("on"); setTimeout(() => box.remove(), 200); if (active?.cancel === cancel) active = null;
    if (finished) onDone();
  };
  const cancel = (): void => end(false);
  const onKey = (e: KeyboardEvent): void => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); } };
  document.addEventListener("keydown", onKey, true); window.addEventListener("resize", place);
  const tick = (now: number): void => { const p = progressAt(now - t0, ms); ring.style.setProperty("--p", `${p * 100}%`); pct.textContent = percentText(p); box.setAttribute("aria-valuenow", String(Math.round(p * 100))); if (p >= 1) end(true); else raf = requestAnimationFrame(tick); };
  raf = requestAnimationFrame(tick);
  active = { cancel };
  return cancel;
}

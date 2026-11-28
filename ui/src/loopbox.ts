// The loop container and the hover switch.
// Pure parts first (tested), then the small state of the hover switch.

/** Loop box strokes are drawn in graph units, so on a zoomed-out diagram (zoom 0.2) a 5 unit border is one thin pixel. The border and the label are scaled up as the zoom falls: at least `PX` screen pixels. */
const BORDER_PX = 3, FONT_PX = 13, BORDER_MIN = 4, BORDER_MAX = 60, FONT_MIN = 26, FONT_MAX = 110;
export const loopStroke = (zoom: number): { border: number; font: number } => {
  const z = zoom > 0 ? zoom : 1;
  return { border: Math.round(Math.min(BORDER_MAX, Math.max(BORDER_MIN, BORDER_PX / z))), font: Math.round(Math.min(FONT_MAX, Math.max(FONT_MIN, FONT_PX / z))) };
};

/** The loop colours (loop 1 to 4), shared by the border, the tint and the label pill. */
export const LOOP_COLOURS = ["#5fc9a0", "#6aa8ff", "#c4a7ff", "#ffb454"] as const;
export const loopColour = (loop: number): string => LOOP_COLOURS[Math.max(0, Math.min(LOOP_COLOURS.length - 1, loop - 1))]!;

/** Reasons the SYSTEM writes on wires it adds or re-hangs (the loop migration, the branch limit): they are not shown on the diagram, so the graph stays clean. */
const SYSTEM_REASONS = new Set(["branch limit", "loop wiring", "repair link", "loop boundary", "re-hung for limits"]);
/** What a climbing wire shows as its label: the person's own reason; nothing for a system reason; nothing when there is none (a loop derived from layers can make an old wire climb: that is not an omission). */
export const climbLabel = (reason: string | null | undefined): string => {
  const r = (reason ?? "").trim();
  return !r || SYSTEM_REASONS.has(r.toLowerCase()) ? "" : r;
};

// ---- the hover switch (Ctrl+H) ---------------------------------------------------------------------------------------------------------------------------------
// Ctrl+H lasts for the page only (it is NOT remembered across reloads: a remembered "off" made the hover effects look broken, "fade effect is not found").
let on = true;
const listeners: ((on: boolean) => void)[] = [];
/** Are the hover effects (the Work node card, the Work graph hover options and the zoomed-out card pop-up) shown? */
export const hoverEnabled = (): boolean => on;
export function setHover(next: boolean): void {
  if (next === on) return;
  on = next;
  document.body.classList.toggle("no-hover", !on);
  for (const l of listeners) l(on);
}
export const onHoverChange = (fn: (on: boolean) => void): void => { listeners.push(fn); };
/** Is this key event Ctrl+H (Cmd+H on a Mac), with no other modifier? */
export const isHoverKey = (e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean => (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "h";
export function applyHoverClass(): void { document.body.classList.toggle("no-hover", !on); }

/** Rows are cut into columns of at most `max` rows: the pieces of n items as [from, to) ranges (a graph keeps a fixed height and grows sideways). */
export function chunkRows(n: number, max: number): { from: number; to: number }[] {
  const m = Math.max(1, Math.floor(max)), out: { from: number; to: number }[] = [];
  for (let i = 0; i < n; i += m) out.push({ from: i, to: Math.min(n, i + m) });
  return out.length ? out : [{ from: 0, to: 0 }];
}

/** A description the system drafted ("Layers 1 to 3 of the graph, 15 work items (drafted by the system; the Creator edits it)"): its numbers go stale as soon as a graph changes, so it is never shown. */
export const isDrafted = (d: string): boolean => /drafted by the system/i.test(d) || !d.trim();
export interface LoopLabelInput { loop: number; description: string; nodes: number; percent: number; active: number; blocked: number; folded: boolean }
/** The label of a loop box: short, one line. "Loop 1 · 10 nodes · 0%" (plus the Creator's own description when there is one); a hidden loop adds the active and blocked counts and a fold arrow. */
export function loopLabel(i: LoopLabelInput): string {
  const own = isDrafted(i.description) ? "" : i.description.trim().replace(/\s+/g, " ");
  const short = own.length > 64 ? `${own.slice(0, 63)}…` : own;
  const head = `Loop ${i.loop}${short ? ` – ${short}` : ""}`, tail = `${i.nodes} node${i.nodes === 1 ? "" : "s"} · ${i.percent}%`;
  return i.folded ? `▸ ${head} · ${tail} · ${i.active} active${i.blocked ? ` · ${i.blocked} blocked` : ""}` : `${head} · ${tail}`;
}

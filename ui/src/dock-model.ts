// The round buttons at the bottom left, the pure part. They sit in one dock allowed only the room of the left panel: the ones that fit stay in view,
// the rest wait behind an UP arrow (the dock is at the bottom, so it opens upward) with a count. Only the buttons that do NOT fit are listed in the panel; each keeps its own tint.
// The order is the priority: the last buttons go behind the arrow first. The TUI is NOT here: it is one of the page's bubbles (Stacks, Communication, TUI) on the right.
export interface DockItem { id: string; label: string; hint: string; hue: string }
export const DOCK_ITEMS: readonly DockItem[] = [
  { id: "inbox", label: "Activity", hint: "What changed, newest first", hue: "#60a5fa" },
  { id: "trash", label: "Trash", hint: "Deleted prompts you can restore", hue: "#fb7185" },
  { id: "btn-prompts", label: "Prompts", hint: "Messages to the Creator", hue: "#a78bfa" },
  { id: "btn-live", label: "What's live", hint: "The release and the services running", hue: "#34d399" },
  { id: "btn-concl", label: "Not verified conclusions", hint: "Warnings and suspicious conclusions", hue: "#fbbf24" },
  { id: "btn-syslog", label: "System log", hint: "Mode switches, refusals, hooks", hue: "#2dd4bf" },
  { id: "btn-research", label: "Research budget", hint: "Notebook queries and sources used", hue: "#818cf8" },
];
export { fit } from "./barcards-model.js";

/** The round-trip the panel needs: which items wait behind the arrow, given how many stay in view. */
export const behind = (shown: number): DockItem[] => DOCK_ITEMS.slice(Math.max(0, shown));

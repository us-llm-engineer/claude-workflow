// The colour key, one table. src/ui-legend.test.ts checks every colour here against the canvas styles in canvas.ts, so the key cannot drift from what is drawn.
export interface NodeKey { id: string; label: string; colour: string; note: string }
export interface EdgeKey { id: string; label: string; colour: string; dashed?: boolean; dash?: string; rail?: boolean; head?: ArrowShape; tail?: ArrowShape; note: string }

/** Node TYPE = the coloured halo around the node (the node's own border and fill show its STATE). */
export const NODE_KEYS: NodeKey[] = [
  { id: "t-recovery", label: "Recovery", colour: "#22d3ee", note: "cyan halo: out-of-plan recovery work" },
];
/** Edge TYPE = a SHAPE LANGUAGE first, colour second: each type has its own line pattern and its own arrow ends, so the types still read in grey.
 *  dash = the stroke-dasharray of the line (none = solid); head and tail = the arrow shapes at the target and the source; rail = a pale outline on both sides of the line. canvas.ts draws the same (src/ui-legend.test.ts keeps them equal). */
export type ArrowShape = "triangle" | "vee" | "triangle-backcurve" | "square" | "circle" | "none";
export const EDGE_KEYS: EdgeKey[] = [
  { id: "edge", label: "Depends on", colour: "#4da3ff", head: "triangle", tail: "none", note: "solid line, plain arrow: the next node needs the previous one" },
  { id: "edge.climb", label: "Loop climb", colour: "#ffb454", rail: true, head: "triangle-backcurve", tail: "circle", note: "double rail, dot at the start, swallow-tail end: moves up one loop" },
  { id: "edge.affects", label: "Decision affects", colour: "#c08cff", dashed: true, dash: "18 6 3 6", head: "vee", tail: "none", note: "dash-dot, open arrow: a decision affects this node" },
  { id: "edge.target", label: "Recovery pointer", colour: "#22d3ee", dashed: true, dash: "3 9", head: "square", tail: "none", note: "fine dots, square end: recovery work points at a Build-plan node" },
];

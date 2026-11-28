// The colour key, one table. src/ui-legend.test.ts checks every colour here against the canvas styles in canvas.ts, so the key cannot drift from what is drawn.
export interface NodeKey { id: string; label: string; colour: string; note: string; shape?: "variant" }
export interface EdgeKey { id: string; label: string; colour: string; dashed?: boolean; dash?: string; rail?: boolean; head?: ArrowShape; tail?: ArrowShape; note: string }
export interface GraphKey { id: string; label: string; colour: string; note: string }

/** Node TYPE = the coloured halo around the node (the node's own border and fill show its STATE). */
export const NODE_KEYS: NodeKey[] = [
  { id: "t-experiment", label: "Experiment", colour: "#ffb454", note: "orange halo: an Experiment node, run by a research peer peer" },
  { id: "t-graphnode", label: "Graph-node", colour: "#b388ff", note: "violet halo: embeds a whole graph" },
  { id: "t-variant", label: "Variant", colour: "#ff6fb5", shape: "variant", note: "pink halo and cut corners: a Variant with conclusions" },
  { id: "t-idea", label: "Original idea", colour: "#c6ef5b", note: "lime halo: a node of an Original-idea graph" },
  { id: "t-recovery", label: "Recovery", colour: "#22d3ee", note: "cyan halo: out-of-plan recovery work" },
];
/** Graph boxes: the border colour and the shape of a whole graph. */
export const GRAPH_KEYS: GraphKey[] = [
  { id: "kind-original_idea", label: "Original-idea graph", colour: "#c58bff", note: "violet border, cut corners" },
  { id: "kind-idea_implementation", label: "Idea-implementation graph", colour: "#57d29a", note: "green border, octagon" },
  { id: "kind-experiment", label: "Experiment graph", colour: "#f0a35c", note: "amber border, barrel" },
];
/** Edge TYPE = a SHAPE LANGUAGE first, colour second: each type has its own line pattern and its own arrow ends, so the types still read in grey.
 *  dash = the stroke-dasharray of the line (none = solid); head and tail = the arrow shapes at the target and the source; rail = a pale outline on both sides of the line. canvas.ts draws the same (src/ui-legend.test.ts keeps them equal). */
export type ArrowShape = "triangle" | "diamond" | "vee" | "chevron" | "triangle-cross" | "triangle-backcurve" | "square" | "circle" | "none";
export const EDGE_KEYS: EdgeKey[] = [
  { id: "edge", label: "Depends on", colour: "#4da3ff", head: "triangle", tail: "none", note: "solid line, plain arrow: the next node needs the previous one" },
  { id: "edge.to-variant", label: "To a Variant", colour: "#ff6fb5", dashed: true, dash: "1 13", head: "diamond", tail: "none", note: "round dots, diamond end: points at a Variant" },
  { id: "edge.climb", label: "Loop climb", colour: "#ffb454", rail: true, head: "triangle-backcurve", tail: "circle", note: "double rail, dot at the start, swallow-tail end: moves up one loop" },
  { id: "edge.rep-ok", label: "Report passes", colour: "#34d399", head: "chevron", tail: "none", note: "solid line, chevron end: the test report on this edge is green" },
  { id: "edge.rep-bad", label: "Report fails", colour: "#ff6b5e", dashed: true, dash: "10 8", head: "triangle-cross", tail: "none", note: "short dashes, crossed end: the test report on this edge is not green" },
  { id: "edge.affects", label: "Decision affects", colour: "#c08cff", dashed: true, dash: "18 6 3 6", head: "vee", tail: "none", note: "dash-dot, open arrow: a decision affects this node" },
  { id: "edge.target", label: "Recovery pointer", colour: "#22d3ee", dashed: true, dash: "3 9", head: "square", tail: "none", note: "fine dots, square end: recovery work points at a Build-plan node" },
  { id: "edge.glink", label: "Link between graphs", colour: "#fb923c", dashed: true, dash: "34 14", head: "triangle", tail: "square", note: "long dashes, square at the start: one whole graph is linked to another" },
];

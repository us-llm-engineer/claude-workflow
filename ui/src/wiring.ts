// Wiring controls and the depth rule:
//  * most wirings are HIDDEN: only the wires of the most recently in-working Work node stay visible; Ctrl+L switches the hover effect (a node's wirings on a 1.3 s hover, the rest faded) on and off;
//  * a Work node of a deeper level is never to the left of a shallower one (clampDepthOrder).
// Pure functions first (tested), then the small state of the hover-wirings switch.

export interface RecentCandidate { key: string; state: string; last_activity: string }
/** The most recently in-working Work node: the latest activity among the ACTIVE nodes; with none active, the latest activity overall (a node that was never touched does not count). */
export function recentWorkNode(nodes: RecentCandidate[]): string | null {
  const latest = (xs: RecentCandidate[]): string | null => xs.filter((n) => n.last_activity).sort((a, b) => b.last_activity.localeCompare(a.last_activity) || a.key.localeCompare(b.key))[0]?.key ?? null;
  return latest(nodes.filter((n) => n.state === "active")) ?? latest(nodes.filter((n) => n.state !== "pending"));
}

/** Is a wire drawn? Yes when it touches the most recently in-working node, or (hover switch on) the node under the pointer. */
export function wireShown(e: { src: string; dst: string }, recent: string | null, hovered: string | null, hoverOn: boolean): boolean {
  if (isInWorkWire(e, recent)) return true;
  return hoverOn && hovered !== null && (e.src === hovered || e.dst === hovered);
}

export interface DepthItem { id: string; x: number; depth: number }
/** Deeper nodes are never LEFT of shallower ones: for every pair, deeper.x >= shallower.x. A node that breaks it is moved right, the least that satisfies it; nothing moves left. Returns the new x of the nodes that moved. */
export function clampDepthOrder(items: DepthItem[]): Map<string, number> {
  const moved = new Map<string, number>();
  const depths = [...new Set(items.map((i) => i.depth))].sort((a, b) => a - b);
  let floor = -Infinity;
  for (const d of depths) {
    let levelMax = -Infinity;
    for (const it of items.filter((i) => i.depth === d)) {
      const x = Math.max(it.x, floor);
      if (x !== it.x) moved.set(it.id, x);
      levelMax = Math.max(levelMax, x);
    }
    floor = Math.max(floor, levelMax);
  }
  return moved;
}

/** How long the pointer must rest on a Work node before its wirings show and the rest fade. */
export const WIRE_HOVER_MS = 1000;

// ---- the wirings switch (Ctrl+L) ---------------------------------------------------------------------------------------------------------------------------------
// "Wirings" are the edges that cross from one loop to another (the loop climbs). The edges INSIDE a loop are never hidden.
// Ctrl+L is ONLY an on/off switch of the hover effect: on, resting the pointer on a node 1 s shows its wirings and fades the rest; off, nothing happens on hover. There is NO "show every wiring" mode
//. The wirings of the most recently in-working node are always drawn, and only those are routed around boxes and edges;
// the wirings of the hover view are drawn without collision avoidance, because everything else is faded.
let hoverWirings = true;   // for the page only: a remembered "off" once made the effect look broken
export const wiringHoverOn = (): boolean => hoverWirings;
export function setWiringHover(next: boolean): void { hoverWirings = next; }
/** Ctrl+L (Cmd+L) switches the hover effect on and off (Ctrl+W is Chrome's close-tab key, which a page cannot take). The physical key is checked too, so another keyboard layout still works. */
export const isWiringKey = (e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; code?: string }): boolean => (e.key.toLowerCase() === "l" || e.code === "KeyL") && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;

/** Does this wire belong to the most recently in-working node? Only such wires are routed around boxes and edges. */
export const isInWorkWire = (e: { src: string; dst: string }, recent: string | null): boolean => recent !== null && (e.src === recent || e.dst === recent);

/** The nodes a node is wired to, plus itself: the ones that stay lit while its wirings are shown (the rest fade, as in the Chain of decisions). */
export function neighbourKeys(edges: { src: string; dst: string }[], key: string): Set<string> {
  const out = new Set<string>([key]);
  for (const e of edges) { if (e.src === key) out.add(e.dst); else if (e.dst === key) out.add(e.src); }
  return out;
}

/** A lane (0 to 3) for each loop-climb wire: climbs into the same target take different lanes, in source order, so their right-angle routes run beside each other and never share a track. */
export function laneOfClimbs(climbs: { id: string; target: string; source: string }[]): Map<string, number> {
  const byTarget = new Map<string, { id: string; source: string }[]>();
  for (const c of climbs) (byTarget.get(c.target) ?? byTarget.set(c.target, []).get(c.target)!).push({ id: c.id, source: c.source });
  const lane = new Map<string, number>();
  for (const list of byTarget.values()) list.sort((a, b) => a.source.localeCompare(b.source, undefined, { numeric: true })).forEach((x, i) => lane.set(x.id, i % 4));
  return lane;
}

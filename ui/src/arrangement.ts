// The human's hand-made arrangement of the canvas, remembered across layouts and Show modes.
// ONE rule for every draggable thing, keyed by something that does not change with the Show mode:
//   a graph box (or a collapsed lab-graph box)  -> an offset from the graph's default slot, keyed by graph key
//   a node or decision inside a graph           -> an offset from where the layout put it (after its graph's own move), keyed by element id
// A layout always runs first and puts everything at its default; the saved offsets are applied on top, so a re-layout never throws the arrangement away.
import type cytoscape from "cytoscape";

export type Offsets = Record<string, { x: number; y: number }>;
export interface OffsetStore { load(): Offsets; save(o: Offsets): void }
export const isLeaf = (x: cytoscape.NodeSingular): boolean => x.isChildless() && (/^\d+$/.test(x.id()) || x.hasClass("decision"));

export class Arrangement {
  private base = new Map<string, { x: number; y: number }>();   // where the layout put each node before the human's own offset
  constructor(private store: OffsetStore) {}

  /** After a layout: remember where it put every shown node, then move the ones the human moved by their saved offset. */
  apply(c: cytoscape.Core): void {
    this.base.clear();
    const saved = this.store.load();
    c.nodes().filter((x) => isLeaf(x) && !x.hasClass("off")).forEach((x) => {
      const p = x.position(); this.base.set(x.id(), { x: p.x, y: p.y });
      const o = saved[x.id()]; if (o) x.position({ x: p.x + o.x, y: p.y + o.y });
    });
  }
  /** After the human drops something: a node that differs from its layout position is remembered as an offset; one back at its layout position is forgotten. Hidden nodes keep what they had. */
  remember(c: cytoscape.Core): void {
    const saved = this.store.load();
    c.nodes().filter((x) => isLeaf(x) && !x.hasClass("off")).forEach((x) => {
      const b = this.base.get(x.id()); if (!b) return;
      const p = x.position(), dx = p.x - b.x, dy = p.y - b.y;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) delete saved[x.id()]; else saved[x.id()] = { x: dx, y: dy };
    });
    this.store.save(saved);
  }
  /** The graph's own move carries its nodes: their layout positions move by the same amount, so their own offsets stay what the human made them. */
  shiftBase(box: cytoscape.NodeSingular, dx: number, dy: number): void {
    box.descendants().filter(isLeaf).forEach((x: cytoscape.NodeSingular) => { const b = this.base.get(x.id()); if (b) this.base.set(x.id(), { x: b.x + dx, y: b.y + dy }); });
  }
  /** "Default layout" of one graph: forget its nodes' offsets. */
  forget(box: cytoscape.NodeSingular): void {
    const saved = this.store.load();
    box.descendants().filter(isLeaf).forEach((x: cytoscape.NodeSingular) => { delete saved[x.id()]; });
    this.store.save(saved);
  }
  /** "Arrange graphs": forget every node offset. */
  forgetAll(): void { this.store.save({}); }
}

// Layered layout and orthogonal edge routing for the canvas (edges must not run through Work nodes; the default layout uses the smallest box
// that avoids collisions). The method is the layered one from the literature (Sugiyama; the Eclipse Layout Kernel runs the same five phases): nodes sit in
// levels, the rows inside each level are ordered by the barycenter of their neighbours to reduce crossings, and every edge is then routed on a grid of lines
// laid along the node edges, by shortest path with a penalty for each bend (the idea behind libavoid's orthogonal router). Pure functions, no DOM.

export interface Box { id: string; x: number; y: number; w: number; h: number }     // centre and size
export interface Pt { x: number; y: number }

/** Rows of each level ordered by the barycenter of the neighbours, a few sweeps down and up. */
export function orderLevels(levels: Map<number, string[]>, edges: [string, string][]): Map<number, string[]> {
  const ls = [...levels.keys()].sort((a, b) => a - b);
  const order = new Map(ls.map((l) => [l, [...(levels.get(l) ?? [])]]));
  const pos = new Map<string, number>();
  const reindex = (row: string[]): void => row.forEach((k, i) => pos.set(k, i));
  for (const l of ls) reindex(order.get(l)!);
  const ups = new Map<string, string[]>(), downs = new Map<string, string[]>();
  for (const [a, b] of edges) { if (!pos.has(a) || !pos.has(b)) continue; (downs.get(a) ?? downs.set(a, []).get(a)!).push(b); (ups.get(b) ?? ups.set(b, []).get(b)!).push(a); }
  const sweep = (list: number[], nb: Map<string, string[]>): void => {
    for (const l of list) {
      const row = order.get(l)!;
      const bary = new Map(row.map((k, i) => { const ns = nb.get(k) ?? []; return [k, ns.length ? ns.reduce((s, n) => s + (pos.get(n) ?? 0), 0) / ns.length : i] as const; }));
      row.sort((a, b) => (bary.get(a)! - bary.get(b)!) || (pos.get(a)! - pos.get(b)!));
      reindex(row);
    }
  };
  for (let i = 0; i < 4; i++) { sweep(ls.slice(1), ups); sweep(ls.slice(0, -1).reverse(), downs); }
  return order;
}

class Heap {
  private a: [number, number][] = [];
  get size(): number { return this.a.length; }
  push(cost: number, id: number): void {
    const a = this.a; a.push([cost, id]);
    let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p]![0] <= a[i]![0]) break; [a[p], a[i]] = [a[i]!, a[p]!]; i = p; }
  }
  pop(): [number, number] {
    const a = this.a, top = a[0]!, last = a.pop()!;
    if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l]![0] < a[m]![0]) m = l; if (r < a.length && a[r]![0] < a[m]![0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i]!, a[m]!]; i = m; } }
    return top;
  }
}

const DIRS: [number, number][] = [[1, 0], [0, 1], [-1, 0], [0, -1]];

/**
 * Does the plain line between two nodes run clear of every other node? Returns 0 then. Otherwise the smallest sideways bend (cytoscape's single control point
 * distance, the curve peaks at half of it) that clears them all, trying both sides, or null when no gentle curve does.
 */
export function curveClear(obstacles: Box[], from: Box, to: Box, margin = 22): number | null {
  const dx = to.x - from.x, dy = to.y - from.y, len = Math.hypot(dx, dy);
  if (len < 1) return null;
  const nx = -dy / len, ny = dx / len;
  const rects = obstacles.filter((o) => o.id !== from.id && o.id !== to.id).map((o) => ({ x1: o.x - o.w / 2 - margin, x2: o.x + o.w / 2 + margin, y1: o.y - o.h / 2 - margin, y2: o.y + o.h / 2 + margin }));
  for (const d of [0, 160, -160, 300, -300, 480, -480, 700, -700]) {
    const cx = (from.x + to.x) / 2 + nx * d, cy = (from.y + to.y) / 2 + ny * d;
    let ok = true;
    for (let i = 1; i < 60 && ok; i++) {
      const u = i / 60, a = (1 - u) * (1 - u), b = 2 * (1 - u) * u, c = u * u;
      const x = a * from.x + b * cx + c * to.x, y = a * from.y + b * cy + c * to.y;
      if (rects.some((r) => x > r.x1 && x < r.x2 && y > r.y1 && y < r.y2)) ok = false;
    }
    if (ok) return d;
  }
  return null;
}

/**
 * An orthogonal route that crosses none of the obstacles, the last resort when no gentle curve clears them. It leaves a side of `from` and enters a side of `to`;
 * the sides that face the other node are free, the others cost extra, so the wire points the natural way. `lane` shifts the clearance a little so wires that share
 * a gutter run side by side. Returns the corner points (the first and last are the two ports), or null when no route exists.
 */
export function routeOrthogonal(obstacles: Box[], from: Box, to: Box, lane = 0, bendPenalty = 450, offSide = 320): Pt[] | null {
  const m = 24 + lane * 9;
  const others = obstacles.filter((o) => o.id !== from.id && o.id !== to.id);
  const rects = others.map((o) => ({ x1: o.x - o.w / 2 - m / 2, x2: o.x + o.w / 2 + m / 2, y1: o.y - o.h / 2 - m / 2, y2: o.y + o.h / 2 + m / 2 }));
  const inside = (x: number, y: number): boolean => rects.some((r) => x > r.x1 && x < r.x2 && y > r.y1 && y < r.y2);
  const towardRight = to.x - from.x > (from.w + to.w) / 4, towardLeft = from.x - to.x > (from.w + to.w) / 4;
  const towardDown = to.y - from.y > (from.h + to.h) / 4, towardUp = from.y - to.y > (from.h + to.h) / 4;
  // dir: 0 right, 1 down, 2 left, 3 up (the way the wire travels when it leaves, or when it arrives)
  const starts = [
    { p: { x: from.x + from.w / 2 + m, y: from.y }, dir: 0, pen: towardRight ? 0 : offSide },
    { p: { x: from.x, y: from.y + from.h / 2 + m }, dir: 1, pen: towardDown ? 0 : offSide },
    { p: { x: from.x - from.w / 2 - m, y: from.y }, dir: 2, pen: towardLeft ? 0 : offSide },
    { p: { x: from.x, y: from.y - from.h / 2 - m }, dir: 3, pen: towardUp ? 0 : offSide },
  ];
  const ends = [
    { p: { x: to.x - to.w / 2 - m, y: to.y }, dir: 0, pen: towardRight ? 0 : offSide },
    { p: { x: to.x, y: to.y - to.h / 2 - m }, dir: 1, pen: towardDown ? 0 : offSide },
    { p: { x: to.x + to.w / 2 + m, y: to.y }, dir: 2, pen: towardLeft ? 0 : offSide },
    { p: { x: to.x, y: to.y + to.h / 2 + m }, dir: 3, pen: towardUp ? 0 : offSide },
  ];
  const xs = new Set<number>(), ys = new Set<number>();
  for (const q of [...starts, ...ends]) { xs.add(Math.round(q.p.x)); ys.add(Math.round(q.p.y)); }
  for (const o of others) { xs.add(Math.round(o.x - o.w / 2 - m)); xs.add(Math.round(o.x + o.w / 2 + m)); ys.add(Math.round(o.y - o.h / 2 - m)); ys.add(Math.round(o.y + o.h / 2 + m)); }
  for (const b of [from, to]) { xs.add(Math.round(b.x - b.w / 2 - m)); xs.add(Math.round(b.x + b.w / 2 + m)); ys.add(Math.round(b.y - b.h / 2 - m)); ys.add(Math.round(b.y + b.h / 2 + m)); }
  const X = [...xs].sort((a, b) => a - b), Y = [...ys].sort((a, b) => a - b), nx = X.length, ny = Y.length;
  const idx = (i: number, j: number, d: number): number => (i * ny + j) * 4 + d;
  const dist = new Float64Array(nx * ny * 4).fill(Infinity), prev = new Int32Array(nx * ny * 4).fill(-1);
  const heap = new Heap();
  for (const q of starts) {
    const i = X.indexOf(Math.round(q.p.x)), j = Y.indexOf(Math.round(q.p.y));
    if (i < 0 || j < 0 || inside(X[i]!, Y[j]!)) continue;
    const t = idx(i, j, q.dir); dist[t] = q.pen; heap.push(q.pen, t);
  }
  const endPen = new Map<number, number>();
  for (const q of ends) { const i = X.indexOf(Math.round(q.p.x)), j = Y.indexOf(Math.round(q.p.y)); if (i >= 0 && j >= 0 && !inside(X[i]!, Y[j]!)) endPen.set(idx(i, j, q.dir), q.pen); }
  let goal = -1;
  while (heap.size) {
    const [c, s] = heap.pop();
    if (c > dist[s]!) continue;
    if (endPen.has(s)) { goal = s; break; }
    const d = s % 4, cell = (s - d) / 4, i = Math.floor(cell / ny), j = cell % ny;
    for (let nd = 0; nd < 4; nd++) {
      if (nd === (d + 2) % 4) continue;                 // no U-turns
      const ni = i + DIRS[nd]![0], nj = j + DIRS[nd]![1];
      if (ni < 0 || nj < 0 || ni >= nx || nj >= ny || inside(X[ni]!, Y[nj]!) || inside((X[i]! + X[ni]!) / 2, (Y[j]! + Y[nj]!) / 2)) continue;
      const t = idx(ni, nj, nd);
      const cost = c + Math.abs(X[ni]! - X[i]!) + Math.abs(Y[nj]! - Y[j]!) + (nd !== d ? bendPenalty : 0) + (endPen.get(t) ?? 0);
      if (cost < dist[t]!) { dist[t] = cost; prev[t] = s; heap.push(cost, t); }
    }
  }
  if (goal < 0) return null;
  const pts: Pt[] = [];
  for (let s = goal; s >= 0; s = prev[s]!) { const cell = (s - (s % 4)) / 4; pts.push({ x: X[Math.floor(cell / ny)]!, y: Y[cell % ny]! }); }
  pts.reverse();
  const out: Pt[] = [];                                  // keep only the corners
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k]!, a = out[out.length - 1], b = pts[k + 1];
    if (a && b && ((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y))) continue;
    out.push(p);
  }
  return out;
}

/** Cytoscape's segment edges describe each corner by its place along the line from the source centre to the target centre (weight) and its signed distance from it. */
export function toSegments(s: Pt, t: Pt, corners: Pt[]): { distances: number[]; weights: number[] } | null {
  const dx = t.x - s.x, dy = t.y - s.y, len = Math.hypot(dx, dy);
  if (len < 1) return null;
  const nx = dx / len, ny = dy / len;
  const distances: number[] = [], weights: number[] = [];
  for (const p of corners) {
    const rx = p.x - s.x, ry = p.y - s.y;
    weights.push((rx * nx + ry * ny) / len);
    distances.push(-rx * ny + ry * nx);
  }
  return { distances, weights };
}

export interface Rect { id: string; x1: number; y1: number; x2: number; y2: number }
/** Graph boxes never touch: in the given order (earlier ones stay), a box that overlaps or comes within `gap` of an earlier one is moved by the smallest push, down or right, until clear.
 *  Returns the shift of each box that moved. Pure. */
export function separateBoxes(rects: Rect[], gap: number): Map<string, { dx: number; dy: number }> {
  const cur = rects.map((r) => ({ ...r })), shift = new Map<string, { dx: number; dy: number }>();
  const apart = (a: Rect, b: Rect): boolean => b.x1 >= a.x2 + gap || a.x1 >= b.x2 + gap || b.y1 >= a.y2 + gap || a.y1 >= b.y2 + gap;
  const moved = (b: Rect, dx: number, dy: number): Rect => ({ id: b.id, x1: b.x1 + dx, x2: b.x2 + dx, y1: b.y1 + dy, y2: b.y2 + dy });
  for (let i = 1; i < cur.length; i++) {
    const b = cur[i]!, before = cur.slice(0, i);
    if (before.every((a) => apart(a, b))) continue;
    // candidate pushes: just below, or just right of, each earlier box (never up or left); the smallest one that clears ALL earlier boxes wins, a tie goes down
    const cands: { dx: number; dy: number }[] = [];
    for (const a of before) { const dy = a.y2 + gap - b.y1, dx = a.x2 + gap - b.x1; if (dy > 0) cands.push({ dx: 0, dy }); if (dx > 0) cands.push({ dx, dy: 0 }); }
    cands.sort((p, q) => (p.dx + p.dy) - (q.dx + q.dy) || q.dy - p.dy);
    let pick = cands.find((c) => before.every((a) => apart(a, moved(b, c.dx, c.dy))));
    if (!pick) pick = { dx: 0, dy: Math.max(...before.map((a) => a.y2 + gap - b.y1)) };   // below everything: always clear
    cur[i] = moved(b, pick.dx, pick.dy); shift.set(b.id, pick);
  }
  return shift;
}

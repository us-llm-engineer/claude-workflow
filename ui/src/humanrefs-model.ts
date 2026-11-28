// Human references, the pure part: no DOM, so it is tested on its own.
export type ItemType = "text" | "node" | "edge" | "point" | "row" | "code";
export interface PickItem { type: ItemType; [k: string]: unknown }
export const MIN_WORDS = 20, MAX_WORDS = 90;
export const words = (t: string): number => (t.trim().match(/\S+/g) ?? []).length;

/** Text leads to non-text (hr-pick-text): node keys and [[terms]] named in a text pick become items too, once each. */
export function resolveNamed(items: PickItem[], nodes: { key: string; title: string; state: string; graph: string }[]): PickItem[] {
  const have = new Set(items.filter((i) => i.type === "node").map((i) => String(i.key)));
  const out: PickItem[] = [];
  const text = items.filter((i) => i.type === "text").map((i) => String(i.text)).join("\n");
  for (const n of nodes) if (!have.has(n.key) && n.key.length >= 3 && new RegExp(`(^|[^\\w-])${n.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w-])`).test(text)) { have.add(n.key); out.push({ type: "node", key: n.key, title: n.title, state: n.state, graph: n.graph, via: "text" }); }
  for (const m of new Set(Array.from(text.matchAll(/\[\[([^\]\n|]{1,120})(?:\|[^\]\n]*)?\]\]/g), (x) => x[1]!.trim()))) out.push({ type: "row", kind: "definition", key: m, label: m, via: "text" });
  return out;
}

/** The intent is pre-filled only on one clear signal (hr-hover): every picked node failed or blocked -> Problem; two or more chart series -> Compare. */
export function suggestIntent(items: PickItem[], intents: string[]): string {
  const nodes = items.filter((i) => i.type === "node");
  if (nodes.length && nodes.every((n) => /failed|blocked|rejected|stuck/i.test(String(n.state ?? ""))) && intents.includes("Problem")) return "Problem";
  const series = new Set(items.filter((i) => i.type === "point").map((i) => String(i.series ?? "")));
  if (series.size >= 2 && intents.includes("Compare")) return "Compare";
  return "";
}

/** The frozen snapshot: what the human saw, one line per item. */
export function snapshotOf(items: PickItem[]): string {
  return items.map((i) => {
    switch (i.type) {
      case "text": return `text: ${String(i.text)}`;
      case "node": return `node ${String(i.key)}: ${String(i.title ?? "")} [${String(i.state ?? "")}]${i.graph ? ` in ${String(i.graph)}` : ""}`;
      case "edge": return `edge ${String(i.from)} -> ${String(i.to)}${i.kind ? ` (${String(i.kind)})` : ""}`;
      case "point": return `point ${String(i.series ?? "")}: ${String(i.x ?? "")} = ${String(i.y ?? "")}`;
      case "code": return `code ${String(i.file ?? "")}:${String(i.start ?? "")}-${String(i.end ?? "")}`;
      default: return `${String(i.kind ?? "row")} ${String(i.key ?? "")}: ${String(i.label ?? "")}`;
    }
  }).join("\n");
}


/** Definition View pick (hr-pick-graphs): the picked definitions as rows, and the links whose two ends were both picked as edges. Pure: the caller decides which nodes the rectangle met. */
export interface DefNode { id: string; term: string; lookups: number; human: number; pr: string | number; core: number; attached: number }
export function definitionItems(nodes: DefNode[], links: { source: string; target: string; kind?: string }[]): PickItem[] {
  const name = new Map(nodes.map((n) => [n.id, n.term]));
  const out: PickItem[] = nodes.map((n) => ({ type: "row", kind: "definition", key: n.term, label: `${n.lookups} look-ups by agents, PageRank ${n.pr}, k-core ${n.core}, ${n.attached} attached`, human_lookups: n.human }));
  for (const l of links) { const a = name.get(l.source), b = name.get(l.target); if (a && b) out.push({ type: "edge", from: a, to: b, kind: l.kind ?? "definition link" }); }
  return out;
}

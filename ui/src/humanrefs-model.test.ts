import { describe, it, expect } from "vitest";
import { definitionItems, resolveNamed, snapshotOf, suggestIntent, words, type PickItem } from "./humanrefs-model.js";

const nodes = [
  { key: "hr-store", title: "Store", state: "pending", graph: "g" },
  { key: "hr", title: "Too short to match", state: "pending", graph: "g" },
  { key: "hr-store-ready", title: "Ready", state: "failed", graph: "g" },
];

describe("words", () => {
  it("counts runs of non-space", () => { expect(words(" a\tb\n c ")).toBe(3); expect(words("")).toBe(0); });
});

describe("resolveNamed: text leads to non-text", () => {
  it("adds each node a text pick names as a whole key, once, and [[terms]] as definition rows", () => {
    const got = resolveNamed([{ type: "text", text: "see hr-store and [[overlap budget|the budget]] then hr-store again; not hr-storeX" }], nodes);
    expect(got).toEqual([{ type: "node", key: "hr-store", title: "Store", state: "pending", graph: "g", via: "text" }, { type: "row", kind: "definition", key: "overlap budget", label: "overlap budget", via: "text" }]);
  });
  it("does not repeat a node that was already picked, and ignores keys shorter than three characters", () => {
    expect(resolveNamed([{ type: "node", key: "hr-store" }, { type: "text", text: "hr-store hr" }], nodes)).toEqual([]);
  });
  it("a longer key is not taken for a shorter one inside it", () => {
    expect(resolveNamed([{ type: "text", text: "hr-store-ready" }], nodes).map((i) => i.key)).toEqual(["hr-store-ready"]);
  });
});

describe("suggestIntent: one clear signal or nothing", () => {
  const I = ["Compare", "Problem"];
  it("Problem only when every picked node failed or is blocked", () => {
    expect(suggestIntent([{ type: "node", state: "failed" }, { type: "node", state: "blocked" }], I)).toBe("Problem");
    expect(suggestIntent([{ type: "node", state: "failed" }, { type: "node", state: "done" }], I)).toBe("");
    expect(suggestIntent([{ type: "text", text: "failed" }], I)).toBe("");
  });
  it("Compare when the points come from two or more series; one series is no signal", () => {
    expect(suggestIntent([{ type: "point", series: "a" }, { type: "point", series: "b" }], I)).toBe("Compare");
    expect(suggestIntent([{ type: "point", series: "a" }, { type: "point", series: "a" }], I)).toBe("");
  });
  it("never suggests a label the server does not offer", () => {
    expect(suggestIntent([{ type: "node", state: "failed" }], ["Compare"])).toBe("");
  });
});

describe("snapshotOf", () => {
  it("one line per item, in pick order", () => {
    const items: PickItem[] = [{ type: "node", key: "a", title: "A", state: "failed", graph: "g" }, { type: "edge", from: "a", to: "b", kind: "work" }, { type: "text", text: "hello" }, { type: "point", series: "s", x: 1, y: 2 }, { type: "code", file: "f.ts", start: 3, end: 9 }, { type: "row", kind: "decision", key: "7", label: "Use X" }];
    expect(snapshotOf(items).split("\n")).toEqual(["node a: A [failed] in g", "edge a -> b (work)", "text: hello", "point s: 1 = 2", "code f.ts:3-9", "decision 7: Use X"]);
  });
});

describe("definitionItems", () => {
  const n = (id: string, term: string) => ({ id, term, lookups: 3, human: 1, pr: "0.120", core: 2, attached: 4 });
  it("a picked definition is a row keyed by its term, with the measures the Creator would ask for", () => {
    expect(definitionItems([n("d1", "overlap budget")], [])).toEqual([{ type: "row", kind: "definition", key: "overlap budget", label: "3 look-ups by agents, PageRank 0.120, k-core 2, 4 attached", human_lookups: 1 }]);
  });
  it("a link becomes an edge only when both ends were picked", () => {
    const got = definitionItems([n("d1", "a-term"), n("d2", "b-term")], [{ source: "d1", target: "d2" }, { source: "d1", target: "d9" }]);
    expect(got.filter((i) => i.type === "edge")).toEqual([{ type: "edge", from: "a-term", to: "b-term", kind: "definition link" }]);
  });
  it("shows up in the snapshot as a definition line", () => {
    expect(snapshotOf(definitionItems([n("d1", "x-term")], [])).startsWith("definition x-term: 3 look-ups")).toBe(true);
  });
});

import { describe, it, expect } from "vitest";
import { NO_FILTER, active, facet, filterRefs, hostOf, type RefRow } from "./extrefs-model.js";

const row = (o: Partial<RefRow> & { title: string }): RefRow => ({ link: "https://arxiv.org/abs/1", added_by: "creator", traces: [], cited_by: [], ...o });
const rows = [
  row({ title: "Leiden", link: "https://www.arxiv.org/abs/1810", traces: ["T-1"], cited_by: [{ graph: "g1", node: "n1", title: "Clusters" }] }),
  row({ title: "PageRank", link: "https://en.wikipedia.org/wiki/PageRank", added_by: "worker-2" }),
  row({ title: "Notes", link: "not a url", added_by: "worker-2", traces: ["T-9"] }),
];
const names = (f: Partial<typeof NO_FILTER>) => filterRefs(rows, { ...NO_FILTER, ...f }).map((r) => r.title);

describe("hostOf", () => {
  it("drops www and falls back to other", () => { expect(hostOf("https://www.arxiv.org/abs/1")).toBe("arxiv.org"); expect(hostOf("not a url")).toBe("other"); });
});
describe("filterRefs", () => {
  it("no filter keeps everything in order", () => { expect(names({})).toEqual(["Leiden", "PageRank", "Notes"]); });
  it("each component narrows on its own", () => {
    expect(names({ cited: "cited" })).toEqual(["Leiden"]); expect(names({ cited: "uncited" })).toEqual(["PageRank", "Notes"]);
    expect(names({ passages: "with" })).toEqual(["Leiden", "Notes"]); expect(names({ passages: "without" })).toEqual(["PageRank"]);
    expect(names({ host: "arxiv.org" })).toEqual(["Leiden"]); expect(names({ by: "worker-2" })).toEqual(["PageRank", "Notes"]);
  });
  it("components combine (all must hold)", () => { expect(names({ by: "worker-2", passages: "with" })).toEqual(["Notes"]); expect(names({ cited: "cited", by: "worker-2" })).toEqual([]); });
  it("text search looks in title, link, adder, passages and the citing node's names, ignoring case and outer spaces", () => {
    expect(names({ q: "  PAGErank " })).toEqual(["PageRank"]); expect(names({ q: "clusters" })).toEqual(["Leiden"]); expect(names({ q: "t-9" })).toEqual(["Notes"]); expect(names({ q: "wikipedia" })).toEqual(["PageRank"]); expect(names({ q: "zzz" })).toEqual([]);
  });
});
describe("facet and active", () => {
  it("counts, most first, ties by name; empty values are skipped", () => {
    expect(facet(rows, (r) => r.added_by)).toEqual([{ value: "worker-2", n: 2 }, { value: "creator", n: 1 }]);
    expect(facet(rows, (r) => hostOf(r.link)).map((x) => x.value)).toEqual(["arxiv.org", "en.wikipedia.org", "other"]);
  });
  it("active is true as soon as one component is set", () => { expect(active(NO_FILTER)).toBe(false); expect(active({ ...NO_FILTER, by: "x" })).toBe(true); });
});

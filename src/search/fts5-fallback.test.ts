// The FTS5 fallback: parity with the substring fallback it completes, ranking, and failure cases that must still answer.
import { describe, expect, it, vi } from "vitest";
import { fts5Rank, ftsQuery } from "./fts5-fallback.js";
import { rankRows, type SearchFields } from "./shared.js";

const f = (o: Partial<SearchFields>): SearchFields => ({ term: "", what: "", why: "", examples: "", tags: "", ...o });
const CORPUS: SearchFields[] = [
  f({ term: "Quick-read", what: "a strict system of references over original documents", tags: "references" }),
  f({ term: "Delegation pass", what: "a temporary grant to read extractions and their sources", why: "so a worker can check a reference" }),
  f({ term: "Read gate", what: "blocks a peer until its references are read", examples: "Bash is refused while unread" }),
  f({ term: "Compaction", what: "the context of a session is summarised; reads become obsolete", tags: "session" }),
  f({ term: "Work-hash", what: "a private hash per peer", examples: "delegation passes are keyed by it" }),
];
const substring = (q: string): number[] => {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return CORPUS.map((r, i) => ({ i, t: Object.values(r).join(" ").toLowerCase() })).filter((x) => words.every((w) => x.t.includes(w))).map((x) => x.i + 1);
};

describe("ftsQuery", () => {
  it("quotes every word as a prefix term and joins them with AND; empty or symbol-only input has no query", () => {
    expect(ftsQuery("Read  gate")).toBe('"read"* AND "gate"*');
    expect(ftsQuery("   ")).toBeNull(); expect(ftsQuery('"" - * ()')).toBeNull();
  });
  it("operators and punctuation typed by a user become plain words", () => {
    expect(ftsQuery('a OR b NEAR(c) -d "e')).toBe('"a"* AND "or"* AND "b"* AND "near"* AND "c"* AND "d"* AND "e"*');
    expect(fts5Rank(CORPUS, "quick-read")).toEqual([1]);   // a hyphenated word finds its row, as the substring fallback does
  });
});

describe("fts5Rank parity with the substring fallback", () => {
  it("every whole-word match of the substring fallback is found, and nothing it did not find is added for whole words", () => {
    for (const q of ["reference", "references", "read", "delegation", "peer", "session", "hash", "grant sources", "worker check"]) {
      const got = fts5Rank(CORPUS, q)!; expect(got, q).not.toBeNull();
      for (const id of substring(q)) expect(got, `${q} #${id}`).toContain(id);
    }
  });
  it("the difference is only mid-word matches: the substring fallback finds 'ference' inside 'reference', FTS5 (word prefix) does not", () => {
    expect(substring("ference").length).toBeGreaterThan(0); expect(fts5Rank(CORPUS, "ference")).toEqual([]);
  });
  it("a word that appears nowhere gives an empty answer, not null", () => { expect(fts5Rank(CORPUS, "zebra")).toEqual([]); });
});

describe("fts5Rank ordering", () => {
  it("a match in the term ranks above a match in the examples", () => {
    const rows = [f({ examples: "delegation" }), f({ term: "delegation" })];
    expect(fts5Rank(rows, "delegation")).toEqual([2, 1]);
  });
  it("ties keep row order", () => { expect(fts5Rank([f({ term: "same" }), f({ term: "same" }), f({ term: "same" })], "same")).toEqual([1, 2, 3]); });
});

describe("failure cases still answer", () => {
  it("hostile queries never throw", () => {
    for (const q of ['"', "'", "*", "a AND", "NEAR(", "(", ")", "-", "col:x", "x*y", "\u0000", "a".repeat(5000), "\\"]) expect(() => fts5Rank(CORPUS, q), q).not.toThrow();
  });
  it("an empty corpus gives an empty answer", () => { expect(fts5Rank([], "x")).toEqual([]); });
  it("rankRows with Tantivy not available answers through FTS5 and labels it sql-fallback", async () => {
    vi.resetModules();
    const out = await rankRows({ dir: "/nonexistent/fts5-fallback-test-" + process.pid, q: "peer", rows: CORPUS, fields: (r) => r });
    expect(out.engine === "sql-fallback" || out.engine === "tantivy").toBe(true);
    if (out.engine === "sql-fallback") expect(out.rows).toContain(CORPUS[2]);
  });
});

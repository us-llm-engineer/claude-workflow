// A decision can imply another. Straight chains stop at 4 decisions and never loop.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { overview } from "./read.js";

let fx: Fixture;
const make = (...keys: string[]) => keys.forEach((k) => fx.store.makeDecision({ key: k, text: `Decision ${k}`, why: "Because.", nodeKeys: ["n"] }));
const link = (a: string, b: string) => fx.store.linkDecisions({ fromKey: a, toKey: b });
const links = () => overview(fx.db, fx.store.projectId).decisionLinks;

beforeEach(() => {
  fx = freshProject("decision-links");
  fx.store.upsertGraph("g", "Graph");
  fx.store.upsertNode({ graphKey: "g", key: "n", title: "Node", description: "", state: "active", tags: [] });
  make("a", "b", "c", "d", "e", "f");
});
afterEach(() => fx.cleanup());

describe("decision implications", () => {
  it("allows a straight chain of exactly 4 decisions", () => {
    link("a", "b"); link("b", "c"); link("c", "d");
    expect(links()).toHaveLength(3);
  });
  it("refuses a 5th decision at the end, at the start, and when two chains would join", () => {
    link("a", "b"); link("b", "c"); link("c", "d");
    expect(() => link("d", "e")).toThrow(/at most 4 decisions/);
    expect(() => link("e", "a")).toThrow(/at most 4 decisions/);
    expect(links()).toHaveLength(3);
    fx.store.makeDecision({ key: "x", text: "X", why: "Because.", nodeKeys: ["n"] });
    fx.store.makeDecision({ key: "y", text: "Y", why: "Because.", nodeKeys: ["n"] });
    link("e", "f"); link("x", "y");
    link("f", "x"); // e > f > x > y is 4
    expect(() => link("y", "a")).toThrow(/at most 4 decisions/);
  });
  it("counts the longest path, not just the links touching the new one", () => {
    link("a", "b"); link("b", "c");
    link("d", "c"); // a branch that stays short
    expect(() => link("c", "e")).not.toThrow(); // a > b > c > e is 4
    expect(() => link("e", "f")).toThrow(/at most 4 decisions/);
  });
  it("refuses a self-link and a loop", () => {
    expect(() => link("a", "a")).toThrow();
    link("a", "b"); link("b", "c");
    expect(() => link("c", "a")).toThrow(/loop/);
  });
  it("is idempotent", () => {
    link("a", "b"); link("a", "b");
    expect(links()).toHaveLength(1);
  });
  it("a changed decision keeps its links in both directions, and the old version leaves the list", () => {
    link("a", "b"); link("b", "c");
    fx.store.changeDecision({ key: "b", text: "Decision b v2", why: "Because.", reason: "Corrected the reasoning." });
    expect(links().map((l) => `${l.src}>${l.dst}`).sort()).toEqual(["a>b", "b>c"]);
    expect(() => link("c", "d")).not.toThrow();
    expect(() => link("d", "e")).toThrow(/at most 4 decisions/);
  });
  it("links are append-only", () => {
    link("a", "b");
    expect(() => fx.db.exec("DELETE FROM decision_implies")).toThrow(/kept for history/);
    expect(() => fx.db.exec("UPDATE decision_implies SET created_at = 'x'")).toThrow(/append-only/);
  });
  it("refuses an unknown decision", () => {
    expect(() => link("a", "missing")).toThrow();
  });
});

//: the suggest-more drawer offers details the pick did not gather (an unpicked neighbour of a picked node, a DOC~UUID or a
// [[term]] named in the picked text), and an added one is gathered NOW and appended as an add-in; the pick's own details stay fixed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { HumanReferenceStore, type NewReference } from "./human-refs.js";
import { suggestAddins } from "./human-refs-gather.js";

let fx: Fixture, H: HumanReferenceStore;
const w = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
beforeEach(() => {
  fx = freshProject("hr-addins"); H = new HumanReferenceStore(fx.store);
  fx.store.upsertGraph("g", "G");
  for (const k of ["a", "b", "c"]) fx.store.upsertNode({ graphKey: "g", key: k, title: `Node ${k}` } as never);
  fx.store.addEdge("g", "a", "b"); fx.store.addEdge("g", "c", "a");
});
afterEach(() => fx.cleanup());
const pick = (o: Partial<NewReference> = {}): NewReference => ({ title: "Pick", comment: w(20), snapshot: "node a", items: [{ type: "node", key: "a" }, { type: "text", text: "see paper-x~1a2b3c4d and [[Overlap budget]]" }], source_surface: "work-graph", ...o });

describe("suggestions", () => {
  it("offer the unpicked neighbours both ways and the [[term]] of the pick, each with a reason; never a picked node, nor a DOC~UUID the pick already gathered", () => {
    const r = H.create(pick());
    const s = H.suggestions(r.id), keys = s.map((x) => `${x.kind}:${x.value}`);
    expect(keys).toEqual(expect.arrayContaining(["node:b", "node:c", "term:Overlap budget"]));
    expect(s.find((x) => x.kind === "node" && x.value === "b")!.reason).toBe("follows a");
    expect(s.find((x) => x.kind === "node" && x.value === "c")!.reason).toBe("leads into a");
    expect((r.details.findings as { ref: string }[]).map((f) => f.ref)).toContain("paper-x~1a2b3c4d");
    expect(keys).not.toContain("ref:paper-x~1a2b3c4d");
    expect(suggestAddins([{ type: "text", text: "see paper-x~1a2b3c4d" }], {}, []).map((x) => `${x.kind}:${x.value}`)).toEqual(["ref:paper-x~1a2b3c4d"]);   // not gathered: offered
    expect(s.some((x) => x.kind === "node" && x.value === "a")).toBe(false);
  });
  it("the pure suggester skips what is already an add-in and caps the list", () => {
    const items = [{ type: "text" as const, text: Array.from({ length: 30 }, (_, i) => `[[t${i}]]`).join(" ") }];
    expect(suggestAddins(items, {}, [])).toHaveLength(12);
    expect(suggestAddins(items, {}, [{ kind: "term", value: "t0", reason: "" }]).some((x) => x.value === "t0")).toBe(false);
  });
});

describe("add-ins", () => {
  it("an added neighbour is gathered now; the pick's details stay as they were; the suggestion is not offered again", () => {
    const r = H.create(pick()), before = JSON.stringify(r.details);
    const after = H.addAddin(r.id, "node", "b", "follows a");
    expect(after.addins).toHaveLength(1);
    expect(after.addins[0]).toMatchObject({ kind: "node", value: "b", reason: "follows a" });
    expect((after.addins[0]!.gathered!.relations as { node: string }[])[0]!.node).toBe("b");
    expect(JSON.stringify(after.details)).toBe(before);
    expect(H.suggestions(r.id).some((x) => x.kind === "node" && x.value === "b")).toBe(false);
    expect(H.get(r.id).addins).toHaveLength(1);   // stored, not only returned
  });
  it("refuses a duplicate, an unknown kind and an empty value, and changes nothing", () => {
    const r = H.create(pick()); H.addAddin(r.id, "term", "Overlap budget");
    expect(() => H.addAddin(r.id, "term", "Overlap budget")).toThrow(/already an add-in/);
    expect(() => H.addAddin(r.id, "file", "x")).toThrow(/kind is one of/);
    expect(() => H.addAddin(r.id, "node", "  ")).toThrow(/1 to 200 characters/);
    expect(H.get(r.id).addins).toHaveLength(1);
  });
});

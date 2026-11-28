// The Decision node: only human-prompt and human-interview extractions; no decision: addresses anywhere.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { LabLevels } from "./lab-levels.js";
import { isDecisionNode, markDecisionNode } from "./decision-node.js";
import { checkAddress } from "../lab/three-level.js";

let fx: Fixture, lv: LabLevels;
const nodeId = (k: string) => (fx.db.prepare("SELECT id FROM work_node WHERE key = ?").get(k) as { id: number }).id;
beforeEach(() => {
  fx = freshProject("decision-node"); fx.store.upsertGraph("g", "G");
  for (const k of ["d", "plain"]) fx.store.upsertNode({ graphKey: "g", key: k, title: k, description: "", state: "pending" });
  lv = new LabLevels(fx.store);
  lv.createTask("d", "the-words", "the human's words", [{ address: "qr:human-prompt-slim~1111-aaaa", title: "slim tests" }], "creator");
  lv.createTask("plain", "t", "a task", [{ address: "qr:web-page~2222-bbbb", title: "a page" }], "creator");
});
afterEach(() => fx.cleanup());

describe("decision: is gone", () => {
  it("a decision: address is refused with what to cite instead", () => {
    expect(() => checkAddress(fx.db, fx.store.projectId, "decision:sb-d-edge-schema")).toThrow(/no decisions any more.*human-prompt or human-interview/s);
    expect(() => lv.addReading("plain", "t", "decision:x", "x", "creator")).toThrow(/no decisions any more/);
  });
});

describe("Decision node", () => {
  it("takes human-prompt and human-interview extractions, and refuses a web source, another scheme and an unknown source", () => {
    markDecisionNode(fx.store, "d", "creator"); expect(isDecisionNode(fx.store, nodeId("d"))).toBe(true);
    expect(lv.addReading("d", "the-words", "qr:human-interview-r1~3333-cccc", "round 1", "creator")).toBeGreaterThan(0);
    for (const bad of ["qr:web-page~2222-bbbb", "url:https://example.org/x", "qr:mystery~4444-dddd"]) expect(() => lv.addReading("d", "the-words", bad, "x", "creator"), bad).toThrow(/Decision node takes only human-prompt and human-interview/);
  });
  it("cannot be marked while it holds a reference that is not the human's own words, and an ordinary node accepts anything qr knows", () => {
    expect(() => markDecisionNode(fx.store, "plain", "creator")).toThrow(/takes only human-prompt/);
    expect(isDecisionNode(fx.store, nodeId("plain"))).toBe(false);
    expect(lv.addReading("plain", "t", "qr:human-prompt-slim~5555-eeee", "words", "creator")).toBeGreaterThan(0);
  });
});

// Human references: the 20 to 90 word rule, fixed fields, every Push press kept, and an alert with no prose.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { HumanReferenceStore, words, type NewReference } from "./human-refs.js";

let fx: Fixture, H: HumanReferenceStore;
beforeEach(() => { fx = freshProject("human-refs"); H = new HumanReferenceStore(fx.store); });
afterEach(() => fx.cleanup());
const w = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const base = (o: Partial<NewReference> = {}): NewReference => ({ title: "Slow gate", comment: w(20), snapshot: "node a failed", items: [{ type: "node", key: "a" }, { type: "text", text: "failed" }], source_surface: "work-graph", picked_at: "2026-11-22T10:00:00Z", ...o });
const count = (t: string) => (fx.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

describe("words", () => {
  it("counts runs of non-space, whatever the spacing", () => { expect(words("  a  b\n\tc ")).toBe(3); expect(words("")).toBe(0); });
});

describe("create", () => {
  it("accepts exactly 20 and exactly 90 words, and refuses 19 and 91 with the count in the message", () => {
    expect(H.create(base({ comment: w(20) })).comment.split(" ")).toHaveLength(20);
    expect(H.create(base({ comment: w(90) })).comment.split(" ")).toHaveLength(90);
    expect(() => H.create(base({ comment: w(19) }))).toThrow(/19 words; it needs 20 to 90/);
    expect(() => H.create(base({ comment: w(91) }))).toThrow(/91 words/);
    expect(count("human_reference")).toBe(2);
  });
  it("keeps every item by default and stores the pick as given", () => {
    const r = H.create(base());
    expect(r.kept).toEqual([0, 1]); expect(r.items[0]).toEqual({ type: "node", key: "a" }); expect(r.source_surface).toBe("work-graph"); expect(r.qr).toBeNull();
    expect(r.uuid).toMatch(/^[0-9a-f-]{36}$/); expect(r.pushes).toEqual({ sent: 0, cancelled: 0, last_result: null, last_at: null });
  });
  it("refuses an unknown intent, an item without a known type, no items, an empty snapshot and a bad surface name", () => {
    expect(() => H.create(base({ intent: "Hunch" }))).toThrow(/not one of: Compare, Evidence, Explain, Follow up, Problem/);
    expect(() => H.create(base({ items: [{ type: "pixel" } as never] }))).toThrow(/item 0 needs a type/);
    expect(() => H.create(base({ items: [] }))).toThrow(/at least one/);
    expect(() => H.create(base({ snapshot: "   " }))).toThrow(/snapshot/);
    expect(() => H.create(base({ source_surface: "Work Graph" }))).toThrow(/source_surface/);
    expect(count("human_reference")).toBe(0);
  });
  it("takes the two known intents and no intent", () => {
    expect(H.create(base({ intent: "Problem" })).intent).toBe("Problem");
    expect(H.create(base({ intent: "Compare" })).intent).toBe("Compare");
    expect(H.create(base({ intent: "" })).intent).toBeNull();
  });
});

describe("edit", () => {
  it("changes title, intent, kept items and the stats window only", () => {
    const r = H.create(base());
    const e = H.edit(r.id, { title: "Renamed", intent: "Problem", kept: [1, 1], stats_window: { from: "a", to: "b" } }, "2026-11-22T11:00:00Z");
    expect([e.title, e.intent, e.kept, e.stats_window, e.updated_at]).toEqual(["Renamed", "Problem", [1], { from: "a", to: "b" }, "2026-11-22T11:00:00Z"]);
    expect(e.comment).toBe(r.comment);
  });
  it("refuses every fixed field by name and changes nothing", () => {
    const r = H.create(base());
    for (const f of ["comment", "snapshot", "items", "details", "source_surface", "picked_at", "uuid"]) expect(() => H.edit(r.id, { [f]: "x" } as never)).toThrow(new RegExp(`${f} is fixed`));
    expect(() => H.edit(r.id, { kept: [] })).toThrow(/at least one/);
    expect(() => H.edit(r.id, { kept: [2] })).toThrow(/0 to 1/);
    expect(() => H.edit(r.id, { colour: "red" } as never)).toThrow(/unknown field colour/);
    expect(H.get(r.id)).toEqual(r);
  });
  it("the database itself refuses a change of a fixed column, even past the store", () => {
    const r = H.create(base());
    expect(() => fx.db.prepare("UPDATE human_reference SET comment = ? WHERE id = ?").run(w(30), r.id)).toThrow(/keeps its comment/);
    expect(() => fx.db.prepare("UPDATE human_reference SET snapshot = 'x' WHERE id = ?").run(r.id)).toThrow(/keeps its comment/);
  });
  it("the qr address is set once and then fixed", () => {
    const r = H.create(base());
    expect(H.setQr(r.id, "by-human:ref", "u1").qr).toBe("qr:by-human:ref~u1");
    expect(() => H.setQr(r.id, "other", "u2")).toThrow(/already has/);
    expect(() => fx.db.prepare("UPDATE human_reference SET qr_uuid = 'u3' WHERE id = ?").run(r.id)).toThrow(/qr address/);
  });
});

describe("push", () => {
  it("records every press: cancelled for a short or long clarification, cancelled with no Creator, sent otherwise", () => {
    const r = H.create(base());
    expect(H.push(r.id, w(19), "boss")).toMatchObject({ result: "cancelled", words: 19, reason: expect.stringMatching(/19 words/), presses: 1 });
    expect(H.push(r.id, w(91), "boss")).toMatchObject({ result: "cancelled", presses: 2 });
    expect(H.push(r.id, w(20), null)).toMatchObject({ result: "cancelled", reason: expect.stringMatching(/no Creator/), presses: 3 });
    expect(H.push(r.id, w(40), "boss", undefined, "")).toMatchObject({ result: "cancelled", reason: "cancelled by the human", presses: 4 });
    expect(H.push(r.id, w(90), "boss")).toMatchObject({ result: "sent", delivered_to: "boss", presses: 5 });
    expect(H.get(r.id).pushes).toMatchObject({ sent: 1, cancelled: 4, last_result: "sent" });
    expect(count("human_reference_push")).toBe(5);
  });
  it("a sent press raises one HUMAN_REFERENCE alert for the Creator with ids and counts and none of the human's words", () => {
    const r = H.create(base({ intent: "Compare" }));
    const secret = "zebra " + w(25);
    H.push(r.id, secret, "boss", "2026-11-22T12:00:00Z");
    H.push(r.id, w(3), "boss");   // cancelled: no alert
    const alerts = fx.db.prepare("SELECT delegator, peer, code, body FROM obs_alert WHERE rule = 'human_reference'").all() as { delegator: string; peer: string; code: string; body: string }[];
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ delegator: "boss", peer: "human", code: "HUMAN_REFERENCE" });
    expect(alerts[0]!.body).toContain(r.uuid); expect(alerts[0]!.body).toContain("Compare");
    expect(alerts[0]!.body).not.toContain("zebra"); expect(alerts[0]!.body).not.toContain(r.comment.split(" ")[0]! + " " + r.comment.split(" ")[1]!);
  });
  it("a press is never changed afterwards, and the Creator reads only sent clarifications", () => {
    const r = H.create(base());
    const p = H.push(r.id, "alpha " + w(20), "boss"); H.push(r.id, "beta", "boss");
    expect(() => fx.db.prepare("UPDATE human_reference_push SET result = 'sent' WHERE id = ?").run(p.id)).toThrow(/never changed/);
    const c = H.forCreator(r.uuid);
    expect(c.clarifications.map((x) => x.text.split(" ")[0])).toEqual(["alpha"]); expect(c.comment).toBe(r.comment);
  });
  it("the database refuses a 'sent' row outside 20 to 90 words or without a receiver", () => {
    const r = H.create(base());
    expect(() => fx.db.prepare("INSERT INTO human_reference_push (reference_id, pressed_at, words, result, delivered_to) VALUES (?, 't', 5, 'sent', 'boss')").run(r.id)).toThrow();
    expect(() => fx.db.prepare("INSERT INTO human_reference_push (reference_id, pressed_at, words, result) VALUES (?, 't', 30, 'sent')").run(r.id)).toThrow();
  });
});

describe("list", () => {
  it("filters by surface, intent, text, date range and push state; newest pick first", () => {
    const a = H.create(base({ title: "A", intent: "Problem", picked_at: "2026-11-20T00:00:00Z" }));
    const b = H.create(base({ title: "B", source_surface: "stacks", snapshot: "kiwi chart", picked_at: "2026-11-21T00:00:00Z" }));
    const c = H.create(base({ title: "C", intent: "Compare", picked_at: "2026-11-22T00:00:00Z" }));
    H.push(a.id, w(30), "boss"); H.push(c.id, w(2), "boss");
    const t = (f: Parameters<HumanReferenceStore["list"]>[0]) => H.list(f).map((r) => r.title);
    expect(t({})).toEqual(["C", "B", "A"]);
    expect(t({ source: "stacks" })).toEqual(["B"]);
    expect(t({ intent: "Problem" })).toEqual(["A"]); expect(t({ intent: "none" })).toEqual(["B"]);
    expect(t({ q: "KIWI" })).toEqual(["B"]);
    expect(t({ from: "2026-11-21T00:00:00Z", to: "2026-11-21T23:59:59Z" })).toEqual(["B"]);
    expect(t({ pushed: "sent" })).toEqual(["A"]); expect(t({ pushed: "never" })).toEqual(["B"]); expect(t({ pushed: "cancelled-only" })).toEqual(["C"]);
  });
  it("a reference of another project is invisible", () => {
    const r = H.create(base());
    const other = freshProject("human-refs-2"); try { expect(() => new HumanReferenceStore(other.store).get(r.id)).toThrow(/no human reference/); } finally { other.cleanup(); }
  });
});

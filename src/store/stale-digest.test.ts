// A digest raised while passages were unread but delivered after they were read must say so (live finding 2026-11-14, alert 92: "Assigned passages not read"
// reached the Creator 6 s after the coder had read both).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";

let fx: Fixture;
beforeEach(() => { fx = freshProject("stale-digest"); });
afterEach(() => fx.cleanup());
const T0 = Date.parse("2026-11-14T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const refs = [{ doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666" }];
const raise = () => { fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs, at: at(0) }); fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs: [{ doc: "web:doc-b", uuid: "bbbbbbbb-1111-4222-8333-444455556666" }], at: at(5) }); };
const read = (s: number) => { for (const r of [{ doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666" }, { doc: "web:doc-b", uuid: "bbbbbbbb-1111-4222-8333-444455556666" }]) fx.store.obs.recordRead({ peer: "c1", verb: "read", doc: r.doc, uuid: r.uuid, ok: true, source: "cloud", at: at(s) }); };
const texts = () => fx.store.obs.pendingAlerts().map((p) => p.text).join("\n");

describe("a digest that cleared before delivery", () => {
  it("control: still unread at delivery: no 'resolved'", () => { raise(); const t = texts(); expect(t).toMatch(/Assigned passages not read/); expect(t).not.toMatch(/resolved/); });
  it("the digest tells the Creator what the unread passages block: the coder's own send_message is refused until it has read them (the Receiver gate, live 05:15:17)", () => {
    raise(); expect(texts()).toMatch(/send_message it sends you is refused until it has read/i);
  });
  it("read before delivery: delivered once, marked resolved, and the passages are still named", () => {
    raise(); read(20);
    const t = texts();
    expect(t).toMatch(/\[decide, resolved\] Assigned passages not read/); expect(t).toMatch(/cleared since/i);
  });
  it("only some of the listed passages read: still unresolved, so the Creator is not told the problem is gone", () => {
    raise(); fx.store.obs.recordRead({ peer: "c1", verb: "read", doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666", ok: true, source: "cloud", at: at(20) });
    expect(texts()).not.toMatch(/resolved/);
  });
  it("a passage replaced by a newer assignment of the same passage does not make the digest resolved while the new one is unread", () => {
    raise(); fx.store.obs.recordSend({ delegator: "boss", peer: "c1", refs, at: at(30) });
    expect(texts()).not.toMatch(/resolved/);
  });
  it("the resolved digest is delivered once only", () => {
    raise(); read(20);
    const p = fx.store.obs.pendingAlerts(); fx.store.obs.markAlertsDelivered(p.flatMap((x) => x.ids));
    expect(fx.store.obs.pendingAlerts()).toEqual([]);
  });
});

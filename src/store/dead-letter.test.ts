// A poison message is dead-lettered after 30 failed pushes and never holds back the messages behind it (migration 097).
import { vi } from "vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
const DEAD_LETTER_AFTER = 30;   // the rule as the human fixed it; not imported, so a changed constant fails here

let fx: Fixture;
beforeEach(() => { fx = freshProject("dead"); });
afterEach(() => fx.cleanup());
const ids = () => fx.store.waitingChannelMessages().map((m) => m.id);

describe("dead letter", () => {
  it("29 failures keep the message waiting, the 30th retires it; the message behind it is still delivered in order; the dead one stays in the table", () => {
    fx.store.alertCreator("x_poison", "a", "poison"); fx.store.alertCreator("x_good", "b", "good");
    const [poison, good] = ids() as [number, number];
    for (let i = 1; i < DEAD_LETTER_AFTER; i++) fx.store.noteChannelFailure(poison, "HTTP 500");
    expect(ids()).toEqual([poison, good]);
    fx.store.noteChannelFailure(poison, "HTTP 500");                       // 30 failures but only seconds old: still waiting (a short outage must not kill an order)
    expect(ids()).toEqual([poison, good]);
    const real = Date.now(); vi.spyOn(Date, "now").mockReturnValue(real + 11 * 60_000);   // ten minutes later
    fx.store.noteChannelFailure(poison, "HTTP 500"); vi.restoreAllMocks();
    expect(ids()).toEqual([good]);
    expect(fx.db.prepare("SELECT failures, dead_at IS NOT NULL AS dead, delivered_at FROM channel_outbox WHERE id = ?").get(poison)).toEqual({ failures: DEAD_LETTER_AFTER + 1, dead: 1, delivered_at: null });
  });
  it("attempts still counts only changed errors; a dead letter takes no further failures", () => {
    fx.store.alertCreator("x_poison", "a", "poison"); const [id] = ids() as [number];
    fx.store.noteChannelFailure(id, "A"); fx.store.noteChannelFailure(id, "A"); fx.store.noteChannelFailure(id, "B");
    expect(fx.db.prepare("SELECT attempts, failures FROM channel_outbox WHERE id = ?").get(id)).toEqual({ attempts: 2, failures: 3 });
    const real = Date.now(); vi.spyOn(Date, "now").mockReturnValue(real + 11 * 60_000);
    for (let i = 0; i < DEAD_LETTER_AFTER; i++) fx.store.noteChannelFailure(id, "C");
    fx.store.noteChannelFailure(id, "D"); vi.restoreAllMocks();
    expect((fx.db.prepare("SELECT failures FROM channel_outbox WHERE id = ?").get(id) as { failures: number }).failures).toBe(DEAD_LETTER_AFTER);
  });
});

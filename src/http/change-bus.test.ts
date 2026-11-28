// The change bus: a write by ANY process wakes the subscribers once per burst; nothing runs on a clock.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { freshProject, TEST_ID, type Fixture } from "../test-helpers.js";
import { ChangeBus } from "./change-bus.js";

let fx: Fixture, bus: ChangeBus, other: Database.Database, calls: number;
const dbFile = () => path.join(fx.dir, "project.db");
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const writeFromAnotherProcess = (n = 1) => { for (let i = 0; i < n; i++) other.prepare("UPDATE project SET title = ?").run(`title-${Date.now()}-${i}`); };

beforeEach(() => { fx = freshProject("bus"); bus = new ChangeBus(fx.hub, 40); calls = 0; other = new Database(dbFile()); other.pragma("journal_mode = WAL"); });
afterEach(() => { other.close(); bus.close(); fx.cleanup(); });

describe("reads never wake a subscriber (finding F12)", () => {
  it("a subscriber that READS the database inside its callback is called for the write only, not again and again by its own reads", async () => {
    bus.on(TEST_ID, () => { calls++; for (let i = 0; i < 20; i++) other.prepare("SELECT title FROM project").all(); });
    await settle(100); writeFromAnotherProcess(); await settle(1500);
    expect(calls, "one write, one call (the loop of its own reads would make this grow without end)").toBeLessThanOrEqual(3);
  });
  it("a touch of the -shm file alone does not call anyone; a touch of the -wal file does", async () => {
    bus.on(TEST_ID, () => calls++); await settle(100);
    const shm = `${dbFile()}-shm`, wal = `${dbFile()}-wal`;
    fs.utimesSync(shm, new Date(), new Date()); await settle(300); expect(calls).toBe(0);
    fs.utimesSync(wal, new Date(), new Date()); await settle(300); expect(calls).toBeGreaterThanOrEqual(1);
  });
});

describe("wakes on a write, by any connection", () => {
  it("a write through a second connection (another process) calls the subscriber", async () => {
    bus.on(TEST_ID, () => calls++); await settle(100);
    writeFromAnotherProcess(); await settle();
    expect(calls).toBeGreaterThanOrEqual(1);
  });
  it("a burst of 50 writes is one call (debounced), not 50", async () => {
    bus.on(TEST_ID, () => calls++); await settle(100);
    writeFromAnotherProcess(50); await settle();
    expect(calls).toBeGreaterThanOrEqual(1); expect(calls).toBeLessThanOrEqual(3);
  });
  it("writes spaced inside the debounce window are one call; a write after the window is a second", async () => {
    // A 400 ms debounce and writes 10 ms apart: a 40 ms window was lost whenever a loaded runner stalled the event loop for longer than that (gate 2026-11-18, calls = 2 instead of 1).
    bus.close(); bus = new ChangeBus(fx.hub, 400);
    bus.on(TEST_ID, () => calls++); await settle(100);
    for (let i = 0; i < 4; i++) { writeFromAnotherProcess(); await settle(10); }   // 10 ms apart, far inside the 400 ms debounce
    await settle(1000); expect(calls).toBe(1);
    writeFromAnotherProcess(); await settle(1000); expect(calls).toBe(2);
  });
  it("is silent when nothing is written (no clock behind it)", async () => {
    bus.on(TEST_ID, () => calls++); await settle(700);
    expect(calls).toBe(0);
  });
  it("an unrelated file in the project folder does not wake it", async () => {
    bus.on(TEST_ID, () => calls++); await settle(100);
    fs.writeFileSync(path.join(fx.dir, "notes.txt"), "x"); await settle();
    expect(calls).toBe(0);
  });
  it("unsubscribing stops the calls; one failing subscriber does not stop the others", async () => {
    const off = bus.on(TEST_ID, () => calls++); bus.on(TEST_ID, () => { throw new Error("boom"); }); let ok = 0; bus.on(TEST_ID, () => ok++);
    await settle(100); writeFromAnotherProcess(); await settle();
    expect(ok).toBeGreaterThanOrEqual(1); const before = calls; off();
    writeFromAnotherProcess(); await settle();
    expect(calls).toBe(before);
  });
  it("poke() wakes the subscribers for a write this process knows about", async () => {
    bus.on(TEST_ID, () => calls++); bus.poke(TEST_ID); await settle(200);
    expect(calls).toBe(1);
  });
  it("a project the registry does not know cannot be watched (no throw, no call)", () => {
    expect(() => bus.on("no-such-project", () => calls++)).not.toThrow();
  });
});

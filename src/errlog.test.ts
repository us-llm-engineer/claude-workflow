// Slim suite for the replayable error log.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { scrub, errorLine, logError, MAX_BODY } from "./errlog.js";
import { tempDir } from "./test-helpers.js";

describe("scrub: what the log may keep", () => {
  it("redacts secret-looking keys at any depth and keeps ordinary ones", () => {
    expect(scrub({ api_key: "x", nested: { Authorization: "y", ok: 1 }, token: "t" })).toEqual({ api_key: "[redacted]", nested: { Authorization: "[redacted]", ok: 1 }, token: "[redacted]" });
  });
  it("cuts long strings and long arrays, and stops at depth 8", () => {
    const s = scrub("a".repeat(5000)) as string; expect(s.startsWith("a".repeat(4000))).toBe(true); expect(s).toMatch(/cut 1000 chars/);
    expect((scrub(Array.from({ length: 900 }, (_, i) => i)) as unknown[]).length).toBe(500);
    let deep: any = { leaf: 1 }; for (let i = 0; i < 12; i++) deep = { d: deep };
    expect(JSON.stringify(scrub(deep))).toMatch(/too deep/);
  });
  it("a boundary value survives: exactly 4000 characters is kept whole", () => { expect(scrub("b".repeat(4000))).toBe("b".repeat(4000)); });
});

describe("errorLine: one replayable line", () => {
  const e = { route: "observe/reply", method: "POST", error: "boom", stack: "at x", body: { from: "c1", closed: true, token: "z" }, project: "acme" };
  it("is one JSON line with the id, time, route, project, error, stack and the scrubbed body", () => {
    const line = errorLine(e, "id-1", "2026-11-14T09:00:00.000Z");
    expect(line.includes("\n")).toBe(false);
    expect(JSON.parse(line)).toEqual({ id: "id-1", at: "2026-11-14T09:00:00.000Z", route: "observe/reply", method: "POST", project: "acme", error: "boom", stack: "at x", body: { from: "c1", closed: true, token: "[redacted]" } });
  });
  it("a body over the cap is kept as its head and marked, never dropped", () => {
    const big = errorLine({ ...e, body: { items: Array.from({ length: 400 }, () => "c".repeat(100)) } }, "id-2", "t");   // 400 short items: no single string is cut, the whole JSON is over the cap
    const parsed = JSON.parse(big); expect(parsed.body_truncated).toBe(true); expect(parsed.body_head.length).toBe(MAX_BODY); expect(parsed.body).toBeUndefined();
  });
  it("a missing body is recorded as null, not as a crash", () => { expect(JSON.parse(errorLine({ route: "r", method: "GET", error: "e" }, "i", "t")).body).toBeNull(); });
});

describe("logError: appends, never hides the original failure", () => {
  it("appends one line per error and returns its id", () => {
    const dir = tempDir("errlog"); const f = path.join(dir, "errors.jsonl");
    const a = logError({ route: "r1", method: "POST", error: "one" }, f), b = logError({ route: "r2", method: "POST", error: "two" }, f);
    expect(a).toBeTruthy(); expect(b).toBeTruthy(); expect(a).not.toBe(b);
    const lines = fs.readFileSync(f, "utf8").trim().split("\n"); expect(lines).toHaveLength(2); expect(JSON.parse(lines[1]!).route).toBe("r2");
  });
  it("an unwritable path returns null and does not throw (a file used as a folder)", () => {
    const dir = tempDir("errlog-bad"); const blocker = path.join(dir, "file"); fs.writeFileSync(blocker, "x");
    expect(logError({ route: "r", method: "POST", error: "e" }, path.join(blocker, "errors.jsonl"))).toBeNull();
  });
});

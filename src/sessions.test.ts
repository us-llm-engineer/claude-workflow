import { describe, expect, it } from "vitest";
import { liveSessions, parseSessions } from "./sessions.js";

describe("live session detection", () => {
  it("keeps cloud and local sessions, folds a restarted name, drops junk", () => {
    const rows = parseSessions([
      { name: "late-code-review (3)", location: "local", status: "busy" },
      { name: "late-code-review", location: "local", status: "idle" },
      { name: "adjust-coder-6", location: "cloud", status: "idle" },
      { name: "x", location: "mars" }, { location: "cloud" }, null, 5,
    ]);
    expect(rows).toEqual([{ name: "late-code-review", location: "local", status: "busy" }, { name: "adjust-coder-6", location: "cloud", status: "idle" }]);
    expect(parseSessions({ not: "a list" })).toEqual([]);
  });
  it("a daemon that is down gives an empty list, not an error", async () => {
    const down = (() => Promise.reject(new Error("refused"))) as unknown as typeof fetch;
    expect(await liveSessions("http://x", Date.now() + 10_000_000, down)).toEqual([]);
  });
});

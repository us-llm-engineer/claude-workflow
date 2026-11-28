import { describe, it, expect } from "vitest";

describe("a project needs a Creator", () => {
  it("register refuses a project with no Creator unless a fixture says so on purpose", async () => {
    const fx = (await import("./test-helpers.js")).freshProject("no-creator");
    try {
      const dir = (await import("./test-helpers.js")).tempDir("no-creator-2");
      expect(() => fx.hub.register({ name: "Orphan", dir })).toThrow(/needs a Creator/);
      expect(() => fx.hub.register({ name: "Fixture", dir, allowNoCreator: true })).not.toThrow();
      const dir2 = (await import("./test-helpers.js")).tempDir("no-creator-3");
      expect(() => fx.hub.register({ name: "Owned", dir: dir2, creator: { session_id: "cre-0000-0000-0000", name: "boss" } })).not.toThrow();
    } finally { fx.cleanup(); }
  });
});

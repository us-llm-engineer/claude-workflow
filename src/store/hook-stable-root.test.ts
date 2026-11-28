// A hook command must not name a release folder, which the next deploy prunes.
import { describe, expect, it } from "vitest";
import { hookCommand, stableRoot } from "./hooks-install.js";

describe("stableRoot", () => {
  it("maps a release folder to the current link", () => { expect(stableRoot("/h/.claude/mcp-servers/claude-workflow/releases/97504bb35656")).toBe("/h/.claude/mcp-servers/claude-workflow/current"); });
  it("accepts a trailing slash", () => { expect(stableRoot("/x/releases/0123456789ab/")).toBe("/x/current"); });
  it("leaves any other root alone (a checkout, a test folder)", () => { expect(stableRoot("/work/claude-workflow")).toBe("/work/claude-workflow"); expect(stableRoot("/x/releases/not-a-sha")).toBe("/x/releases/not-a-sha"); });
});
describe("hookCommand", () => {
  it("runs the hook from the current link, never from a release folder", () => {
    const c = hookCommand("/b/claude-workflow/releases/97504bb35656", "demo-platform", "stuck-on-idle.mjs");
    expect(c).toBe("CW_PROJECT=demo-platform node /b/claude-workflow/current/hooks/stuck-on-idle.mjs");
    expect(c).not.toContain("releases");
  });
});

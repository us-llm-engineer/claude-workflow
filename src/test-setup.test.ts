// Guard: a test process can never see the human's real Claude sessions or install hooks for them.
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runningSessions } from "./store/creator-adopt.js";

describe("test isolation (Stop hook pollution, 2026-11-18)", () => {
  it("hooks are off and the config folder is a throwaway one, not ~/.claude", () => {
    expect(process.env.CW_NO_HOOK_INSTALL).toBe("1");
    expect(process.env.CLAUDE_CONFIG_DIR).toBeTruthy();
    expect(path.resolve(process.env.CLAUDE_CONFIG_DIR as string)).not.toBe(path.join(os.homedir(), ".claude"));
    expect(process.env.CLAUDE_CONFIG_DIR).toMatch(/cw-test-claude-/);
  });
  it("the default session list is empty", () => { expect(runningSessions()).toEqual([]); });
});

// LIVE-TEST FINDING 2026-11-17: after /clear Claude Code writes a NEW session id into its session file, and the MCP server kept answering with the first one it ever read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callingSession } from "./kit.js";

let dir: string; const ppid = process.ppid;
const write = (sessionId: string) => fs.writeFileSync(path.join(dir, "sessions", `${ppid}.json`), JSON.stringify({ pid: ppid, sessionId }));
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-")); fs.mkdirSync(path.join(dir, "sessions")); process.env.CLAUDE_CONFIG_DIR = dir; delete process.env.CW_TEST_SESSION; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); delete process.env.CLAUDE_CONFIG_DIR; });

describe("callingSession follows the session file", () => {
  it("answers with the session of the moment: a /clear (a new id in the same file) is seen on the very next call", () => {
    write("aaaaaaaa-0000-4000-8000-000000000001"); expect(callingSession()).toBe("aaaaaaaa-0000-4000-8000-000000000001");
    write("bbbbbbbb-0000-4000-8000-000000000002"); expect(callingSession(), "after /clear").toBe("bbbbbbbb-0000-4000-8000-000000000002");
    write("aaaaaaaa-0000-4000-8000-000000000001"); expect(callingSession(), "and back").toBe("aaaaaaaa-0000-4000-8000-000000000001");
  });
  it("with no session file the answer is null; the test override wins over the file", () => {
    expect(callingSession()).toBeNull();
    write("cccccccc-0000-4000-8000-000000000003"); process.env.CW_TEST_SESSION = "override-session-01"; expect(callingSession()).toBe("override-session-01");
  });
});

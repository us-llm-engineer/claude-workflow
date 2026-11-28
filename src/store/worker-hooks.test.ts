// Worker hooks (lease check + Stop hook) and the Cloud hook bundle.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { installHooksForWorker } from "./creator-adopt.js";
import { CREATOR_HOOKS, WORKER_HOOKS, hookBundle } from "./hooks-install.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SID = "11111111-1111-4111-8111-111111111111";

describe("worker hooks", () => {
  it("installs the lease check and the Stop hook into the Worker's own folder, idempotently; a session not on this machine is told to fetch the bundle", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wh-")), list = () => [{ session_id: SID, name: null, pid: 1, cwd }];
    const a = installHooksForWorker(SID, "demo", ROOT, list);
    expect(a).toMatchObject({ cloud: false, error: null, restart_needed: true }); expect(a.added.sort()).toEqual(["PreToolUse:lease-gate.mjs", "Stop:stuck-on-idle.mjs"]);
    const s = JSON.parse(fs.readFileSync(path.join(cwd, ".claude", "settings.local.json"), "utf8"));
    expect(JSON.stringify(s)).toContain("lease-gate.mjs"); expect(JSON.stringify(s)).not.toContain("research-gate");   // a Worker does not get the Creator's research gate
    expect(installHooksForWorker(SID, "demo", ROOT, list)).toMatchObject({ added: [], restart_needed: false });
    expect(installHooksForWorker(SID, "demo", ROOT, () => [])).toMatchObject({ cloud: true, added: [] });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  it("the bundle carries every hook script of its role with its content, commands that point at $HOME/cw-hooks, and the two variables", () => {
    for (const [role, specs] of [["creator", CREATOR_HOOKS], ["worker", WORKER_HOOKS]] as const) {
      const b = hookBundle(ROOT, "demo", role, "http://10.0.0.5:18640");
      for (const h of specs) { expect(b.files[h.file], `${role}: ${h.file}`).toBe(fs.readFileSync(path.join(ROOT, "hooks", h.file), "utf8")); expect(b.settings_local_json).toContain(`$HOME/cw-hooks/${h.file}`); }
      expect(Object.keys(b.files).sort()).toEqual([...new Set(specs.map((h) => h.file))].sort());
      expect(b.env).toEqual({ CW_PROJECT: "demo", CW_URL: "http://10.0.0.5:18640" }); expect(b.settings_local_json).toContain("CW_URL=http://10.0.0.5:18640");
    }
    expect(Object.keys(hookBundle(ROOT, "demo", "worker", "http://x:1").files)).not.toContain("research-gate.mjs");
  });
});

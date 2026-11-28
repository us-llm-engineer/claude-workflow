// delete_project removes the hooks create_project installed for the project it deletes, and stale ones of projects no longer registered.
// Every other hook (another project's, the human's own, a hand-written one) stays, and installing hooks for a new project is unchanged.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CREATOR_HOOKS, hookCommand, installCreatorHooks, uninstallProjectHooks } from "./hooks-install.js";

let dir: string, file: string;
const root = "/srv/cw/releases/0123456789ab";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "hu-")); file = path.join(dir, ".claude", "settings.local.json"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const read = () => JSON.parse(fs.readFileSync(file, "utf8")) as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>; other?: unknown };
const commands = () => Object.values(read().hooks ?? {}).flat().flatMap((b) => b.hooks.map((h) => h.command));

describe("uninstallProjectHooks", () => {
  it("removes exactly the dead project's hooks; another project's, the human's and a hand-written one stay; a backup is kept", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ other: 1, hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "node /home/me/my-own-hook.mjs" }] }] } }));
    installCreatorHooks(file, root, "doomed"); installCreatorHooks(file, root, "alive");
    const r = uninstallProjectHooks(file, "doomed");
    expect(r.error).toBeNull();
    expect(r.removed).toHaveLength(CREATOR_HOOKS.length);
    expect(commands().some((c) => c.includes("CW_PROJECT=doomed "))).toBe(false);
    expect(commands().filter((c) => c.includes("CW_PROJECT=alive "))).toHaveLength(CREATOR_HOOKS.length);
    expect(commands()).toContain("node /home/me/my-own-hook.mjs");
    expect(read().other).toBe(1);
    expect(fs.readFileSync(r.backup!, "utf8")).toContain("CW_PROJECT=doomed");
  });
  it("a test of the alias clears stale hooks of every unregistered project at once; a project whose alias merely starts the same stays", () => {
    installCreatorHooks(file, root, "old-a"); installCreatorHooks(file, root, "old-b"); installCreatorHooks(file, root, "old");
    const registered = new Set(["old"]);
    uninstallProjectHooks(file, (a) => !registered.has(a));
    expect(commands().every((c) => c.startsWith("CW_PROJECT=old node"))).toBe(true);
    expect(commands()).toHaveLength(CREATOR_HOOKS.length);
  });
  it("a hook file that is not one of the server's stays even with the dead alias; an empty event key is dropped", () => {
    installCreatorHooks(file, root, "doomed");
    const s = read(); s.hooks.PreToolUse!.push({ matcher: "Bash", hooks: [{ command: `CW_PROJECT=doomed node /x/hooks/something-else.mjs` } as never] }); fs.writeFileSync(file, JSON.stringify(s));
    uninstallProjectHooks(file, "doomed");
    expect(commands()).toEqual(["CW_PROJECT=doomed node /x/hooks/something-else.mjs"]);
    expect(read().hooks.Stop).toBeUndefined();
  });
  it("a quoted path (spaces) is recognised; nothing to remove writes nothing; a damaged file is left untouched", () => {
    const spaced = "/srv/my cw/releases/0123456789ab";
    installCreatorHooks(file, spaced, "doomed");
    expect(commands()[0]).toBe(hookCommand(spaced, "doomed", CREATOR_HOOKS[0]!.file));
    expect(uninstallProjectHooks(file, "doomed").removed).toHaveLength(CREATOR_HOOKS.length);
    const before = fs.readFileSync(file, "utf8");
    expect(uninstallProjectHooks(file, "doomed")).toEqual({ removed: [], backup: null, error: null });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    fs.writeFileSync(file, "{broken");
    expect(uninstallProjectHooks(file, "doomed").error).toMatch(/not valid JSON/);
    expect(fs.readFileSync(file, "utf8")).toBe("{broken");
    expect(uninstallProjectHooks(path.join(dir, "missing.json"), "doomed")).toEqual({ removed: [], backup: null, error: null });
  });
  it("installing for a new project still works after a removal (the install logic is untouched)", () => {
    installCreatorHooks(file, root, "doomed"); uninstallProjectHooks(file, "doomed");
    expect(installCreatorHooks(file, root, "fresh").added).toHaveLength(CREATOR_HOOKS.length);
  });
});

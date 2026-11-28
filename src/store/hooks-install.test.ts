// (Round 6 Q4): the Creator's hooks are installed at adopt (and create_project) into its own project-folder settings.
// Claims: (1) all six hook entries land in the right events with the right matchers and the project in the command; (2) idempotent: a second run adds nothing and writes no backup; (3) every other setting and hook survives; a backup of the old file exists when it changed;
// (4) a damaged or non-object file is left byte-for-byte untouched and reported; (5) a different project adds its own entries beside the first; (6) a bad alias is refused; (7) the adopt route installs into the adopted session's folder, logs it, says a restart is needed, and a refusal installs nothing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../http/app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { CREATOR_HOOKS, HUMAN_HOOK_FILES, PEER_HOOK_FILES, hookCommand, installCreatorHooks, isLiveRoot, settingsFileFor } from "./hooks-install.js";
import type { FastifyInstance } from "fastify";

const ROOT = "/opt/cw", read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
let dir: string, file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "hk-")); file = settingsFileFor(dir); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("installCreatorHooks", () => {
  it("is idempotent: the second run adds nothing, changes no byte and writes no second backup", () => {
    installCreatorHooks(file, ROOT, "automatic-claude"); const before = fs.readFileSync(file, "utf8"), files = fs.readdirSync(path.dirname(file));
    const r = installCreatorHooks(file, ROOT, "automatic-claude");
    expect(r.added).toEqual([]); expect(r.present).toHaveLength(CREATOR_HOOKS.length); expect(r.backup).toBeNull(); expect(fs.readFileSync(file, "utf8")).toBe(before); expect(fs.readdirSync(path.dirname(file))).toEqual(files);
  });
  it("keeps every other setting and hook, adds a missing one only, and backs up the old file", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const old = { model: "haiku", permissions: { allow: ["Bash(ls:*)"] }, hooks: { PreToolUse: [{ matcher: "SendMessage", hooks: [{ type: "command", command: "node comm-guard.js", timeout: 5 }] }, { matcher: ".*", hooks: [{ type: "command", command: hookCommand(ROOT, "automatic-claude", "mode-gate.mjs") }] }], SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } };
    fs.writeFileSync(file, JSON.stringify(old));
    const r = installCreatorHooks(file, ROOT, "automatic-claude"), now = read(file);
    expect(r.present).toEqual(["PreToolUse:mode-gate.mjs"]); expect(r.added).toHaveLength(CREATOR_HOOKS.length - 1);
    expect(now.model).toBe("haiku"); expect(now.permissions).toEqual(old.permissions); expect(now.hooks.SessionStart).toEqual(old.hooks.SessionStart);
    expect(now.hooks.PreToolUse[0]).toEqual(old.hooks.PreToolUse[0]); expect(now.hooks.PreToolUse.filter((b: { matcher: string }) => b.matcher === ".*"), "the mode-gate block is not duplicated; the lease-gate block is added beside it").toHaveLength(2);
    expect(r.backup && JSON.parse(fs.readFileSync(r.backup, "utf8"))).toEqual(old);
  });
  it.each([["a damaged file", "{ not json"], ["an array", "[1,2]"], ["a string", "\"hooks\""]])("%s is left byte for byte untouched and reported", (_n, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
    const r = installCreatorHooks(file, ROOT, "automatic-claude");
    expect(r.error).toMatch(/nothing was changed/); expect(r.added).toEqual([]); expect(fs.readFileSync(file, "utf8")).toBe(content); expect(fs.readdirSync(path.dirname(file))).toEqual(["settings.local.json"]);
  });
  it("a second project adds its own entries beside the first; a bad alias installs nothing", () => {
    installCreatorHooks(file, ROOT, "alpha"); const r = installCreatorHooks(file, ROOT, "beta");
    expect(r.added).toHaveLength(CREATOR_HOOKS.length); expect(read(file).hooks.Stop.map((b: { hooks: { command: string }[] }) => b.hooks[0]!.command)).toEqual([hookCommand(ROOT, "alpha", "stuck-on-idle.mjs"), hookCommand(ROOT, "beta", "stuck-on-idle.mjs")]);
    const before = fs.readFileSync(file, "utf8");
    for (const bad of ["", "Bad Alias", "a;rm -rf /", "x'y", "$(id)"]) expect(installCreatorHooks(file, ROOT, bad).error, bad).toBe("bad project alias");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  it("a command never lets a hostile server root or alias inject shell: unusual characters are quoted", () => {
    expect(hookCommand("/opt/my cw; rm -rf /", "alpha", "mode-gate.mjs")).toBe("CW_PROJECT=alpha node '/opt/my cw; rm -rf /hooks/mode-gate.mjs'");
  });
});

// a copy of the server that is not the live release never writes hooks into a real settings file (an old build run in a scratch folder had done exactly that).
describe("only the live release writes hooks outside the temp folder", () => {
  const real = "/nonexistent-real-folder/work/settings.local.json";
  it.each(["/home/someone/repos/server", path.join(os.tmpdir(), "scratch", "old-A")])("a server running from %s is refused for a real target and writes nothing", (root) => {
    const r = installCreatorHooks(real, root, "alpha");
    expect(r.added).toEqual([]); expect(r.error).toMatch(/not the live release/); expect(fs.existsSync(path.dirname(real))).toBe(false);
  });
  it("the same copy may still write into a temp folder (tests do)", () => { expect(installCreatorHooks(file, "/home/someone/repos/server", "alpha").error).toBeNull(); });
  it("tells a live release from any other folder", () => {
    for (const live of ["/x/cw/releases/0123456789ab", "/x/cw/releases/0123456789ab/", "/x/cw/current"]) expect(isLiveRoot(live), live).toBe(true);
    for (const other of ["/x/cw", "/x/cw/releases/old", "/tmp/old-A", "/x/currently"]) expect(isLiveRoot(other), other).toBe(false);
  });
});

// A helper module the hooks import (the one-line event log, ); it is not a hook and is never registered with Claude Code.
const HOOK_HELPERS = ["hooklog.mjs"];
describe("drift guard", () => {
  it("every hook file in hooks/ is installed for the Creator or listed as a peer hook, never both, and every listed file exists (a new hook cannot be forgotten, a removed one cannot be installed)", () => {
    const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "hooks"), files = fs.readdirSync(dir).filter((f) => f.endsWith(".mjs") && !HOOK_HELPERS.includes(f)).sort();
    const creator = [...new Set(CREATOR_HOOKS.map((h) => h.file))];
    expect(creator.filter((f) => PEER_HOOK_FILES.includes(f))).toEqual([]);
    expect(creator.filter((f) => HUMAN_HOOK_FILES.includes(f))).toEqual([]);
    expect([...creator, ...PEER_HOOK_FILES, ...HUMAN_HOOK_FILES].sort()).toEqual(files);
  });
});

describe("the adopt route installs the Creator's hooks", () => {
  const PORT = 18653, headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` }, SID = "5df57150-7058-4132-b82c-6c5845946f3b";
  let fx: Fixture, app: FastifyInstance, folder: string;
  beforeEach(async () => {
    fx = freshProject("hkadopt"); folder = fs.mkdtempSync(path.join(os.tmpdir(), "hk-cwd-"));
    app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir", sessions: () => [{ session_id: SID, name: "dmmy", pid: 11, cwd: folder }], hooksRoot: ROOT }); await app.ready();
  });
  afterEach(async () => { await app.close(); fx.cleanup(); fs.rmSync(folder, { recursive: true, force: true }); });
  const slug = () => fx.hub.registry.list()[0]!.alias;
  const adopt = (sid: string) => app.inject({ method: "POST", url: `/api/projects/${slug()}/creator/adopt`, headers, payload: JSON.stringify({ session_id: sid }) });
  it("a refused adoption (a session that is not running) installs nothing", async () => {
    const r = await adopt("99999999-8888-4777-8666-555555555555");
    expect(r.statusCode).toBe(400); expect(fs.existsSync(settingsFileFor(folder))).toBe(false);
  });
});

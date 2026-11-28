// The Creator's hooks: installed at adopt (and create_project) into the Creator's OWN project-folder settings, with a backup, idempotently, keeping every other hook. Claude Code loads hooks when a session starts, so the caller tells the human to restart the Creator once.
// Only the Creator's session gets them; lower-level peers get a harness. The hooks only talk to the back-end over HTTP.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface HookSpec { event: "PreToolUse" | "PostToolUse" | "Stop"; matcher?: string; file: string }
/** Hooks that belong on a PEER's session (or on every session), not on the Creator's: installed by the peer side (the plan), never by installCreatorHooks. The drift guard checks every file in hooks/ is in exactly one of the two lists. */
export const PEER_HOOK_FILES = ["read-gate.mjs"];   // posttooluse-reflect: every session, installed in user settings
/** Files that belong to the HUMAN's own controls (the --fix-me start-up reminder and the shared human-state reader): neither this server nor an agent installs them; the human's tooling does. Listed so the drift guard still sees every file. */
export const HUMAN_HOOK_FILES: string[] = [];
export const CREATOR_HOOKS: HookSpec[] = [
  { event: "PreToolUse", matcher: ".*", file: "lease-gate.mjs" },   // the pre-action lease check: blocks ONLY a message to a peer (no usable lease, or Build-plan craft); every other tool is never blocked
  { event: "PreToolUse", matcher: ".*", file: "mode-gate.mjs" },
  { event: "PreToolUse", matcher: "WebSearch", file: "peer-search.mjs" },
  { event: "PostToolUse", matcher: "WebSearch", file: "peer-search.mjs" },
  { event: "Stop", file: "stuck-on-idle.mjs" },
];
/** The hooks of a Worker session (a session that holds a Work order): the same pre-action lease check, and the Stop hook that sends it back once when it ends its turn with the order unfinished. */
export const WORKER_HOOKS: HookSpec[] = [
  { event: "PreToolUse", matcher: ".*", file: "lease-gate.mjs" },
  { event: "Stop", file: "stuck-on-idle.mjs" },
];
type Block = { matcher?: string; hooks?: { type?: string; command?: string }[] };
const quoteArg = (a: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
/** The server runs from a release folder (<base>/releases/<sha>), which a later deploy PRUNES. A hook written into a settings file must not name it: it runs from the stable <base>/current link
 *  instead. */
export const stableRoot = (serverRoot: string): string => { const m = /^(.*)\/releases\/[0-9a-f]{12}\/?$/.exec(serverRoot); return m ? path.join(m[1]!, "current") : serverRoot; };
export const hookCommand = (serverRoot: string, project: string, file: string): string => `CW_PROJECT=${quoteArg(project)} node ${quoteArg(path.join(stableRoot(serverRoot), "hooks", file))}`;
export const settingsFileFor = (cwd: string): string => path.join(cwd, ".claude", "settings.local.json");
/** The live release (a release folder, or the `current` link to one): the only server that may write hooks into a settings file outside the temp folder. */
export const isLiveRoot = (serverRoot: string): boolean => /\/releases\/[0-9a-f]{12}\/?$/.test(serverRoot) || path.basename(serverRoot) === "current";
const inTempFolder = (file: string): boolean => [os.tmpdir(), fs.realpathSync(os.tmpdir())].some((t) => path.resolve(file).startsWith(path.resolve(t) + path.sep));

/** Adds each missing hook of CREATOR_HOOKS for this project. Returns which were added and where the backup went. A hook is "present" when the same event holds a block with the same matcher and a command that runs the same hook file for the same project. Never throws on a missing or damaged settings file: a damaged file is left untouched and reported. */
export function installCreatorHooks(settingsFile: string, serverRoot: string, project: string, specs: HookSpec[] = CREATOR_HOOKS): { added: string[]; present: string[]; backup: string | null; error: string | null } {
  if (!/^[a-z0-9]+([-_][a-z0-9]+)*$/.test(project)) return { added: [], present: [], backup: null, error: "bad project alias" };
  // a test run from a COPY of the server, without the test setup, wrote hooks for a made-up project into a real folder's settings, and both sessions there lost their peer tools.
  if (!isLiveRoot(serverRoot) && !inTempFolder(settingsFile)) return { added: [], present: [], backup: null, error: `no hook is written: this server runs from ${serverRoot}, which is not the live release. Only the live release writes hooks into a real settings file.` };
  let raw = "", s: Record<string, any> = {};
  try { raw = fs.readFileSync(settingsFile, "utf8"); } catch { raw = ""; }
  if (raw.trim()) { try { s = JSON.parse(raw); } catch { return { added: [], present: [], backup: null, error: "the settings file is not valid JSON, so nothing was changed" }; } }
  if (typeof s !== "object" || s === null || Array.isArray(s)) return { added: [], present: [], backup: null, error: "the settings file is not an object, so nothing was changed" };
  const hooks = ((s.hooks ??= {}) as Record<string, Block[]>), added: string[] = [], present: string[] = [];
  for (const h of specs) {
    const list = (hooks[h.event] ??= []), cmd = hookCommand(serverRoot, project, h.file);
    const has = list.some((b) => (b.matcher ?? undefined) === h.matcher && b.hooks?.some((x) => x.command === cmd));
    if (has) { present.push(`${h.event}:${h.file}`); continue; }
    list.push({ ...(h.matcher !== undefined ? { matcher: h.matcher } : {}), hooks: [{ type: "command", command: cmd }] }); added.push(`${h.event}:${h.file}`);
  }
  if (!added.length) return { added, present, backup: null, error: null };
  let backup: string | null = null;
  try { fs.mkdirSync(path.dirname(settingsFile), { recursive: true }); if (raw) { backup = `${settingsFile}.bak-cw-${Date.now()}`; fs.copyFileSync(settingsFile, backup); } } catch { return { added: [], present, backup: null, error: "could not back up the settings file, so nothing was changed" }; }
  const tmp = `${settingsFile}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n"); fs.renameSync(tmp, settingsFile); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } return { added: [], present, backup, error: `could not write the settings file: ${(e as Error).message}` }; }
  return { added, present, backup, error: null };
}

/** The reverse of installCreatorHooks, for a deleted project: removes every hook
 *  this server installed for a dead project (`dead` is its alias, or a test of an alias, e.g. "no longer registered"; a command that runs one of the Creator or Worker hook files with
 *  CW_PROJECT set to that alias), drops a block left empty, and keeps every other hook. Backs the file up first. Never throws; a missing or damaged file is left untouched. */
export function uninstallProjectHooks(settingsFile: string, dead: string | ((alias: string) => boolean)): { removed: string[]; backup: string | null; error: string | null } {
  if (typeof dead === "string" && !/^[a-z0-9]+([-_][a-z0-9]+)*$/.test(dead)) return { removed: [], backup: null, error: "bad project alias" };
  const isDead = typeof dead === "string" ? (a: string) => a === dead : dead;
  let raw = "";
  try { raw = fs.readFileSync(settingsFile, "utf8"); } catch { return { removed: [], backup: null, error: null }; }
  let s: Record<string, any>;
  try { s = JSON.parse(raw); } catch { return { removed: [], backup: null, error: "the settings file is not valid JSON, so nothing was changed" }; }
  if (!s || typeof s !== "object" || !s.hooks || typeof s.hooks !== "object") return { removed: [], backup: null, error: null };
  const files = new Set([...CREATOR_HOOKS, ...WORKER_HOOKS].map((h) => h.file)), removed: string[] = [];
  const ours = (cmd: unknown): string | null => {
    const arg = String.raw`('(?:[^']|'\\'')*'|\S+)`, m = typeof cmd === "string" ? new RegExp(`^CW_PROJECT=${arg} node ${arg}$`).exec(cmd) : null;
    if (!m) return null;
    const unq = (a: string) => (a.startsWith("'") ? a.slice(1, -1).replace(/'\\''/g, "'") : a);
    const alias = unq(m[1]!), file = path.basename(unq(m[2]!));
    return files.has(file) && isDead(alias) ? `${file} (${alias})` : null;
  };
  for (const [event, blocks] of Object.entries(s.hooks as Record<string, Block[]>)) {
    if (!Array.isArray(blocks)) continue;
    const kept: Block[] = [];
    for (const b of blocks) {
      if (!Array.isArray(b?.hooks)) { kept.push(b); continue; }
      const left = b.hooks.filter((x) => { const f = ours(x?.command); if (f) removed.push(`${event}:${f}`); return !f; });
      if (left.length) kept.push({ ...b, hooks: left });
      else if (!b.hooks.length) kept.push(b);   // an empty block that was already there stays as it was
    }
    if (kept.length) (s.hooks as Record<string, Block[]>)[event] = kept; else delete (s.hooks as Record<string, Block[]>)[event];
  }
  if (!removed.length) return { removed, backup: null, error: null };
  const backup = `${settingsFile}.bak-cw-${Date.now()}`;
  try { fs.copyFileSync(settingsFile, backup); } catch { return { removed: [], backup: null, error: "could not back up the settings file, so nothing was changed" }; }
  const tmp = `${settingsFile}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n"); fs.renameSync(tmp, settingsFile); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* none */ } return { removed: [], backup, error: `could not write the settings file: ${(e as Error).message}` }; }
  return { removed, backup, error: null };
}

/** For a session on a Cloud VM, whose settings file this server cannot reach: everything to put there. `settings_local_json` is the hooks block (commands point at `$HOME/cw-hooks/`), `files` are the hook scripts to copy to that folder, `env` the two variables each hook reads (CW_URL must reach this server, for example through a tunnel). */
export function hookBundle(serverRoot: string, project: string, role: "creator" | "worker", url: string): { settings_local_json: string; files: Record<string, string>; env: Record<string, string>; where: string } {
  const specs = role === "worker" ? WORKER_HOOKS : CREATOR_HOOKS, hooks: Record<string, Block[]> = {}, files: Record<string, string> = {};
  for (const h of specs) {
    (hooks[h.event] ??= []).push({ ...(h.matcher !== undefined ? { matcher: h.matcher } : {}), hooks: [{ type: "command", command: `CW_PROJECT=${quoteArg(project)} CW_URL=${quoteArg(url)} node "$HOME/cw-hooks/${h.file}"` }] });
    if (!files[h.file]) files[h.file] = fs.readFileSync(path.join(serverRoot, "hooks", h.file), "utf8");
  }
  return { settings_local_json: JSON.stringify({ hooks }, null, 2), files, env: { CW_PROJECT: project, CW_URL: url }, where: "write the hook files to $HOME/cw-hooks/ and merge settings_local_json into <the session's folder>/.claude/settings.local.json on the VM, then restart the session" };
}

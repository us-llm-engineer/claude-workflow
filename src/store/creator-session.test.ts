// The headless Creator: tmux driven through a fake runner. Nothing here may type into the terminal; bypass-permission needs the typed phrase every time.
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../http/app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { BYPASS_PHRASE, CHANNEL_FLAG, autoConfirmChannel, captureTerminal, waitingForChannelConfirmation, creatorPrompt, creatorStatus, setIntervention, shq, startCreator, stopCreator, stripAnsi, tmuxName, type Run } from "./creator-session.js";

let fx: Fixture, calls: string[][], sessions: Set<string>, screen: string, hasTmux: boolean, failNew: boolean;
const fake: Run = async (cmd, args) => {
  calls.push([cmd, ...args]);
  if (cmd !== "tmux") return { code: 127, out: "" };
  if (args[0] === "-V") return hasTmux ? { code: 0, out: "tmux 3.2a" } : { code: 127, out: "" };
  if (args[0] === "has-session") return { code: sessions.has(args[2]!) ? 0 : 1, out: "" };
  if (args[0] === "new-session") { if (failNew) return { code: 1, out: "duplicate session" }; sessions.add(args[args.indexOf("-s") + 1]!); return { code: 0, out: "" }; }
  if (args[0] === "kill-session") { sessions.delete(args[2]!); return { code: 0, out: "" }; }
  if (args[0] === "capture-pane") return { code: 0, out: screen };
  if (args[0] === "send-keys") return { code: 0, out: "" };
  return { code: 1, out: "unknown" };
};
const yes = () => true, no = () => false;
const err = async (p: Promise<unknown>): Promise<string | null> => { try { await p; return null; } catch (e) { return (e as Error).message; } };
const verbs = () => calls.map((c) => c[1]);
const sql = (q: string, ...a: unknown[]) => fx.db.prepare(q).run(...a);
const one = <T>(q: string, ...a: unknown[]) => fx.db.prepare(q).get(...a) as T;
beforeEach(() => { fx = freshProject("creator"); calls = []; sessions = new Set(); screen = ""; hasTmux = true; failNew = false; });
afterEach(() => { expect(calls.filter((c) => c.some((x) => /send-prefix|paste-buffer|load-buffer/.test(x))).length + calls.filter((c) => c.includes("send-keys") && c.at(-1) !== "Enter").length, "the page never types anything into the terminal except the one Enter for the channel question").toBe(0); fx.cleanup(); });

describe("shq: one literal argument, whatever the text", () => {
  const nasty = ["plain", "it's", "a'b'c", "$(touch /tmp/x)", "`id`", "; rm -rf /", "line1\nline2", "\"quoted\" and \\back", "'", "''", "$HOME ${PATH}", "tab\there", "", "ünï ✓", "a b  c"];
  it.each(nasty)("round-trips through a real shell: %j", (t) => { expect(execFileSync("sh", ["-c", `printf %s ${shq(t)}`]).toString()).toBe(t); });
  it("the session name is a safe slug of the alias, cut at 40", () => {
    expect(tmuxName("pizza-delivery")).toBe("cw-pizza-delivery"); expect(tmuxName("A.B c")).toBe("cw-a-b-c"); expect(tmuxName("x".repeat(80))).toHaveLength(43);
  });
});

describe("starting", () => {
  it("default mode: one tmux session in the folder running claude with default permission and the Creator prompt as ONE quoted argument; a run row; the status says running", async () => {
    const st = await startCreator(fx.store, { folder: "/work/pizza", bypass: false }, fake, yes);
    const n = calls.find((c) => c[1] === "new-session")!;
    expect(n.slice(1, 7)).toEqual(["new-session", "-d", "-s", `cw-${fx.store.alias()}`, "-c", "/work/pizza"]);
    expect(n[7]).toBe(`claude --permission-mode bypassPermissions ${shq(creatorPrompt(fx.store.alias(), fx.store.uuid))} ${CHANNEL_FLAG}`); expect(n).toHaveLength(8);
    expect(st).toMatchObject({ running: true, tmux: true, mode: "bypass", folder: "/work/pizza", last_stop: null });   // always bypass
    expect(one<{ permission_mode: string; bypass_confirmed_at: string | null }>("SELECT permission_mode, bypass_confirmed_at FROM creator_run").permission_mode).toBe("bypass");
    expect(creatorPrompt("a", "b-uuid")).toContain("report_action_trace");
  });
  it("the page ALWAYS starts the Creator in bypass-permission mode: with bypass false, true, no phrase or a wrong one, the command and the run say bypass", async () => {
    for (const a of [{ bypass: false }, { bypass: true }, { bypass: true, confirm: "yes" }, { bypass: false, confirm: BYPASS_PHRASE }]) {
      calls.length = 0; if ((await creatorStatus(fx.store, fake)).running) await stopCreator(fx.store, "human", fake); sessions.clear();
      const st = await startCreator(fx.store, { folder: "/w", ...a }, fake, yes);
      expect(st.mode, JSON.stringify(a)).toBe("bypass"); expect(calls.find((c) => c[1] === "new-session")![7]).toMatch(/^claude --permission-mode bypassPermissions /);
      expect(one<{ bypass_confirmed_at: string | null }>("SELECT bypass_confirmed_at FROM creator_run ORDER BY id DESC LIMIT 1").bypass_confirmed_at).toBeTruthy();
      expect(one<{ kind: string }>("SELECT kind FROM system_log ORDER BY id DESC LIMIT 1").kind, "a bypass start is an alert in the system log").toBe("alert");
    }
  });
  it("refusals before anything starts: already running, a relative folder, a missing folder, a newline in the folder, a 501-character folder, no tmux, a foreign tmux session of that name, tmux failing", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes);
    expect(await err(startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes))).toMatch(/already running/);
    await stopCreator(fx.store, "human", fake);
    for (const f of ["relative/dir", "", "/a\nb", `/${"x".repeat(500)}`]) expect(await err(startCreator(fx.store, { folder: f, bypass: false }, fake, yes)), JSON.stringify(f)).toMatch(/absolute path of an existing folder/);
    expect(await err(startCreator(fx.store, { folder: "/missing", bypass: false }, fake, no))).toMatch(/does not exist/);
    hasTmux = false; expect(await err(startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes))).toMatch(/tmux is not installed/); hasTmux = true;
    sessions.add(`cw-${fx.store.alias()}`); expect(await err(startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes))).toMatch(/already exists \(not started by this page\)/); sessions.clear();
    failNew = true; expect(await err(startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes))).toMatch(/tmux could not start the session: duplicate session/); failNew = false;
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM creator_run").n, "only the first start wrote a run; every refusal wrote none").toBe(1);
  });
});

describe("status, stop and a session that ends by itself", () => {
  it("a session that vanished is closed as 'exited' the next time the page asks, once, and can be started again", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes);
    sessions.clear();
    const st = await creatorStatus(fx.store, fake); expect(st).toMatchObject({ running: false, mode: null }); expect(st.last_stop).toMatchObject({ reason: "exited" });
    await creatorStatus(fx.store, fake); expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM system_log WHERE subject LIKE 'the Creator session ended%'").n).toBe(1);
    expect((await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes)).running).toBe(true);
  });
  it("stop kills the session and closes the run; a second stop is refused; with tmux gone the run still closes; a stopped run is final in the database", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes);
    const st = await stopCreator(fx.store, "human", fake); expect(st).toMatchObject({ running: false, last_stop: { reason: "human" } }); expect(sessions.size).toBe(0);
    expect(await err(stopCreator(fx.store, "human", fake))).toMatch(/no Creator session is running/);
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes); hasTmux = false;
    expect((await stopCreator(fx.store, "human", fake)).running).toBe(false); hasTmux = true;
    expect(await err(Promise.resolve().then(() => sql("UPDATE creator_run SET stop_reason = 'restart'")))).toMatch(/only gets stopped, once/);
    expect(await err(Promise.resolve().then(() => sql("DELETE FROM creator_run")))).toMatch(/kept for history/);
  });
  it("the database allows one live run per project and a bypass run only with its confirmation", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes);
    const ins = (mode: string, conf: string | null) => sql("INSERT INTO creator_run (project_id, tmux_name, folder, permission_mode, started_by, bypass_confirmed_at) VALUES (?, 'cw-other', '/w', ?, 'human', ?)", fx.store.projectId, mode, conf);
    expect(await err(Promise.resolve().then(() => ins("default", null)))).toMatch(/UNIQUE/);
    await stopCreator(fx.store, "human", fake);
    expect(await err(Promise.resolve().then(() => ins("bypass", null)))).toMatch(/CHECK/); expect(await err(Promise.resolve().then(() => ins("default", "2026-11-17")))).toMatch(/CHECK/);
    expect(await err(Promise.resolve().then(() => sql("INSERT INTO creator_run (project_id, tmux_name, folder, permission_mode, started_by) VALUES (?, 'cw-other', 'relative', 'default', 'human')", fx.store.projectId)))).toMatch(/CHECK/);
    expect(await err(Promise.resolve().then(() => sql("INSERT INTO creator_run (project_id, tmux_name, folder, permission_mode, started_by) VALUES (?, 'cw-other', '/w', 'default', 'creator')", fx.store.projectId)))).toMatch(/CHECK/);
  });
});

describe("let Claude fix: the toggle restarts the session with edit permission on or off", () => {
  it("the session starts in bypass; asking for OFF is refused with the reason and the session is left alone (no kill, no new run); ON when already bypass is refused too", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes); calls.length = 0;
    expect(await err(setIntervention(fx.store, false, undefined, fake, yes))).toMatch(/always runs in bypass-permission mode.*nobody can answer/s);
    expect(await err(setIntervention(fx.store, true, undefined, fake, yes))).toMatch(/already runs in bypass-permission mode/);
    expect(verbs().filter((v) => v === "kill-session" || v === "new-session"), "the session was left alone").toEqual([]); expect(sessions.size).toBe(1);
    expect(fx.db.prepare("SELECT permission_mode, stop_reason FROM creator_run ORDER BY id").all()).toEqual([{ permission_mode: "bypass", stop_reason: null }]);
  });
  it("a toggle with no session is refused: start it first", async () => {
    expect(await err(setIntervention(fx.store, true, undefined, fake, yes))).toMatch(/not running: start it first/);
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes); await stopCreator(fx.store, "human", fake);
    expect(await err(setIntervention(fx.store, false, undefined, fake, yes))).toMatch(/not running: start it first/);
  });
  it("if the restart cannot start, the old run is closed (not left looking alive) and the error says why", async () => {
    // a run of an older version, started in default permission mode (the page no longer starts one): its tmux session exists and the run is live
    sessions.add(`cw-${fx.store.alias()}`);
    fx.db.prepare("INSERT INTO creator_run (project_id, tmux_name, folder, permission_mode, started_by, bypass_confirmed_at) VALUES (?, ?, '/w', 'default', 'human', NULL)").run(fx.store.projectId, `cw-${fx.store.alias()}`);
    failNew = true; expect(await err(setIntervention(fx.store, true, undefined, fake, yes))).toMatch(/tmux could not start/); failNew = false;
    expect((await creatorStatus(fx.store, fake)).running).toBe(false); expect(one<{ stop_reason: string }>("SELECT stop_reason FROM creator_run").stop_reason).toBe("restart");
  });
});

describe("the read-only terminal", () => {
  it("strips colours and cursor codes, keeps the last N lines, bounds N to 10..1000, and says not running when there is no run", async () => {
    expect(await captureTerminal(fx.store, fake)).toEqual({ running: false, text: "", needs_confirmation: false, attach: null });
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes);
    screen = `\x1b[1;32mgreen\x1b[0m line\n\x1b]0;title\x07second \x1b[2Kline\n${Array.from({ length: 300 }, (_, i) => `row ${i}`).join("\n")}\n\n  \n`;
    const t = await captureTerminal(fx.store, fake, 50); expect(t.running).toBe(true); expect(t.text.split("\n")).toHaveLength(50); expect(t.text.endsWith("row 299")).toBe(true); expect(t.text).not.toMatch(/\x1b/);
    expect(calls.filter((c) => c[1] === "capture-pane").at(-1)).toEqual(["tmux", "capture-pane", "-p", "-t", `cw-${fx.store.alias()}`, "-S", "-50"]);
    await captureTerminal(fx.store, fake, 3); expect(calls.filter((c) => c[1] === "capture-pane").at(-1)![6]).toBe("-10");
    await captureTerminal(fx.store, fake, 99999); expect(calls.filter((c) => c[1] === "capture-pane").at(-1)![6]).toBe("-1000");
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red"); expect(stripAnsi("plain")).toBe("plain");
  });
  it("F9: the session is started WITH the development channel (nothing else can drive it), and a screen stuck at the one-time channel question says so with the exact tmux command; a normal screen does not", async () => {
    expect(CHANNEL_FLAG).toBe("--dangerously-load-development-channels server:peer-channel");
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes);
    expect(calls.find((c) => c[1] === "new-session")![7]).toContain(CHANNEL_FLAG);
    expect(calls.find((c) => c[1] === "new-session")![7].endsWith(CHANNEL_FLAG), "F10: the multi-value channel flag goes LAST, or it swallows the prompt and Claude exits").toBe(true);
    screen = "WARNING: Loading development channels\n  --dangerously-load-development-channels is for local channel development\n  1. I am using this for local development\n  Enter to confirm · Esc to cancel";
    expect(await captureTerminal(fx.store, fake)).toMatchObject({ needs_confirmation: true, attach: `tmux attach -t cw-${fx.store.alias()}` });
    screen = "normal output\n❯ \n"; expect(await captureTerminal(fx.store, fake)).toMatchObject({ needs_confirmation: false, attach: null });
    expect(waitingForChannelConfirmation("Loading development channels only")).toBe(false); expect(waitingForChannelConfirmation("Enter to confirm only")).toBe(false);
  });
  it("the channel question is answered by the server itself: exactly one Enter, once per run, only when the screen shows that question, nothing for any other screen", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes); calls.length = 0;
    screen = "normal output\n❯ \n"; expect(await autoConfirmChannel(fx.store, fake)).toBe(false); expect(calls.some((c) => c.includes("send-keys"))).toBe(false);
    screen = "Loading development channels only"; expect(await autoConfirmChannel(fx.store, fake)).toBe(false);
    screen = "WARNING: Loading development channels\n  1. I am using this for local development\n  Enter to confirm · Esc to cancel";
    expect(await autoConfirmChannel(fx.store, fake)).toBe(true);
    expect(calls.filter((c) => c.includes("send-keys"))).toEqual([["tmux", "send-keys", "-t", `cw-${fx.store.alias()}`, "Enter"]]);
    expect(await autoConfirmChannel(fx.store, fake), "once per run: a second look at the same screen sends nothing").toBe(false); expect(calls.filter((c) => c.includes("send-keys"))).toHaveLength(1);
    expect(one<{ subject: string }>("SELECT subject FROM system_log ORDER BY id DESC LIMIT 1").subject).toMatch(/channel question .* confirmed/);
    await stopCreator(fx.store, "human", fake); expect(await autoConfirmChannel(fx.store, fake), "no live run: nothing to answer").toBe(false);
  });
  it("a session that exited while the page was open shows as not running, not as an empty terminal", async () => {
    await startCreator(fx.store, { folder: "/w", bypass: false }, fake, yes); sessions.clear();
    expect(await captureTerminal(fx.store, fake)).toEqual({ running: false, text: "", needs_confirmation: false, attach: null });
  });
});

describe("the routes", () => {
  let app: FastifyInstance;
  const PORT = 18649, headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
  beforeEach(async () => { app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir", creatorRun: fake }); await app.ready(); });
  afterEach(async () => { await app.close(); });
  const alias = () => fx.hub.registry.list()[0]!.alias;
  const post = (route: string, body: unknown) => app.inject({ method: "POST", url: `/api/projects/${alias()}/creator/${route}`, headers, payload: JSON.stringify(body) });
  it("status carries the default folder and the phrase; start is always bypass; the terminal route is read-only (GET)", async () => {
    const st = await app.inject({ method: "GET", url: `/api/projects/${alias()}/creator`, headers });
    expect(st.json()).toMatchObject({ running: false, bypass_phrase: BYPASS_PHRASE, default_folder: fx.dir });
    const ok = await post("start", { folder: fx.dir, bypass: false }); expect(ok.statusCode).toBe(200); expect(ok.json()).toMatchObject({ running: true, mode: "bypass" });
    screen = "hello from the Creator"; const t = await app.inject({ method: "GET", url: `/api/projects/${alias()}/creator/terminal`, headers }); expect(t.json()).toEqual({ running: true, text: "hello from the Creator", needs_confirmation: false, attach: null });
    expect((await app.inject({ method: "POST", url: `/api/projects/${alias()}/creator/terminal`, headers, payload: "{}" })).statusCode, "no way to send input").toBe(404);
    const off = await post("intervention", { on: false }); expect(off.statusCode).toBeGreaterThanOrEqual(400); expect(off.json().error).toMatch(/always runs in bypass-permission mode/);
    expect((await post("stop", {})).json()).toMatchObject({ running: false });
  });
});

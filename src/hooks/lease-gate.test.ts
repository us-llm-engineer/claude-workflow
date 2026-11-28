// The pre-action lease check, tested as a REAL child process against a fake back-end: hooks/lease-gate.mjs.
// the hook blocked EVERY tool (Bash included) while the back-end did not answer. Now only a tool that sends a message to a PEER can be blocked: no usable lease, or Build-plan craft mode. Every other tool is never blocked.
// Claims: a valid cache allows with no network call; at 80 s or less it renews first; a stale epoch re-acquires once; garbage input, no session and CW_LEASE=off allow; a peer message with no usable answer is DENIED (fail closed) with why and what to do, and so is one in Build-plan craft; a back-end that is down never blocks any other tool, and a failure is remembered so the next calls do not wait again; the cache holds only what is needed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HOOK = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "hooks", "lease-gate.mjs"), SID = "sess-hook-0001";
const PEER = "mcp__session-host__send_message";
let server: http.Server, port: number, duc: string, requests: { epoch: number | null; session: string }[], modeRequests: number, mode: string | "hang" | "error", answer: (epoch: number | null) => { status: number; body: unknown } | "hang";
beforeEach(async () => {
  duc = fs.mkdtempSync(path.join(os.tmpdir(), "lg-")); requests = []; modeRequests = 0; mode = "execution"; answer = () => ({ status: 200, body: { ok: true, epoch: 2, expires_at: new Date(Date.now() + 120_000).toISOString(), ttl_s: 120, renew_in_s: 40 } });
  server = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/mode")) { modeRequests++; if (mode === "hang") return; if (mode === "error") { res.writeHead(500); res.end("{}"); return; } res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ mode })); return; }
      const j = JSON.parse(b || "{}"); requests.push({ epoch: j.epoch ?? null, session: j.session }); const a = answer(j.epoch ?? null); if (a === "hang") return; res.writeHead(a.status, { "content-type": "application/json" }); res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as { port: number }).port;
});
afterEach(async () => { await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }); fs.rmSync(duc, { recursive: true, force: true }); });

const run = (input: unknown, env: Record<string, string> = {}): Promise<{ code: number | null; out: string; ms: number }> => new Promise((resolve) => {
  const t0 = Date.now(), p = spawn("node", [HOOK], { env: { ...process.env, CW_PROJECT: "demo", CW_URL: `http://127.0.0.1:${port}`, CW_DUC_DIR: duc, CW_LEASE_TIMEOUT_MS: "800", ...env } });
  let out = ""; p.stdout.on("data", (c) => { out += c; }); p.on("close", (code) => resolve({ code, out, ms: Date.now() - t0 }));
  p.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
});
const call = (tool: string, env: Record<string, string> = {}) => run({ session_id: SID, tool_name: tool }, env);
const peer = (env: Record<string, string> = {}) => call(PEER, env), bash = (env: Record<string, string> = {}) => call("Bash", env);
const cache = (leftMs: number, epoch = 2) => { fs.mkdirSync(path.join(duc, SID), { recursive: true }); fs.writeFileSync(path.join(duc, SID, "lease.json"), JSON.stringify({ epoch, expires_at_ms: Date.now() + leftMs })); };
const denied = (out: string) => (out ? (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null);
const readCache = () => JSON.parse(fs.readFileSync(path.join(duc, SID, "lease.json"), "utf8")) as { epoch: number; expires_at_ms: number };

describe("allowed without asking", () => {
  it("a lease with more than 80 s left: a tool is allowed, no request at all", async () => { cache(100_000); const r = await bash(); expect({ code: r.code, out: r.out }).toEqual({ code: 0, out: "" }); expect(requests).toEqual([]); });
  it("exactly 80 s left renews first (the boundary), 81 s does not", async () => { cache(81_000); await bash(); expect(requests).toHaveLength(0); cache(79_000); await bash(); expect(requests).toHaveLength(1); });
  it("no session id, no project alias, CW_LEASE=off and garbage input are allowed and ask nothing, even for a peer message", async () => {
    expect((await run({ tool_name: PEER })).out).toBe(""); expect((await run({ session_id: SID, tool_name: PEER }, { CW_PROJECT: "" })).out).toBe(""); expect((await peer({ CW_LEASE: "off" })).out).toBe(""); expect((await run("not json {")).out).toBe(""); expect((await run({ session_id: "short" })).out).toBe("");
    expect(requests).toEqual([]);
  });
});

describe("asking the back-end", () => {
  it("no cache: acquires a lease, allows, and caches the epoch and expiry (nothing else)", async () => {
    const r = await bash(); expect({ code: r.code, out: r.out }).toEqual({ code: 0, out: "" }); expect(requests).toEqual([{ epoch: null, session: SID }]);
    const c = readCache(); expect(Object.keys(c).sort()).toEqual(["epoch", "expires_at_ms"]); expect(c.epoch).toBe(2); expect(c.expires_at_ms - Date.now()).toBeGreaterThan(100_000);
  });
  it("an expired cache renews with the epoch it holds and extends the cache", async () => { cache(-5_000, 2); await bash(); expect(requests).toEqual([{ epoch: 2, session: SID }]); expect(readCache().expires_at_ms).toBeGreaterThan(Date.now() + 100_000); });
  it("a stale epoch re-acquires ONCE without an epoch, then allows", async () => {
    cache(-1_000, 1); answer = (e) => e === null ? { status: 200, body: { ok: true, epoch: 3, expires_at: new Date(Date.now() + 120_000).toISOString(), ttl_s: 120, renew_in_s: 40 } } : { status: 200, body: { ok: false, stale: true, epoch: 3, reason: "stale" } };
    const r = await peer(); expect(r.out).toBe(""); expect(requests.map((x) => x.epoch)).toEqual([1, null]); expect(readCache().epoch).toBe(3);
  });
});

describe("a message to a peer fails closed", () => {
  it("no cache and the back-end does not answer (connection refused): denied, with why and what to do (and that every other tool still works)", async () => {
    await new Promise<void>((r) => server.close(() => r()));
    const d = denied((await peer()).out)!; expect(d.permissionDecision).toBe("deny"); expect(d.permissionDecisionReason).toMatch(/cannot confirm this session.*the back-end did not answer.*Why:.*What to do: every other tool still works/s);
  });
  it("the back-end hangs: denied after the timeout, not stuck", async () => { answer = () => "hang"; const r = await peer(), d = denied(r.out)!; expect(d.permissionDecision).toBe("deny"); expect(r.ms).toBeLessThan(4000); });
  it("a refusing or unreadable back-end: denied; the reason names the refusal", async () => {
    cache(-1_000); answer = () => ({ status: 500, body: { error: "boom" } }); expect(denied((await peer()).out)!.permissionDecisionReason).toMatch(/did not answer/);
    answer = () => ({ status: 200, body: { ok: false, reason: "no" } }); expect(denied((await peer()).out)!.permissionDecisionReason).toMatch(/refused the lease/);
    answer = () => ({ status: 200, body: "not an object" }); expect(denied((await peer()).out)!.permissionDecision).toBe("deny");
    answer = () => ({ status: 200, body: { ok: true, epoch: 2, expires_at: "not a date" } }); expect(denied((await peer()).out)!.permissionDecision, "a lease with no real expiry is not a lease").toBe("deny");
  });
  it("a valid cached lease is NOT enough for a peer message: the mode is asked every time, and an unreachable mode check denies", async () => {
    cache(100_000); expect((await peer()).out).toBe(""); expect(modeRequests).toBe(1);   // asked even though the cache is fresh
    mode = "error"; expect(denied((await peer()).out)!.permissionDecisionReason).toMatch(/did not answer the mode check/);
    mode = "hang"; expect(denied((await peer()).out)!.permissionDecision).toBe("deny");
  });
  it("a damaged cache file counts as no cache (never as a lease)", async () => { fs.mkdirSync(path.join(duc, SID), { recursive: true }); fs.writeFileSync(path.join(duc, SID, "lease.json"), "{ nope"); answer = () => ({ status: 500, body: {} }); expect(denied((await peer()).out)!.permissionDecision).toBe("deny"); fs.writeFileSync(path.join(duc, SID, "lease.json"), JSON.stringify({ epoch: 2, expires_at_ms: "soon" })); expect(denied((await peer()).out)!.permissionDecision).toBe("deny"); });
});

describe("Build-plan craft: only peer messages are blocked", () => {
  it("a message to a peer is DENIED, with why and what to do; the lease is still fine", async () => {
    mode = "build_plan"; cache(100_000);
    const d = denied((await peer()).out)!; expect(d.permissionDecision).toBe("deny"); expect(d.permissionDecisionReason).toMatch(/Build-plan craft.*no message is sent to a peer.*Why:.*What to do: go idle/s);
  });
  it("Bash, Read, Edit, Write, WebSearch and a page tool are NOT blocked in Build-plan craft", async () => {
    mode = "build_plan";
    for (const t of ["Bash", "Read", "Edit", "Write", "WebSearch", "mcp__manage_workflow_graph__upsert_node", "mcp__playwright__browser_click", "Agent", "Skill"]) expect((await call(t)).out, t).toBe("");
    expect(modeRequests, "a tool that is not a peer message never asks for the mode").toBe(0);
  });
  it("outside Build-plan craft a peer message with a confirmed lease goes through", async () => { for (const m of ["execution", "research"]) { mode = m; expect((await peer()).out, m).toBe(""); } });
});

describe("what counts as a message to a peer", () => {
  const peers = ["mcp__session-host__send_message", "mcp__session-host__interrupt_session", "mcp__session-host__get_session_and_send", "mcp__session-host__a_new_tool","mcp__peer-mcp__ask_research_peer", "mcp__peer-mcp__create_session", "mcp__peer-channel__channel", "mcp__codex-opencode-bridge__send", "SendMessage", "CrossSessionMessage", "SendToProject", "SendToProjectContext", "mcp__some_other_server__send_message", "mcp__some_other_server__send_perch_message"];
  const others = ["Bash", "Read", "Edit", "Write", "WebFetch", "WebSearch", "Agent", "Skill", "mcp__ask_gemini__ask_send", "mcp__manage_workflow__delegate_work", "mcp__modal-gpu__modal_run_shell", "mcp__playwright__browser_navigate", "mcp__gcloud-run__run_shell", "mcp__some_other_server__send_message_not", "SendMessageX"];
  for (const t of peers) it(`${t} is a peer message: denied when the back-end is down`, async () => { await new Promise<void>((r) => server.close(() => r())); expect(denied((await call(t)).out)?.permissionDecision).toBe("deny"); });
  for (const t of others) it(`${t} is not: never denied, even when the back-end is down`, async () => { await new Promise<void>((r) => server.close(() => r())); expect((await call(t)).out).toBe(""); });
});

// a read of a peer sends nothing, so it passes while the project is halted and while the back-end cannot confirm the session.
describe("the peer servers' read-only tools", () => {
  const reads = ["get_session", "view_cli", "list_watched", "search_sessions", "vm_status", "debug_log"].map((t) => `mcp__session-host__${t}`)
    .concat(["list_containers", "list_frames", "list_lab_peers", "read_reviews", "sync_ls"].map((t) => `mcp__peer-mcp__${t}`));
  it("pass in Build-plan craft without asking for the mode, while a send beside them is still denied", async () => {
    mode = "build_plan"; cache(100_000);
    for (const t of reads) expect((await call(t)).out, t).toBe("");
    expect(modeRequests).toBe(0); expect(denied((await peer()).out)!.permissionDecision).toBe("deny");
  });
  it("pass when the back-end is down", async () => {
    await new Promise<void>((r) => server.close(() => r()));
    for (const t of reads) expect((await call(t)).out, t).toBe("");
  });
});

describe("a back-end that is down never blocks the other tools (the 2026-11-18 defect)", () => {
  it("every tool is allowed with no cache, an expired cache, a hanging back-end, a refusing one and an unreadable one", async () => {
    for (const a of [() => "hang" as const, () => ({ status: 500, body: {} }), () => ({ status: 200, body: "junk" }), () => ({ status: 200, body: { ok: false, reason: "no" } })]) {
      answer = a; fs.rmSync(path.join(duc, SID), { recursive: true, force: true });
      expect((await bash()).out).toBe(""); cache(-1_000); fs.rmSync(path.join(duc, SID, "lease.fail"), { force: true }); expect((await bash()).out).toBe("");
    }
    await new Promise<void>((r) => server.close(() => r())); fs.rmSync(path.join(duc, SID), { recursive: true, force: true });
    expect((await bash()).out).toBe("");
  });
  it("a failure is remembered for 30 s: the next calls do not wait or ask again; a success clears it", async () => {
    answer = () => "hang";
    const first = await bash(); expect(first.out).toBe(""); expect(requests).toHaveLength(1); expect(fs.existsSync(path.join(duc, SID, "lease.fail"))).toBe(true);
    const second = await bash(); expect(second.out).toBe(""); expect(requests, "no second request while the failure is remembered").toHaveLength(1); expect(second.ms).toBeLessThan(first.ms);
    fs.writeFileSync(path.join(duc, SID, "lease.fail"), String(Date.now() - 31_000));   // 31 s ago: asks again
    answer = () => ({ status: 200, body: { ok: true, epoch: 2, expires_at: new Date(Date.now() + 120_000).toISOString(), ttl_s: 120, renew_in_s: 40 } });
    await bash(); expect(requests).toHaveLength(2); expect(fs.existsSync(path.join(duc, SID, "lease.fail"))).toBe(false);
  });
  it("a tool that is not a peer message waits at most the short timeout, not the full one", async () => { answer = () => "hang"; const r = await bash({ CW_LEASE_TIMEOUT_MS: "5000" }); expect(r.ms).toBeLessThan(3000); });
});

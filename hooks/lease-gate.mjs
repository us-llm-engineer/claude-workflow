#!/usr/bin/env node
// A Claude Code PreToolUse hook: the pre-action check for the Creator.
// ONLY a tool that sends a message to a PEER can be blocked here (session-host, peer-mcp, the channel and bridge servers, the native SendMessage / CrossSessionMessage / SendToProject, any send_message).
// Every other tool (Bash, Read, Edit, Write, WebSearch, every other MCP, and the peer servers' read-only tools listed in PEER_READ_TOOL) is NEVER blocked by this hook. the hook blocked every tool of a session, Bash included, while the back-end did not answer, and the
// session could not even look at why. A back-end that is down must not stop the Creator from working or from repairing it.
//  * Peer tool: asks the back-end every time (the mode can change at any moment). DENIED when the project is in Build-plan craft (the human halted everything: no message to a peer), and DENIED when the back-end cannot confirm
//    the lease (fail closed: a message to a peer cannot be undone, so an unconfirmed session must not send one).
//  * Any other tool: allowed at once. It renews the lease on the way when that is due, with a short timeout; if the back-end does not answer, the failure is remembered for 30 s so the next calls do not wait again.
//  * No session id, no project alias or CW_LEASE=off: allow (nothing to attribute; the human's debugging switch).
// The cache is ~/.claude/duc-workflow/<session id>/lease.json (CW_DUC_DIR moves it). Install next to mode-gate.mjs:
//   { "hooks": { "PreToolUse": [ { "matcher": ".*", "hooks": [ { "type": "command", "command": "CW_PROJECT=pizza-delivery node /path/to/hooks/lease-gate.mjs" } ] } ] } }
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { hookFailed } from "./hooklog.mjs";

const alias = process.env.CW_PROJECT, base = process.env.CW_URL ?? "http://127.0.0.1:18640", off = process.env.CW_LEASE === "off";
const dir = process.env.CW_DUC_DIR || path.join(os.homedir(), ".claude", "duc-workflow"), RENEW_WHEN_MS = 80_000, TIMEOUT_MS = Number(process.env.CW_LEASE_TIMEOUT_MS ?? 4000), SOFT_TIMEOUT_MS = Math.min(TIMEOUT_MS, 1500), FAIL_MEMORY_MS = 30_000;
/** Tools that send a message to another agent session. Anything else is not blocked by this hook. */
export const PEER_TOOL = /^(mcp__session-host__|mcp__peer-mcp__|mcp__peer-channel__|mcp__codex-opencode-bridge__|mcp__messaging|SendMessage$|CrossSessionMessage$|SendToProject$|SendToProjectContext$|mcp__[A-Za-z0-9_-]+__(send_message|send_perch_message|ask_research_peer)$)/;
/** these tools of the peer servers only read, so no message leaves and neither the lease nor the mode is asked. Exact names: a new tool stays gated until it is listed here. */
export const PEER_READ_TOOL = /^(mcp__session-host__(get_session|view_cli|list_watched|search_sessions|vm_status|debug_log)|mcp__peer-mcp__(list_containers|list_frames|list_lab_peers|read_reviews|sync_ls))$/;
const allow = () => process.exit(0);
const say = (reason) => { process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })); process.exit(0); };
const deny = (why) => say(`The Web UI back-end cannot confirm this session (${why}), so a message to a peer is not sent. Why: a message to a peer cannot be undone, and a session that cannot be confirmed must not send one. What to do: every other tool still works; wait for the back-end to answer (the lease is renewed automatically) and send again.`);

function request(method, url, body, timeout) {
  return new Promise((resolve) => {
    const req = http.request(url, { method, headers: { "content-type": "application/json", origin: base, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) }, timeout }, (res) => {
      let out = ""; res.on("data", (c) => { out += c; });
      res.on("end", () => { if (res.statusCode !== 200) hookFailed("lease-gate", "back-end answered an error", { status: res.statusCode, url: url.replace(base, ""), answer: out.slice(0, 300) }); try { resolve(res.statusCode === 200 ? JSON.parse(out) : null); } catch { hookFailed("lease-gate", "unreadable answer", { url: url.replace(base, "") }); resolve(null); } });
    });
    req.on("error", (e) => { hookFailed("lease-gate", "back-end not reached", { error: e.message, url: url.replace(base, "") }); resolve(null); });
    req.on("timeout", () => { hookFailed("lease-gate", "back-end timed out", { url: url.replace(base, ""), timeout_ms: timeout }); req.destroy(); resolve(null); });
    req.end(body);
  });
}
const ask = (session, epoch, timeout) => request("POST", `${base}/api/projects/${alias}/lease`, JSON.stringify({ session, epoch: epoch ?? null }), timeout);
const askMode = (timeout) => request("GET", `${base}/api/projects/${alias}/mode`, null, timeout);
const cacheFile = (session) => path.join(dir, session, "lease.json"), failFile = (session) => path.join(dir, session, "lease.fail");
function readCache(session) { try { const j = JSON.parse(fs.readFileSync(cacheFile(session), "utf8")); return Number.isFinite(j.expires_at_ms) ? j : null; } catch { return null; } }
function writeCache(session, a) { try { fs.mkdirSync(path.join(dir, session), { recursive: true }); fs.writeFileSync(cacheFile(session), JSON.stringify({ epoch: a.epoch, expires_at_ms: Date.parse(a.expires_at) }) + "\n"); fs.rmSync(failFile(session), { force: true }); } catch { /* a cache that cannot be written only costs one more request */ } }
const recentlyFailed = (session) => { try { return Date.now() - Number(fs.readFileSync(failFile(session), "utf8")) < FAIL_MEMORY_MS; } catch { return false; } };
const markFailed = (session) => { try { fs.mkdirSync(path.join(dir, session), { recursive: true }); fs.writeFileSync(failFile(session), String(Date.now())); } catch { /* best effort */ } };

async function lease(session, cached, timeout) {
  let a = await ask(session, cached?.epoch ?? null, timeout);
  if (a && a.ok === false && a.stale) a = await ask(session, null, timeout);          // the orchestrator was restored: acquire afresh once
  return a && a.ok === true && Number.isFinite(Date.parse(a.expires_at)) ? a : a === null ? null : false;   // null: no answer; false: an answer that is not a lease
}

let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", async () => {
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch { allow(); }
  const session = String(input.session_id ?? ""), tool = String(input.tool_name ?? "");
  if (off || !alias || !/^[A-Za-z0-9._-]{8,80}$/.test(session)) allow();
  const now = Date.now(), cached = readCache(session), left = cached ? cached.expires_at_ms - now : -1;

  if (!PEER_TOOL.test(tool) || PEER_READ_TOOL.test(tool)) {
    // Never blocked. Renew when due, quickly, and stop asking for a while when the back-end does not answer.
    if (left > RENEW_WHEN_MS || recentlyFailed(session)) allow();
    const a = await lease(session, cached, SOFT_TIMEOUT_MS);
    if (a) writeCache(session, a); else if (a === null) markFailed(session);
    allow();
  }

  // A message to a peer: confirm the session AND the mode, fresh.
  const a = await lease(session, cached, TIMEOUT_MS);
  if (!a) deny(a === null ? "the back-end did not answer" : "the back-end refused the lease");
  writeCache(session, a);
  const m = await askMode(TIMEOUT_MS);
  if (m === null) deny("the back-end did not answer the mode check");
  if (m.mode === "build_plan") say("The project is in Build-plan craft: the human halted everything, so no message is sent to a peer. Why: nothing may start, run or be delegated until the human switches the mode. What to do: go idle; read, take page notes and answer questions meanwhile; every other tool still works.");
  allow();
});

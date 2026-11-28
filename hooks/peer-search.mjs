#!/usr/bin/env node
// A Claude Code hook for research peer PEERS: peers have web search only, 4 searches per confusing trace, no notebooks, and every search is recorded.
//   PreToolUse  WebSearch: asks the back-end; a peer with no confusing trace, or whose traces used all 4 searches, is DENIED with why and what to do. Otherwise the search is charged to a trace now.
//   PostToolUse WebSearch: sends the content the search returned, so the Web UI shows it under "Details".
// A session that is not a peer is never denied. If the back-end cannot be reached the call is allowed. Install (alias in CW_PROJECT):
//   { "hooks": { "PreToolUse": [ { "matcher": "WebSearch", "hooks": [ { "type": "command", "command": "CW_PROJECT=pizza-delivery node /path/to/hooks/peer-search.mjs" } ] } ],
//                 "PostToolUse": [ { "matcher": "WebSearch", "hooks": [ { "type": "command", "command": "CW_PROJECT=pizza-delivery node /path/to/hooks/peer-search.mjs" } ] } ] } }
import http from "node:http";
import { hookFailed } from "./hooklog.mjs";

const alias = process.env.CW_PROJECT, base = process.env.CW_URL ?? "http://127.0.0.1:18640";
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch { /* nothing to check */ }
  if (!alias || input.tool_name !== "WebSearch" || !input.session_id) process.exit(0);
  const post = input.hook_event_name === "PostToolUse";
  const content = post ? (typeof input.tool_response === "string" ? input.tool_response : JSON.stringify(input.tool_response ?? "")) : undefined;
  const body = JSON.stringify({ session: input.session_id, query: input.tool_input?.query ?? "", event: post ? "post" : "pre", content });
  const req = http.request(`${base}/api/projects/${alias}/peer-search`, { method: "POST", headers: { "content-type": "application/json", origin: base, "content-length": Buffer.byteLength(body) }, timeout: 1500 }, (res) => {
    let out = ""; res.on("data", (c) => { out += c; });
    res.on("end", () => {
      try { const r = JSON.parse(out); if (!post && r.allow === false) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.reason } })); } catch { hookFailed("peer-search", "unreadable answer", { status: res.statusCode, event: post ? "post" : "pre", session: input.session_id }); /* unreadable: allow */ }
      process.exit(0);
    });
  });
  req.on("error", (e) => { hookFailed("peer-search", "back-end not reached", { error: e.message, session: input.session_id }); process.exit(0); });
  req.on("timeout", () => { hookFailed("peer-search", "back-end timed out", { session: input.session_id }); req.destroy(); process.exit(0); });
  req.end(body);
});

#!/usr/bin/env node
// A Claude Code PreToolUse hook: it reports every tool call the agent makes to the Web UI back-end, which records the ones the project's MODE does not allow in the
// system log and answers whether it is allowed. This hook NEVER blocks: refusing a tool of the back-end is the MCP tools' job (they say why and what to do); for every other tool it only alerts,
// by adding a line to the agent's context.
// Install (the project alias goes in CW_PROJECT; the daemon is on 127.0.0.1:18640):
//   in ~/.claude/settings.json:  { "hooks": { "PreToolUse": [ { "matcher": ".*", "hooks": [ { "type": "command", "command": "CW_PROJECT=pizza-delivery node /path/to/hooks/mode-gate.mjs" } ] } ] } }
import http from "node:http";
import { hookFailed } from "./hooklog.mjs";

const alias = process.env.CW_PROJECT, base = process.env.CW_URL ?? "http://127.0.0.1:18640";
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch { /* no input: nothing to report */ }
  if (!alias || !input.tool_name) process.exit(0);
  const body = JSON.stringify({ tool: input.tool_name, session: String(input.session_id ?? "").slice(0, 8) });
  const req = http.request(`${base}/api/projects/${alias}/hook`, { method: "POST", headers: { "content-type": "application/json", origin: base, "content-length": Buffer.byteLength(body) }, timeout: 1500 }, (res) => {
    let out = ""; res.on("data", (c) => { out += c; });
    res.on("end", () => {
      try {
        const r = JSON.parse(out);
        if (r.allowed === false) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `The project is in ${r.mode} mode and this tool is outside what that mode allows. It was logged in the system log. Read get_mode, and if you are the Creator and the research is done, switch with switch_mode.` } }));
      } catch { hookFailed("mode-gate", "unreadable answer", { status: res.statusCode, tool: input.tool_name, session: input.session_id }); /* an unreadable answer is ignored: the hook never blocks */ }
      process.exit(0);
    });
  });
  req.on("error", (e) => { hookFailed("mode-gate", "back-end not reached", { error: e.message, tool: input.tool_name, session: input.session_id }); process.exit(0); });
  req.on("timeout", () => { hookFailed("mode-gate", "back-end timed out", { tool: input.tool_name, session: input.session_id }); req.destroy(); process.exit(0); });
  req.end(body);
});

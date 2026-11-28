#!/usr/bin/env node
// A Claude Code Stop hook (interview 2026-11-17, Pieces 5 and 7): when the agent's turn ends while a trace it reported is STUCK (confusing in 3 reports in a row), or while a Work node delegated to it is not done,
// it is sent back once with the reminder (the node reminder names every parallel item; the Creator is told once).
// stop_hook_active stops a second block in the same turn, so it can never loop. Install next to mode-gate.mjs:
//   { "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "CW_PROJECT=pizza-delivery node /path/to/hooks/stuck-on-idle.mjs" } ] } ] } }
import http from "node:http";
import { hookFailed } from "./hooklog.mjs";

const alias = process.env.CW_PROJECT, base = process.env.CW_URL ?? "http://127.0.0.1:18640";
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  let input = {};
  try { input = JSON.parse(raw || "{}"); } catch { /* nothing to check */ }
  if (!alias || input.stop_hook_active || !input.session_id) process.exit(0);
  const body = JSON.stringify({ session: String(input.session_id) });
  const req = http.request(`${base}/api/projects/${alias}/idle`, { method: "POST", headers: { "content-type": "application/json", origin: base, "content-length": Buffer.byteLength(body) }, timeout: 1500 }, (res) => {
    let out = ""; res.on("data", (c) => { out += c; });
    res.on("end", () => {
      try { const r = JSON.parse(out); if (r.reminder) process.stdout.write(JSON.stringify({ decision: "block", reason: r.reminder })); } catch { hookFailed("stuck-on-idle", "unreadable answer", { status: res.statusCode, session: input.session_id }); /* unreadable: never block */ }
      process.exit(0);
    });
  });
  req.on("error", (e) => { hookFailed("stuck-on-idle", "back-end not reached", { error: e.message, session: input.session_id }); process.exit(0); });
  req.on("timeout", () => { hookFailed("stuck-on-idle", "back-end timed out", { session: input.session_id }); req.destroy(); process.exit(0); });
  req.end(body);
});

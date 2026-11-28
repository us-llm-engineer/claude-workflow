#!/usr/bin/env node
// A Claude Code PreToolUse hook for a PEER: until the peer has read (qr read) every reference assigned to it, nothing else is allowed.
// While references are unread ONLY these pass:
//   * `qr read <DOC~UUID>`: a single plain command (no pipes, redirects, substitution or chaining), so the read is the exact read the back-end sees;
//   * the quick-read MCP's own tools (mcp__quick-read__*);
//   * asking the Creator or closing the channel: a tool that sends a message to another agent (the same set as hooks/lease-gate.mjs).
// Everything else (Bash, Edit, Write, WebSearch, every other MCP) is refused with the list of unread references and the exact command for each.
// The unread list comes from the back-end: GET /api/projects/<alias>/read-gate?session_id=<id>[&peer=<name>] (the back-end names the peer from the session, like `qr whoami`).
// A back-end that does not answer must not freeze a peer: the hook then ALLOWS and the MCP-side refusals (delegate_work, send_message) stay the guarantee. CW_READ_GATE=off, no CW_PROJECT or no session: allow.
// PICTURES OF A SOURCE: the first read of a source makes every picture of it due (`pictures_due`); then ONLY one qr_media_source_copy that names them ALL
// (no subset, one distinct new path each; see incompleteCopy) passes.
// COPIED PICTURES: after qr_media_source_copy has written a picture the back-end lists it in `images_to_read`. While that list is not empty ONLY the Read tool on exactly
// one of those absolute paths passes (every other tool, and Read of any other file, is refused); the allowed Read is reported to the back-end, which then counts the picture as read.
// Install (user-level settings.json): { "hooks": { "PreToolUse": [ { "matcher": ".*", "hooks": [ { "type": "command", "command": "CW_PROJECT=<alias> node /path/to/hooks/read-gate.mjs" } ] } ] } }
import http from "node:http";
import path from "node:path";

export const MESSAGE_TOOL = /^(mcp__session-host__|mcp__peer-mcp__|mcp__peer-channel__|mcp__codex-opencode-bridge__|mcp__messaging|SendMessage$|CrossSessionMessage$|SendToProject$)/;
export const READ_TOOL = /^mcp__quick-read__/;
const PLAIN_QR_READ = /^\s*(?:\S*\/)?qr\s+read\s+(?:--work-hash\s+[\w-]+\s+)?([^\s;&|<>`$()\\'"-][^\s;&|<>`$()\\'"]*)(?:\s+--(?:work-hash|reader)\s+[\w-]+)*\s*$/;

/** The absolute, normalised form of a path a Read was asked for ('' when it is not an absolute path). */
export const readTarget = (p) => (typeof p === "string" && path.isAbsolute(p) ? path.normalize(p) : "");

/** Pure decision. unread: [{doc, uuid}]; images: [{id, title, path}] copied and not read yet. Returns {allow:true[, read: path]} or {allow:false, reason}. */
export const COPY_TOOL = "mcp__quick-read__qr_media_source_copy";
/** A copy call must take EVERY due picture in one go: picture_ids left out or exactly the due ids, one new path per picture, no path
 *  twice (two pictures in one file would corrupt it), and no image_references (pictures pinned on Work items no longer exist). Returns why it is refused, or null. */
export function incompleteCopy(ti, picturesDue) {
  const due = picturesDue.map((p) => Number(p.id)).sort((a, b) => a - b);
  if (Array.isArray(ti.image_references) && ti.image_references.length) return "image_references no longer exist (a picture is never pinned on a Work item). Copy the pictures your read made due: picture_ids (or leave it out).";
  if (Array.isArray(ti.picture_ids) && ti.picture_ids.length) {
    const ids = ti.picture_ids.map(Number).sort((a, b) => a - b);
    if (ids.length !== due.length || ids.some((x, i) => x !== due[i])) return `All due pictures are copied in ONE call: picture_ids must be exactly [${due.join(", ")}] (or left out). You gave [${ids.join(", ")}].`;
  }
  const paths = Array.isArray(ti.copy_file_paths) ? ti.copy_file_paths.map((p) => (typeof p === "string" ? path.normalize(p) : "")) : [];
  if (paths.length !== due.length) return `${due.length} picture${due.length === 1 ? " is" : "s are"} due; give exactly ${due.length} new absolute path${due.length === 1 ? "" : "s"} in copy_file_paths, one per picture (you gave ${paths.length}).`;
  if (new Set(paths).size !== paths.length) return "copy_file_paths names the same path twice: every picture needs its own new file.";
  return null;
}
export function decide(input, unread, images = [], picturesDue = []) {
  const tool = String(input?.tool_name ?? "");
  if (Array.isArray(images) && images.length > 0) {
    const target = readTarget(input?.tool_input?.file_path), hit = tool === "Read" && target ? images.find((i) => readTarget(i.path) === target) : undefined;
    if (hit) return { allow: true, read: readTarget(hit.path) };
    const list = images.map((i) => `  Read ${i.path}   (${i.title})`).join("\n");
    return { allow: false, reason: `You copied ${images.length} Image reference${images.length === 1 ? "" : "s"} with qr_media_source_copy and have not read ${images.length === 1 ? "it" : "them"} yet. Use the Read tool on exactly ${images.length === 1 ? "this path" : "these paths"}:\n${list}\nUntil then every other tool is refused, and so is Read of any other file (${tool || "this tool"} is not allowed now).` };
  }
  // Pictures due after the FIRST read of a source: until they are copied, ONLY one complete qr_media_source_copy passes (every due picture, distinct paths).
  if (Array.isArray(picturesDue) && picturesDue.length > 0) {
    if (tool === COPY_TOOL) { const bad = incompleteCopy(input?.tool_input ?? {}, picturesDue); return bad ? { allow: false, reason: bad } : { allow: true }; }
    const list = picturesDue.map((p) => `  picture ${p.id}: ${p.label ?? `[Image #${p.marker}]`} (source ${p.source ?? p.ref})`).join("\n");
    return { allow: false, reason: `You read a source for the first time in this session, and its ${picturesDue.length} picture${picturesDue.length === 1 ? " is" : "s are"} part of the reading; you have not looked at ${picturesDue.length === 1 ? "it" : "them"}:\n${list}\nCall qr_media_source_copy ONCE with all of them: copy_file_paths=[${picturesDue.length} new absolute path${picturesDue.length === 1 ? "" : "s"}, all different], picture_ids=[${picturesDue.map((p) => p.id).join(", ")}] (or leave picture_ids out). Then Read each copied file. Until then every other tool is refused (${tool || "this tool"} is not allowed now).` };
  }
  if (!unread || unread.length === 0) return { allow: true };
  if (MESSAGE_TOOL.test(tool) || READ_TOOL.test(tool)) return { allow: true };
  if (tool === "Bash") {
    const cmd = String(input?.tool_input?.command ?? ""), m = PLAIN_QR_READ.exec(cmd);
    if (m) return { allow: true };
  }
  const list = unread.map((r) => `  qr read ${r.doc}~${r.uuid}`).join("\n");
  return { allow: false, reason: `You have ${unread.length} assigned reference${unread.length === 1 ? "" : "s"} you have not read yet. Read ${unread.length === 1 ? "it" : "them"} first, one command each:\n${list}\nUntil then only reading, asking the Creator and closing the channel are allowed; ${tool || "this tool"} is not.` };
}

const alias = process.env.CW_PROJECT, base = process.env.CW_URL ?? "http://127.0.0.1:18640", off = process.env.CW_READ_GATE === "off", TIMEOUT_MS = Number(process.env.CW_READ_GATE_TIMEOUT_MS ?? 3000);
function postJson(url, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body), req = http.request(url, { method: "POST", headers: { origin: base, "content-type": "application/json", "content-length": Buffer.byteLength(data) }, timeout: TIMEOUT_MS }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode === 200)); });
    req.on("error", () => resolve(false)); req.on("timeout", () => { req.destroy(); resolve(false); }); req.end(data);
  });
}
function getJson(url) {
  return new Promise((resolve) => {
    const req = http.request(url, { method: "GET", headers: { origin: base }, timeout: TIMEOUT_MS }, (res) => {
      let out = ""; res.on("data", (c) => { out += c; }); res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(out) : null); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null)); req.on("timeout", () => { req.destroy(); resolve(null); }); req.end();
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let raw = ""; process.stdin.on("data", (c) => { raw += c; });
  process.stdin.on("end", async () => {
    let input = {}; try { input = JSON.parse(raw || "{}"); } catch { process.exit(0); }
    const session = String(input.session_id ?? "");
    if (off || !alias || !/^[A-Za-z0-9._-]{8,80}$/.test(session)) process.exit(0);
    const peer = process.env.CW_PEER ? `&peer=${encodeURIComponent(process.env.CW_PEER)}` : "";
    const g = await getJson(`${base}/api/projects/${encodeURIComponent(alias)}/read-gate?session_id=${encodeURIComponent(session)}${peer}`);
    if (!g || !Array.isArray(g.unread)) process.exit(0);          // no answer: never freeze the peer
    const images = Array.isArray(g.images_to_read) ? g.images_to_read : [];
    const d = decide(input, g.unread, images, Array.isArray(g.pictures_due) ? g.pictures_due : []);
    if (d.allow && d.read) await postJson(`${base}/api/projects/${encodeURIComponent(alias)}/observe/image-read`, { session_id: session, path: d.read });   // that exact Read counts as the read
    if (!d.allow) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason } }));
    process.exit(0);
  });
}

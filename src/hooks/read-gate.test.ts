// The Peer read gate: hooks/read-gate.mjs. While a peer has unread assigned references only `qr read`, the quick-read tools and messaging (ask the Creator, close the channel) pass.
// The pure decision is tested directly; the hook as a REAL child process against a fake back-end. A back-end that does not answer never freezes a peer (the MCP-side refusals stay the guarantee).
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs hook without types
import { decide } from "../../hooks/read-gate.mjs";

const HOOK = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "hooks", "read-gate.mjs"), SID = "sess-peer-0001";
const A = { doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666" }, B = { doc: "web:doc-b", uuid: "bbbbbbbb-1111-4222-8333-444455556666" };
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

describe("decide: with unread references", () => {
  it("allows every tool when nothing is unread", () => {
    for (const t of ["Bash", "Edit", "Write", "WebSearch", "mcp__anything__x"]) expect(decide({ tool_name: t }, []).allow).toBe(true);
    expect(decide({ tool_name: "Edit" }, undefined).allow).toBe(true);
  });
  it("allows a plain `qr read <ref>`, with a path to qr, a trailing work-hash or reader, and refuses everything chained to it", () => {
    for (const c of [`qr read ${A.doc}~${A.uuid}`, `  /home/x-scripts/qr read ${A.doc}~${A.uuid}  `, `qr read ${A.doc}~${A.uuid} --work-hash whs-abc`, `qr read --work-hash whs-1 ${A.doc}~${A.uuid}`, `qr read ${A.doc}~${A.uuid} --reader abc123`])
      expect(decide(bash(c), [A]).allow, c).toBe(true);
    for (const c of [`qr read ${A.doc}~${A.uuid}; rm -rf /`, `qr read ${A.doc}~${A.uuid} | head`, `qr read ${A.doc}~${A.uuid} > /tmp/x`, `qr read $(echo ${A.doc}~${A.uuid})`, "qr read `x`", `qr read ${A.doc}~${A.uuid} && ls`, "qr read", `qr read -h`, `echo qr read ${A.doc}~${A.uuid}`])
      expect(decide(bash(c), [A]).allow, c).toBe(false);
  });
  it("a verify does not count, nor do other qr commands", () => {
    for (const c of [`qr verify ${A.doc}~${A.uuid} "x"`, "qr extract list web:doc-a", "qr doc list", "qr check brief.md"]) expect(decide(bash(c), [A]).allow, c).toBe(false);
  });
  it("blocks Bash, Edit, Write, Read, WebSearch and any other MCP", () => {
    for (const t of ["Edit", "Write", "Read", "WebSearch", "NotebookEdit", "mcp__manage_workflow__get_my_work", "mcp__playwright__browser_click"]) expect(decide({ tool_name: t, tool_input: {} }, [A]).allow, t).toBe(false);
    expect(decide(bash("ls"), [A]).allow).toBe(false);
  });
  it("lets the peer ask the Creator or close the channel, and use the quick-read MCP", () => {
    for (const t of ["mcp__session-host__send_message", "mcp__peer-channel__reply", "SendMessage", "CrossSessionMessage", "mcp__quick-read__read"]) expect(decide({ tool_name: t }, [A]).allow, t).toBe(true);
  });
  it("the refusal lists every unread reference with the exact command, and names the tool refused", () => {
    const d = decide(bash("ls"), [A, B]); expect(d.allow).toBe(false);
    expect(d.reason).toContain(`qr read ${A.doc}~${A.uuid}`); expect(d.reason).toContain(`qr read ${B.doc}~${B.uuid}`); expect(d.reason).toContain("2 assigned references"); expect(d.reason).toContain("Bash is not");
    expect(decide(bash("ls"), [A]).reason).toContain("1 assigned reference you");
  });
});

let server: http.Server, port: number, requests: string[], reply: { unread: unknown[] } | "hang" | "error";
beforeEach(async () => {
  requests = []; reply = { unread: [A] };
  server = http.createServer((req, res) => {
    requests.push(req.url ?? ""); if (reply === "hang") return; if (reply === "error") { res.writeHead(500); res.end("{}"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(reply));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as { port: number }).port;
});
afterEach(async () => { await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }); });
const run = (input: unknown, env: Record<string, string> = {}): Promise<{ code: number | null; out: string; ms: number }> => new Promise((resolve) => {
  const t0 = Date.now(), p = spawn("node", [HOOK], { env: { ...process.env, CW_PROJECT: "demo", CW_URL: `http://127.0.0.1:${port}`, CW_READ_GATE_TIMEOUT_MS: "700", ...env } });
  let out = ""; p.stdout.on("data", (c) => { out += c; }); p.on("close", (code) => resolve({ code, out, ms: Date.now() - t0 }));
  p.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
});
const verdict = (out: string) => (out ? (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null);
const call = (tool: string, extra: object = {}, env: Record<string, string> = {}) => run({ session_id: SID, tool_name: tool, ...extra }, env);

describe("the hook as a real process", () => {
  it("unread references: Bash is denied with the list; a plain qr read passes", async () => {
    const d = await call("Bash", { tool_input: { command: "ls" } }); expect(d.code).toBe(0); expect(verdict(d.out)?.permissionDecision).toBe("deny"); expect(verdict(d.out)?.permissionDecisionReason).toContain(`qr read ${A.doc}~${A.uuid}`);
    const ok = await call("Bash", { tool_input: { command: `qr read ${A.doc}~${A.uuid}` } }); expect(ok).toMatchObject({ code: 0, out: "" });
  });
  it("asks the back-end with the project, the session id and the peer name when CW_PEER is set", async () => {
    await call("Bash", { tool_input: { command: "ls" } }, { CW_PEER: "coder-l" });
    expect(requests[0]).toBe(`/api/projects/demo/read-gate?session_id=${SID}&peer=coder-l`);
    requests = []; await call("Bash", { tool_input: { command: "ls" } }); expect(requests[0]).toBe(`/api/projects/demo/read-gate?session_id=${SID}`);
  });
  it("nothing unread: every tool is allowed", async () => { reply = { unread: [] }; expect(await call("Edit")).toMatchObject({ code: 0, out: "" }); });
  it("a back-end that is down, hangs, errors or answers garbage never freezes the peer (allowed), and a hang costs about the timeout", async () => {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
    expect(await call("Edit", {}, { CW_URL: `http://127.0.0.1:${port}` })).toMatchObject({ code: 0, out: "" });   // connection refused
    server = http.createServer((_req, res) => { reply === "hang" ? undefined : (res.writeHead(500), res.end("{}")); });
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r)); reply = "hang";
    const h = await call("Edit"); expect(h).toMatchObject({ code: 0, out: "" }); expect(h.ms).toBeLessThan(2500);
    reply = "error"; expect(await call("Edit")).toMatchObject({ code: 0, out: "" });
  });
  it("garbage input, no session id, a short session id, no project alias and CW_READ_GATE=off all allow without asking", async () => {
    expect(await run("not json")).toMatchObject({ code: 0, out: "" });
    expect(await run({ tool_name: "Edit" })).toMatchObject({ code: 0, out: "" });
    expect(await run({ session_id: "short", tool_name: "Edit" })).toMatchObject({ code: 0, out: "" });
    expect(await call("Edit", {}, { CW_PROJECT: "" })).toMatchObject({ code: 0, out: "" });
    expect(await call("Edit", {}, { CW_READ_GATE: "off" })).toMatchObject({ code: 0, out: "" });
    expect(requests).toHaveLength(0);
  });
  it("messaging the Creator passes even with unread references", async () => { expect(await call("mcp__session-host__send_message")).toMatchObject({ code: 0, out: "" }); });
});

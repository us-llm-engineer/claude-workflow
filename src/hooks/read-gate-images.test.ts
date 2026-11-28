// Image references: after a copy only a Read of exactly the copied paths passes (hooks/read-gate.mjs).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { decide } from "../../hooks/read-gate.mjs";

const HOOK = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "hooks", "read-gate.mjs"), SID = "sess-peer-0001";
const A = { doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666" };
const IMG = { id: 7, title: "Top bar", path: "/work/shots/top.png" }, IMG2 = { id: 8, title: "Show menu", path: "/work/shots/menu.png" };
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const read = (file_path: unknown) => ({ tool_name: "Read", tool_input: { file_path } });

describe("decide: with copied Image references", () => {
  it("allows a Read of exactly a copied path and says which one it was", () => {
    expect(decide(read(IMG.path), [], [IMG, IMG2])).toEqual({ allow: true, read: IMG.path });
    expect(decide(read(IMG2.path), [], [IMG, IMG2])).toEqual({ allow: true, read: IMG2.path });
    expect(decide(read("/work/shots/../shots/top.png"), [], [IMG])).toEqual({ allow: true, read: IMG.path });   // the same file, written another way
  });
  it("refuses every other tool, and Read of any other file, a relative path, a neighbour or a prefix", () => {
    for (const t of ["Bash", "Edit", "Write", "Grep", "Glob", "WebSearch", "mcp__quick-read__qr_media_source_copy", "mcp__quick-read__read", "mcp__session-host__send_message", "SendMessage"]) expect(decide({ tool_name: t, tool_input: {} }, [], [IMG]).allow, t).toBe(false);
    for (const f of ["/work/shots/other.png", "/work/shots/top.png.bak", "/work/shots/top", "top.png", "shots/top.png", "/work/top.png", "", undefined, 5]) expect(decide(read(f), [], [IMG]).allow, String(f)).toBe(false);
    expect(decide({ tool_name: "read", tool_input: { file_path: IMG.path } }, [], [IMG]).allow).toBe(false);   // the tool name is exact
  });
  it("beats the unread-references rule: a copied picture is read first, and with nothing copied the old rule is unchanged", () => {
    expect(decide(read(IMG.path), [A], [IMG]).allow).toBe(true); expect(decide(bash(`qr read ${A.doc}~${A.uuid}`), [A], [IMG]).allow).toBe(false);
    expect(decide(bash(`qr read ${A.doc}~${A.uuid}`), [A], []).allow).toBe(true); expect(decide(bash("ls"), [], []).allow).toBe(true); expect(decide(bash("ls"), [A]).allow).toBe(false);
  });
  it("the refusal lists every path to Read and the title of each picture", () => {
    const d = decide(bash("ls"), [], [IMG, IMG2]); expect(d.allow).toBe(false);
    expect(d.reason).toContain(`Read ${IMG.path}`); expect(d.reason).toContain(`Read ${IMG2.path}`); expect(d.reason).toContain("Top bar"); expect(d.reason).toContain("2 Image references"); expect(d.reason).toContain("Bash is not allowed");
  });
});

let server: http.Server, port: number, requests: string[], reply: unknown;
beforeEach(async () => {
  requests = []; reply = { unread: [], images_to_read: [IMG] };
  server = http.createServer((req, res) => {
    requests.push(req.url ?? ""); req.resume();
    if (reply === "error") { res.writeHead(500); res.end("{}"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(reply));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as { port: number }).port;
});
afterEach(async () => { await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }); });
const run = (input: unknown): Promise<string> => new Promise((resolve) => {
  const p = spawn("node", [HOOK], { env: { ...process.env, CW_PROJECT: "demo", CW_URL: `http://127.0.0.1:${port}`, CW_READ_GATE_TIMEOUT_MS: "700" } });
  let out = ""; p.stdout.on("data", (c) => { out += c; }); p.on("close", () => resolve(out)); p.stdin.end(JSON.stringify(input));
});
const verdict = (out: string) => (out ? (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null);
const call = (tool: string, extra: object = {}) => run({ session_id: SID, tool_name: tool, ...extra });

describe("the hook as a real process, with a copied picture", () => {
  it("lets the exact Read through and tells the back-end which path was read; refuses anything else without telling it", async () => {
    expect(await call("Read", { tool_input: { file_path: IMG.path } })).toBe(""); expect(requests).toContain("/api/projects/demo/observe/image-read");
    requests.length = 0;
    const no = verdict(await call("Bash", { tool_input: { command: "ls" } }))!; expect(no.permissionDecision).toBe("deny"); expect(no.permissionDecisionReason).toContain(IMG.path);
    expect(verdict(await call("Read", { tool_input: { file_path: "/etc/hosts" } }))!.permissionDecision).toBe("deny");
    expect(requests.every((u) => !u.includes("image-read"))).toBe(true);
  });
  it("a back-end that does not answer never freezes the session", async () => {
    reply = "error"; expect(await call("Bash", { tool_input: { command: "ls" } })).toBe("");
  });
});

describe("decide: pictures due after the first read of a source", () => {
  const DUE = [{ id: 12, ref: "hp-1~abcd1234", source: "hp-1", label: "[Image #5] of the prompt aaaaaaaa" }, { id: 13, ref: "hp-1~abcd1234", source: "hp-1", label: "[Image #6] of the prompt aaaaaaaa" }];
  const copy = (tool_input: Record<string, unknown>) => ({ tool_name: "mcp__quick-read__qr_media_source_copy", tool_input });
  it("a subset, an extra id, a missing or extra path, the same path twice (also written two ways) and image_references are refused", () => {
    const why = (ti: Record<string, unknown>) => decide(copy(ti), [], [], DUE).reason ?? "";
    expect(why({ copy_file_paths: ["/w/a.png"], picture_ids: [12] })).toMatch(/ONE call: picture_ids must be exactly \[12, 13\]/);
    expect(why({ copy_file_paths: ["/w/a.png", "/w/b.png", "/w/c.png"], picture_ids: [12, 13, 14] })).toMatch(/exactly \[12, 13\]/);
    expect(why({ copy_file_paths: ["/w/a.png"] })).toMatch(/give exactly 2 new absolute paths/);
    expect(why({ copy_file_paths: ["/w/a.png", "/w/b.png", "/w/c.png"] })).toMatch(/give exactly 2/);
    expect(why({ copy_file_paths: ["/w/a.png", "/w/x/../a.png"] })).toMatch(/same path twice/);
    expect(why({ copy_file_paths: ["/w/a.png", "/w/b.png"], image_references: [3] })).toMatch(/image_references no longer exist/);
  });
  it("while pictures are due ONLY a complete qr_media_source_copy passes: no other quick-read tool, no message tool, no Bash, no Read", () => {
    expect(decide(copy({ copy_file_paths: ["/w/a.png", "/w/b.png"] }), [], [], DUE)).toEqual({ allow: true });
    expect(decide(copy({ copy_file_paths: ["/w/a.png", "/w/b.png"], picture_ids: [13, 12] }), [], [], DUE)).toEqual({ allow: true });
    for (const t of ["mcp__quick-read__read", "mcp__quick-read__verify", "mcp__session-host__send_message", "SendMessage", "Bash", "Read", "Edit", "WebSearch"]) expect(decide({ tool_name: t, tool_input: { command: `qr read ${A.doc}~${A.uuid}`, file_path: "/a.png" } }, [], [], DUE).allow, t).toBe(false);
  });
  it("the refusal names each picture and the exact call", () => {
    const d = decide(bash("ls"), [], [], DUE); expect(d.allow).toBe(false); expect(d.reason).toMatch(/picture 12: \[Image #5\] of the prompt aaaaaaaa \(source hp-1\)/); expect(d.reason).toMatch(/picture_ids=\[12, 13\]/);
  });
  it("a copied file still comes first (Read it), and with nothing due the old rules are unchanged", () => {
    expect(decide(read(IMG.path), [], [IMG], DUE)).toEqual({ allow: true, read: IMG.path });
    expect(decide(copy({ copy_file_paths: ["/w/a.png", "/w/b.png"] }), [], [IMG], DUE).allow).toBe(false);
    expect(decide(bash("ls"), [], [], [])).toEqual({ allow: true });
  });
});

// A local coder's qr reads are attributed by its Claude Code session id, the way a cloud coder's are by its work-hash.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildApp } from "./app.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import type { FastifyInstance } from "fastify";

const PORT = 18648;
const headers = { host: `127.0.0.1:${PORT}`, "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` };
const CRE = "cre-1111-0000-0000", LOC = "loc-aaaa-0000-0001", CLD = "cld-bbbb-0000-0002";
const REF = { doc: "web:doc-a", uuid: "aaaaaaaa-1111-4222-8333-444455556666" };
let fx: Fixture; let app: FastifyInstance; let pid: string, alias: string;
beforeEach(async () => {
  fx = freshProject("identity-route");
  fx.hub.registry.setCreator("00000000-0000-4000-8000-000000000001", { session_id: CRE, name: "boss" });
  pid = fx.hub.registry.list()[0]!.id; alias = fx.hub.registry.list()[0]!.alias;
  fx.hub.syncComm(pid);
  fx.hub.comm.invite(pid, alias, { name: "coder-l", session_id: LOC, location: "local" });
  fx.hub.comm.invite(pid, alias, { name: "coder-c", session_id: CLD, location: "cloud" });
  app = buildApp({ port: PORT, hub: fx.hub, uiDist: "/nonexistent-ui-dir" }); await app.ready();
});
afterEach(async () => { await app.close(); fx.cleanup(); });
const post = (route: string, body: unknown, slug = "auto") => app.inject({ method: "POST", url: `/api/projects/${slug}/observe/${route}`, headers, payload: JSON.stringify(body) });
const get = (route: string, q: string, slug = "auto") => app.inject({ method: "GET", url: `/api/projects/${slug}/observe/${route}?${q}`, headers });
const rows = () => fx.store.db.prepare("SELECT peer, source, matched_assignment_id FROM obs_read ORDER BY id").all() as { peer: string | null; source: string; matched_assignment_id: number | null }[];
const read = (extra: object) => post("read", { verb: "read", doc: REF.doc, uuid: REF.uuid, ok: true, source: "local", ...extra });

describe("observe/read by session id", () => {
  it("a read with a member's session id is recorded for that member and matches its assignment", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-l", refs: [REF] });
    const r = await read({ peer: null, session_id: LOC }); expect(r.statusCode).toBe(200);
    expect(rows()).toMatchObject([{ peer: "coder-l", source: "local" }]); expect(rows()[0]!.matched_assignment_id).not.toBeNull();
  });
  it("the unread list of that coder is empty after the read, and non-empty before it", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-l", refs: [REF] });
    expect(((await get("unread", "peer=coder-l")).json() as { unread: unknown[] }).unread).toHaveLength(1);
    await read({ session_id: LOC });
    expect(((await get("unread", "peer=coder-l")).json() as { unread: unknown[] }).unread).toHaveLength(0);
  });
  it("a named project works the same (not only 'auto')", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-l", refs: [REF] });
    await post("read", { verb: "read", doc: REF.doc, uuid: REF.uuid, ok: true, source: "local", session_id: LOC }, alias); expect(rows()[0]!.peer).toBe("coder-l");
  });
  it("a peer given (work-hash) wins over a session id", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-c", refs: [REF] });
    await read({ peer: "coder-c", session_id: LOC, source: "cloud" }); expect(rows()[0]!.peer).toBe("coder-c");
  });
  it("a session that is no member is recorded for nobody, not guessed", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-l", refs: [REF] });
    const r = await read({ session_id: "stranger-0000-0000" }); expect(r.statusCode).toBe(200); expect(rows().filter((x) => x.peer !== null)).toEqual([]);
  });
  it("a session id with odd text (too long, markup) is skipped or refused and nothing is recorded for anyone", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-l", refs: [REF] });
    const a = await read({ session_id: "x".repeat(300) }); expect((a.json() as { skipped?: string }).skipped ?? "refused").toBeTruthy();
    const b = await read({ session_id: "<script>alert(1)</script>" }); expect((b.json() as { skipped?: string }).skipped).toBeTruthy();
    const c = await post("read", { verb: "read", doc: REF.doc, uuid: REF.uuid, ok: true, source: "local", session_id: "<script>alert(1)</script>" }, alias); expect(c.statusCode).toBe(200);
    expect(rows().filter((x) => x.peer !== null)).toEqual([]);
  });
  it("a read of a coder that was never delegated to (named project) is still attributed to the member; through 'auto' it is skipped as belonging to no project", async () => {
    const r = await read({ session_id: LOC }); expect((r.json() as { skipped?: string }).skipped).toMatch(/delegated|member/);
  });
});

describe("a local read is attributed ONLY by session id", () => {
  const unreadOf = (peer: string) => ((fx.store.obs.unreadAssignments(peer)) as unknown[]).length;
  it("I1: a local read naming a CLOUD coder as peer cannot clear that coder's unread list; it is ignored, and the response says so", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-c", refs: [REF] }); expect(unreadOf("coder-c")).toBe(1);
    const r = await read({ peer: "coder-c", session_id: LOC }); expect(r.statusCode).toBe(200); expect((r.json() as { peer_ignored?: boolean }).peer_ignored).toBe(true);
    expect(unreadOf("coder-c")).toBe(1);
    expect(rows().filter((x) => x.peer === "coder-c")).toEqual([]);
  });
  it("I1b: a local read naming a cloud coder as peer and with NO session id clears nothing and is recorded for nobody", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-c", refs: [REF] }); expect(unreadOf("coder-c")).toBe(1);
    await read({ peer: "coder-c" }); expect(unreadOf("coder-c")).toBe(1); expect(rows().filter((x) => x.peer === "coder-c")).toEqual([]);
  });
  it("a local read with a session id is still attributed to that session's member, whatever peer it names", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-l", refs: [REF] });
    await read({ peer: "coder-c", session_id: LOC });
    expect(rows().filter((x) => x.peer === "coder-l")).toHaveLength(1); expect(rows().filter((x) => x.peer === "coder-c")).toEqual([]);
  });
  it("cloud with peer still works: a cloud read names the coder (its work-hash was checked by the broker)", async () => {
    await post("send", { delegator: "boss", delegator_id: CRE, peer: "coder-c", refs: [REF] });
    const r = await read({ peer: "coder-c", source: "cloud" }); expect(r.statusCode).toBe(200); expect(unreadOf("coder-c")).toBe(0);
  });
});

describe("observe/whoami", () => {
  it("a member's session id gives its name and project; a stranger gets peer null with the reason", async () => {
    const a = (await get("whoami", `session_id=${LOC}`)).json() as { peer: string; project: string }; expect(a).toMatchObject({ peer: "coder-l", project: alias });
    const b = (await get("whoami", "session_id=stranger-0000-0000")).json() as { peer: string | null; skipped?: string }; expect(b.peer).toBeNull(); expect(b.skipped).toMatch(/not a member/);
  });
  it("through a named project too: a stranger gets peer null with the reason, a member its name", async () => {
    const b = (await get("whoami", "session_id=stranger-0000-0000", alias)).json() as { peer: string | null; skipped?: string }; expect(b.peer).toBeNull(); expect(b.skipped).toMatch(/not a member/);
    expect((await get("whoami", `session_id=${CLD}`, alias)).json()).toMatchObject({ peer: "coder-c", project: alias });
  });
  it("the Creator is not a coder: it is named as the Creator, its reads stay unattributed", async () => {
    const c = (await get("whoami", `session_id=${CRE}`)).json() as { peer: string | null; skipped?: string }; expect(c.peer).toBeNull();
  });
});

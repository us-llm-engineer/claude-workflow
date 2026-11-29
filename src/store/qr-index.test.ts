// The global index, server side: a DOC~UUID names ONE system even when two systems hold a document of the same name. REAL qr systems (the system-of-references script), a temp index.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addSystem, indexFile, systemOfRef, systemOfWorkHash } from "./qr-systems.js";
import { documentPath, readSection, resolveQuote, resolveRef } from "./qrref.js";

// The one qr: the script of the system-of-references repository, named by CW_REAL_QR (an absolute path). Without it the suite is skipped.
const REAL_QR = process.env.CW_REAL_QR ?? "";
const U1 = "11111111-2222-4333-8444-555555555551", U2 = "11111111-2222-4333-8444-555555555552";
let root: string, saved: Record<string, string | undefined>, A: string, B: string, hashA: string;

function system(name: string, folder: string, doc: string, file: string, uuid: string): string {
  const d = path.join(root, name, folder); fs.mkdirSync(d, { recursive: true });
  // One qr, no copies: the repository's own script runs on the data folder that QR_SYSTEM names.
  const qr = (...a: string[]) => execFileSync(REAL_QR, a, { encoding: "utf8", env: { ...process.env, QR_SOURCE: "system", QR_SYSTEM: d }, cwd: root });
  qr("init", "--coordinators", "lead");
  const f = path.join(root, name, file); fs.writeFileSync(f, Array.from({ length: 12 }, (_, i) => `${name} line ${i + 1}`).join("\n") + "\n");
  qr("doc", "add", doc, f, "--as", "lead");
  qr("extract", "add", doc, "--lines", "1-3=the first lines", "--uuid", uuid, "--note", "n", "--as", "lead");   // a line trace: the --bash form was removed from qr
  return d;
}

// On a machine without the script (CW_REAL_QR unset) the suite is skipped, not crashed.
const HAVE_QR = path.isAbsolute(REAL_QR) && fs.existsSync(REAL_QR);
beforeAll(() => {
  if (!HAVE_QR) return;
  saved = { QR_SUBSCRIPTIONS: process.env.QR_SUBSCRIPTIONS, CW_QR: process.env.CW_QR, CW_QR_SCRIPT: process.env.CW_QR_SCRIPT }; process.env.CW_QR_SCRIPT = REAL_QR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cw-qridx-")); process.env.QR_SUBSCRIPTIONS = path.join(root, "subs"); delete process.env.CW_QR;
  A = system("one", "any-folder", "paper", "a.py", U1); B = system("two", "second-folder", "paper", "b.py", U2);   // the SAME document name in both systems, different files and UUIDs
  hashA = execFileSync(REAL_QR, ["workhash", "ensure", "coder-a", "--as", "lead"], { encoding: "utf8", env: { ...process.env, QR_SOURCE: "system", QR_SYSTEM: A } }).trim();
}, 120_000);
afterAll(() => { if (!HAVE_QR) return; for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(root, { recursive: true, force: true }); });

describe.skipIf(!HAVE_QR)("the reader of the global index", () => {
  it("names the one system of a DOC~UUID, by the full UUID or a cut, and of a work-hash; nothing for what it does not hold", () => {
    expect(systemOfRef("paper", U1)).toEqual({ qr_bin: REAL_QR, qr_dir: A });
    expect(systemOfRef("paper", U2)).toEqual({ qr_bin: REAL_QR, qr_dir: B });
    expect(systemOfRef("paper", U2.slice(0, 8))).toMatchObject({ error: expect.stringMatching(/held by 2 systems/) });   // a cut that fits both systems names no single qr
    expect(systemOfRef("paper", "00000000-0000-4000-8000-000000000000")).toBeNull(); expect(systemOfRef("paper", U1.slice(0, 7))).toBeNull();
    expect(systemOfWorkHash(hashA)).toEqual({ qr_bin: REAL_QR, qr_dir: A, peer: "coder-a" }); expect(systemOfWorkHash(hashA + "x")).toBeNull();
    expect(fs.readFileSync(indexFile()).includes(Buffer.from(hashA.slice(12)))).toBe(false);
  });
  it("a reference two systems both hold is an error that says so, never a guess", () => {
    const sql = (q: string) => execFileSync("python3", ["-c", `import sqlite3;c=sqlite3.connect(${JSON.stringify(indexFile())});${q};c.commit()`]);
    sql(`c.execute("insert into system_ref_conflict values('paper',?,(select key from system where qr_dir=?),'now')",(${JSON.stringify(U1)},${JSON.stringify(B)}))`);
    try { expect(systemOfRef("paper", U1)).toMatchObject({ error: expect.stringMatching(/more than one system/) }); expect(() => resolveRef(`paper~${U1}`)).toThrow(/more than one system/); }
    finally { sql(`c.execute("delete from system_ref_conflict")`); }
    expect(systemOfRef("paper", U1)).toMatchObject({ qr_dir: A });
  });
  it("is null, not an error, with no index at all", () => {
    const keep = process.env.QR_SUBSCRIPTIONS; process.env.QR_SUBSCRIPTIONS = path.join(root, "no-such-folder");
    try { expect(systemOfRef("paper", U1)).toBeNull(); expect(systemOfWorkHash(hashA)).toBeNull(); } finally { process.env.QR_SUBSCRIPTIONS = keep; }
  });
});

describe.skipIf(!HAVE_QR)("the server resolves through the index first", () => {
  it("a document name held by two systems is no longer an error when the reference carries a UUID: each reference reads from ITS system", () => {
    expect(resolveRef(`paper~${U1}`).path).toBe(path.join(root, "one", "a.py"));
    expect(resolveRef(`paper~${U2}`).path).toBe(path.join(root, "two", "b.py"));
    expect(resolveQuote(`paper~${U1}`).text).toContain("one line 1"); expect(resolveQuote(`paper~${U2}`).text).toContain("two line 1");
    expect(readSection("paper", U1)?.path).toBe(path.join(root, "one", "a.py")); expect(readSection("paper", U2)?.path).toBe(path.join(root, "two", "b.py"));
  });
  it("a bare document name stays ambiguous (nothing names the system), and says so", () => {
    process.env.QR_SUBSCRIPTIONS = path.join(root, "subs");
    addSystem({ alias: "p1", id: "00000000-0000-4000-8000-0000000000a1" }, A, "http://127.0.0.1:18640"); addSystem({ alias: "p1", id: "00000000-0000-4000-8000-0000000000a1" }, B, "http://127.0.0.1:18640");
    expect(() => documentPath("paper")).toThrow(/registered in 2 systems of refs/);
  });
  it("a reference nobody holds falls back to asking the subscribed systems, and then fails as before", () => {
    expect(() => resolveRef("paper~00000000-0000-4000-8000-000000000000")).toThrow();
  });
});

describe.skipIf(!HAVE_QR)("add_system_of_refs also puts the system into the index", () => {
  it("reports indexed: true for a system the one qr serves, and refuses a folder that still holds a qr copy (copies are banned since 2026-11-25)", () => {
    const old = path.join(root, "old", "x"); fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "refs.sqlite"), ""); fs.writeFileSync(path.join(old, "qr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(addSystem({ alias: "p2", id: "00000000-0000-4000-8000-0000000000a2" }, A, "http://127.0.0.1:18640")).toMatchObject({ indexed: true, qr_bin: REAL_QR });
    expect(() => addSystem({ alias: "p2", id: "00000000-0000-4000-8000-0000000000a2" }, old, "http://127.0.0.1:18640")).toThrow(/copies are banned/);
  });
  it("the one qr refuses to run as a copy, and refuses a call that names no system", () => {
    const copy = path.join(root, "copy-of-qr"); fs.copyFileSync(REAL_QR, copy); fs.chmodSync(copy, 0o755);
    const run = (bin: string, env: Record<string, string>) => { try { execFileSync(bin, ["doc", "list"], { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }); return ""; } catch (e) { return String((e as { stderr?: string }).stderr); } };
    expect(run(copy, { QR_SYSTEM: A })).toMatch(/never lives inside the folder of the qr script/);
    expect(run(REAL_QR, { QR_SYSTEM: "" })).toMatch(/name the system of references/);
  });
});

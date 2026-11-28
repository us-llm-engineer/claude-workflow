// Systems of refs: subscriptions live in one fixed global folder; the server finds its qr there, never at a built-in path.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addSystem, listSubscriptions, qrSystems, removeSystem, resolveSystem, subscriptionsDir, systemKey } from "./qr-systems.js";
import { documentPath, readSection, resolveQuote } from "./qrref.js";

const P1 = { alias: "pizza", id: "00000000-0000-4000-8000-0000000000a1" };
const P2 = { alias: "payments", id: "00000000-0000-4000-8000-0000000000a2" };
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

/** The ONE qr of these tests: a fake outside every system that answers `doc list` and `read` from the data.json of the folder QR_SYSTEM names. */
const FAKE_SRC = `#!/usr/bin/env node
const dir = process.env.QR_SYSTEM || __dirname, d = JSON.parse(require("fs").readFileSync(dir + "/data.json", "utf8")), [cmd, ref] = process.argv.slice(2);
if (d.__fail) { console.error("qr: refs.sqlite is not a database"); process.exit(2); }
if (cmd === "doc") { for (const [n, v] of Object.entries(d)) console.log([n, v.status ?? "ok", "1 bytes", "abc", v.path].join("\\t")); }
else if (cmd === "read") { const v = d[ref.slice(0, ref.lastIndexOf("~"))]; if (!v) { console.error("qr: no document"); process.exit(1); } process.stdout.write("# " + ref + " (9 chars)  note\\n" + (v.out ?? "text\\n")); }
else console.log("[]");
`;
const fakeAt = (dir: string): string => { const f = path.join(dir, "qr"); fs.writeFileSync(f, FAKE_SRC, { mode: 0o755 }); return f; };
const FAKE = fakeAt(fs.realpathSync(tmp("one-qr-")));

/** A system of refs the server accepts: a DATA folder (refs.sqlite + data.json), no qr in it. */
function system(docs: Record<string, { status?: string; path: string; out?: string }>, opts: { noRefs?: boolean; failList?: boolean } = {}): string {
  const dir = fs.realpathSync(tmp("qrsys-"));
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(opts.failList ? { ...docs, __fail: true } : docs));
  if (!opts.noRefs) fs.writeFileSync(path.join(dir, "refs.sqlite"), "");
  return dir;
}

let folder: string;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  folder = tmp("qrsubs-");
  for (const k of ["QR_SUBSCRIPTIONS", "CW_QR", "CW_QR_SCRIPT"]) saved[k] = process.env[k];
  process.env.QR_SUBSCRIPTIONS = folder; delete process.env.CW_QR; process.env.CW_QR_SCRIPT = FAKE;
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe("the subscription folder", () => {
  it("is one fixed global folder under ~/.claude unless overridden, never a project's or the qr's own folder", () => {
    delete process.env.QR_SUBSCRIPTIONS;
    expect(subscriptionsDir()).toBe(path.join(os.homedir(), ".claude", "qr-subscriptions"));
  });
  it("names a file <key>__<project id>.json, the key being sha256 of the system's real path (the same formula qr uses)", () => {
    const dir = system({}), real = fs.realpathSync(dir);
    const link = path.join(tmp("lnk-"), "via-link"); fs.symlinkSync(dir, link);
    const r = addSystem(P1, link, "http://127.0.0.1:18640");
    expect(path.basename(r.file)).toBe(`${crypto.createHash("sha256").update(real).digest("hex").slice(0, 16)}__${P1.id}.json`);
    expect(systemKey(link)).toBe(systemKey(dir));   // a symlink and its target are one system
    expect(r.qr_dir).toBe(real);
  });
});

describe("add_system_of_refs", () => {
  it("takes the folder, refs.sqlite or reads.sqlite and records the same system, served by the one qr", () => {
    const dir = system({}); fs.writeFileSync(path.join(dir, "reads.sqlite"), "");
    const got = [dir, path.join(dir, "refs.sqlite"), path.join(dir, "reads.sqlite")].map((p) => resolveSystem(p));
    expect(new Set(got.map((g) => g.dir)).size).toBe(1); expect(new Set(got.map((g) => g.bin))).toEqual(new Set([FAKE]));
    expect(addSystem(P1, dir).qr_bin).toBe(FAKE);
  });
  it("is idempotent: the second call rewrites one file and keeps the first added_at", async () => {
    const dir = system({}); const a = addSystem(P1, dir);
    await new Promise((r) => setTimeout(r, 15));
    const b = addSystem(P1, dir);
    expect(a.created).toBe(true); expect(b.created).toBe(false);
    expect(b.added_at).toBe(a.added_at); expect(fs.readdirSync(folder).filter((n) => n.endsWith(".json"))).toHaveLength(1);
    expect(fs.readdirSync(folder).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
  it("lets two projects subscribe to one system, and one project to two systems", () => {
    const a = system({}), b = system({});
    addSystem(P1, a); addSystem(P2, a); addSystem(P1, b);
    expect(listSubscriptions().map((r) => `${r.project}@${path.basename(r.qr_dir)}`).sort()).toEqual([`payments@${path.basename(a)}`, `pizza@${path.basename(a)}`, `pizza@${path.basename(b)}`].sort());
  });
  it("refuses, and writes nothing, for a relative path, a missing path, a folder with no refs.sqlite, a folder that holds a qr copy, and a system the one qr cannot read", () => {
    const copy = system({}); fakeAt(copy);
    const cases: [string, RegExp][] = [
      ["relative/refs", /absolute/],
      [path.join(folder, "nope"), /does not exist/],
      [system({}, { noRefs: true }), /no refs\.sqlite/],
      [copy, /copies are banned/],
      [system({}, { failList: true }), /qr doc list failed.*not a database/],
    ];
    for (const [input, why] of cases) expect(() => addSystem(P1, input), input).toThrow(why);
    expect(fs.readdirSync(folder)).toEqual([]);
  });
  it("refuses an address that is not this computer (qr would push reads there)", () => {
    expect(() => addSystem(P1, system({}), "http://example.com:18640")).toThrow();
    expect(() => addSystem(P1, system({}), "https://127.0.0.1:18640")).toThrow();
    expect(fs.readdirSync(folder)).toEqual([]);
  });
});

describe("remove_system_of_refs", () => {
  it("removes only this project's subscription to this system", () => {
    const a = system({}), b = system({});
    addSystem(P1, a); addSystem(P2, a); addSystem(P1, b);
    expect(removeSystem(P1, a)).toBe(true);
    expect(listSubscriptions().map((r) => `${r.project}@${path.basename(r.qr_dir)}`).sort()).toEqual([`payments@${path.basename(a)}`, `pizza@${path.basename(b)}`].sort());
    expect(fs.existsSync(path.join(a, "refs.sqlite"))).toBe(true);   // the system is untouched
  });
  it("answers false when there was nothing to remove, and finds a subscription whose folder has gone by its recorded path", () => {
    const a = system({}); expect(removeSystem(P1, a)).toBe(false);
    addSystem(P1, a); fs.rmSync(a, { recursive: true });
    expect(removeSystem(P1, a)).toBe(true); expect(listSubscriptions()).toEqual([]);
  });
});

describe("the server finds its qr among the subscribed systems", () => {
  it("has no built-in path: with no subscription it says how to subscribe", () => {
    expect(qrSystems()).toEqual([]);
    expect(() => documentPath("x")).toThrow(/add_system_of_refs/);
    expect(readSection("x", "1234abcd")).toBeNull();
  });
  it("reads a document from whichever subscribed system holds it", () => {
    const a = system({ "doc:a": { path: "/r/a.py" } }), b = system({ "doc:b": { path: "/r/b.py", out: "from b\n" } });
    addSystem(P1, a); addSystem(P1, b);
    expect(documentPath("doc:a")).toBe("/r/a.py"); expect(documentPath("doc:b")).toBe("/r/b.py");
    expect(resolveQuote("doc:b~1234abcd").text).toContain("from b");
  });
  it("refuses a document name that two systems both hold, instead of reading the first", () => {
    const a = system({ "doc:dup": { path: "/r/one.py" } }), b = system({ "doc:dup": { path: "/r/two.py" } });
    addSystem(P1, a); addSystem(P2, b);
    expect(() => documentPath("doc:dup")).toThrow(/registered in 2 systems of refs/);
    expect(readSection("doc:dup", "1234abcd")).toBeNull();
  });
  it("a changed copy in one system does not hide the good copy in the other, and a changed-only document is reported as changed", () => {
    const bad = system({ "doc:x": { status: "CORRUPTED", path: "/r/x.py" } }), good = system({ "doc:x": { path: "/r/x.py" } });
    addSystem(P1, bad); addSystem(P1, good);
    expect(documentPath("doc:x")).toBe("/r/x.py");
    fs.rmSync(path.join(folder, fs.readdirSync(folder).find((n) => n.includes(systemKey(good)))!));
    expect(() => documentPath("doc:x")).toThrow(/CORRUPTED/);
  });
  it("skips a system whose refs.sqlite is gone and ignores a corrupt subscription file", () => {
    const a = system({ "doc:a": { path: "/r/a.py" } }), gone = system({});
    addSystem(P1, a); addSystem(P1, gone); fs.rmSync(path.join(gone, "refs.sqlite"));
    fs.writeFileSync(path.join(folder, "garbage.json"), "{nope");
    expect(qrSystems()).toEqual([a]);
  });
  it("CW_QR (the older test switch: a fake in its own folder) makes that folder the only system", () => {
    const a = system({ "doc:a": { path: "/r/a.py" } }), b = system({ "doc:b": { path: "/r/b.py" } });
    addSystem(P1, a); delete process.env.CW_QR_SCRIPT; process.env.CW_QR = fakeAt(b);
    expect(qrSystems()).toEqual([b]);
    expect(documentPath("doc:b")).toBe("/r/b.py"); expect(() => documentPath("doc:a")).toThrow(/no document/);
  });
});

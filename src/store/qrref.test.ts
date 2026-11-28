import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { headerNote, isCodePath, parseBlocks, parseRef, readSection, readSectionAsync, resolveRef, warmSections } from "./qrref.js";

// A fake qr: `doc list`, `read` and `traces` answer from files, so the rules around the reference are tested without a reference system.
function fakeQr(docs: Record<string, { status: string; path: string; out: string; traces?: unknown[] }>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fakeqr-"));
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(docs));
  const bin = path.join(dir, "qr");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const d = JSON.parse(require("fs").readFileSync(__dirname + "/data.json", "utf8")), [cmd, ref] = process.argv.slice(2);
if (cmd === "doc") { for (const [n, v] of Object.entries(d)) console.log([n, v.status, "1 bytes", "abc", v.path].join("\\t")); }
else { const v = d[ref.slice(0, ref.lastIndexOf("~"))]; if (!v) { console.error("qr: no document"); process.exit(1); }
  if (cmd === "read") process.stdout.write("# " + ref + " (9 chars)\\n" + v.out); else console.log(JSON.stringify(v.traces ?? [])); }
`, { mode: 0o755 });
  return bin;
}
const saved = process.env.CW_QR;
afterEach(() => { vi.restoreAllMocks(); if (saved === undefined) delete process.env.CW_QR; else process.env.CW_QR = saved; });

describe("a code section is a document trace", () => {
  it("accepts a code file and takes the path and every range from the extraction", () => {
    process.env.CW_QR = fakeQr({ "code:a": { status: "ok", path: "/repo/src/a.py", out: "@@ lines 15-16 @@\nl15\nl16\n@@ lines 80-80 @@\nl80\n", traces: [{ start: 15, end: 16, comment: "checks" }, { start: 80, end: 80, comment: "" }] } });
    const r = resolveRef("code:a~1234abcd");
    expect(r.path).toBe("/repo/src/a.py");
    expect(r.blocks).toEqual([{ start: 15, lines: ["l15", "l16"], comment: "checks" }, { start: 80, lines: ["l80"], comment: "" }]);
  });
  it("rejects a document that is not a code file, naming it", () => {
    process.env.CW_QR = fakeQr({ "n:1": { status: "ok", path: "/r/answer.json", out: "x\n" }, "m:1": { status: "ok", path: "/r/notes.md", out: "x\n" } });
    expect(() => resolveRef("n:1~aaaaaaaa")).toThrow(/answer\.json.*not a code file/);
    expect(() => resolveRef("m:1~aaaaaaaa")).toThrow(/not a code file/);
  });
  it("rejects an unknown document, a changed one, and a reference that is not DOC~UUID", () => {
    process.env.CW_QR = fakeQr({ "c:1": { status: "CORRUPTED", path: "/r/a.py", out: "x\n" } });
    expect(() => resolveRef("nope~aaaaaaaa")).toThrow(/no document/);
    expect(() => resolveRef("c:1~aaaaaaaa")).toThrow(/CORRUPTED|changed/);
    expect(() => resolveRef("justaname")).toThrow(/DOC~UUID/);
    expect(parseRef("`paper:x~~ABCD1234`")).toEqual({ doc: "paper:x~", uuid: "abcd1234" });
  });
  it("numbers a plain extraction by finding its text in the source file, or from 1 when it cannot", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "src-")), "m.py");
    fs.writeFileSync(f, "a\nb\nTARGET1\nTARGET2\nc\n");
    expect(parseBlocks("# h\nTARGET1\nTARGET2\n", [], f)).toEqual([{ start: 3, lines: ["TARGET1", "TARGET2"], comment: "" }]);
    expect(parseBlocks("# h\nnot there\n", [], f)[0]!.start).toBe(1);
    fs.writeFileSync(f, "x\nx\n");
    expect(parseBlocks("# h\nx\n", [], f)[0]!.start).toBe(1);   // ambiguous text is not guessed at
  });
  it("tells code from data by name", () => {
    expect(["a.py", "q.sql", "x/y.ts", "Dockerfile", "run.sh"].every(isCodePath)).toBe(true);
    expect(["a.json", "b.md", "c.log", "d.lock", "e.csv", "noext"].some(isCodePath)).toBe(false);
  });
  it("the page reads the file, the note and every range comment from qr, and nothing else", () => {
    process.env.CW_QR = fakeQr({ "code:z": { status: "ok", path: "/repo/z.py", out: "@@ lines 2-2 @@\nb\n@@ lines 9-9 @@\ni\n", traces: [{ start: 2, end: 2, comment: "first" }, { start: 9, end: 9, comment: "second" }] } });
    const s = readSection("code:z", "feedbeef")!;
    expect(s.path).toBe("/repo/z.py");
    expect(s.blocks.map((b) => [b.start, b.comment])).toEqual([[2, "first"], [9, "second"]]);
    expect(readSection("nope", "feedbeef")).toBeNull();
  });
  it("F13: the async read (start-up warm-up) gives exactly what the sync read gives, and fills the same cache; a missing document is null", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);   // the module keeps the document list for a minute: expire the earlier tests' list
    process.env.CW_QR = fakeQr({ "code:w": { status: "ok", path: "/repo/w.py", out: "@@ lines 3-3 @@\nc\n", traces: [{ start: 3, end: 3, comment: "third" }] }, "code:x": { status: "ok", path: "/repo/x.py", out: "@@ lines 4-4 @@\nd\n", traces: [] } });
    const a = await readSectionAsync("code:w", "feedbeef"); expect(a).toEqual(readSection("code:w", "feedbeef"));
    expect(a!.blocks.map((b) => [b.start, b.comment])).toEqual([[3, "third"]]);
    expect(await readSectionAsync("nope", "feedbeef")).toBeNull();
    await warmSections([{ doc: "code:x", uuid: "cafebabe" }]); expect(readSection("code:x", "cafebabe")).toMatchObject({ path: "/repo/x.py" });
  });
  it("F13: while a slow qr runs, the event loop keeps ticking (the warm-up never blocks the server)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slowqr-")), bin = path.join(dir, "qr");
    fs.writeFileSync(bin, `#!/usr/bin/env node\nconst [cmd] = process.argv.slice(2); const t = Date.now(); while (Date.now() - t < 400) {}\nif (cmd === "doc") console.log(["code:s", "ok", "1", "abc", "/r/s.py"].join("\\t")); else if (cmd === "read") process.stdout.write("# code:s~aaaaaaaa (1 chars)\\n@@ lines 1-1 @@\\nz\\n"); else console.log("[]");\n`, { mode: 0o755 });
    process.env.CW_QR = bin; vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7_200_000);
    let ticks = 0; const t = setInterval(() => { ticks++; }, 20);
    const v = await readSectionAsync("code:s", "aaaaaaaa"); clearInterval(t);
    expect(v).not.toBeNull(); expect(ticks, "three qr calls of 400 ms each: the loop must have ticked many times meanwhile").toBeGreaterThan(20);
  });
  it("takes the extraction's note from the header line of qr read", () => {
    expect(headerNote("# D~u (12 chars)  why this section matters\nbody")).toBe("why this section matters");
    expect(headerNote("# D~u (12 chars)\nbody")).toBe("");
  });
});

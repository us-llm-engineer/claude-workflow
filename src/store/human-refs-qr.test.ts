// The by-human system of references, hr-qr-write), with the REAL qr template in throwaway folders.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { byHumanSystemDir, docName, ensureByHumanSystem, qrTemplate, registerSnapshot, snapshotsDir } from "./human-refs-qr.js";
import { listSubscriptions } from "./qr-systems.js";

const HAVE_QR = fs.existsSync(qrTemplate());
const U = "0f0e0d0c-1111-4222-8333-444455556666";
let root: string, saved: Record<string, string | undefined>;
// The one qr (s.bin) on the system folder (s.dir): since 2026-11-25 no system holds its own qr.
const qr = (s: { bin: string; dir: string }, ...a: string[]) => execFileSync(s.bin, a, { encoding: "utf8", env: { ...process.env, QR_SOURCE: "system", QR_SYSTEM: s.dir }, stdio: ["ignore", "pipe", "pipe"] });
const fails = (s: { bin: string; dir: string }, ...a: string[]): string => { try { qr(s, ...a); return ""; } catch (e) { return String((e as { stderr?: string }).stderr ?? e); } };

beforeAll(() => {
  if (!HAVE_QR) return;
  saved = { QR_SUBSCRIPTIONS: process.env.QR_SUBSCRIPTIONS, CW_QR: process.env.CW_QR };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cw-byhuman-")); process.env.QR_SUBSCRIPTIONS = path.join(root, "subs"); delete process.env.CW_QR;
});
afterAll(() => { if (!HAVE_QR) return; for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(root, { recursive: true, force: true }); });

describe.skipIf(!HAVE_QR)("the by-human system", () => {
  it("is refused for a project with no Creator, then created once, subscribed, and the page is its only coordinator", () => {
    const dir = path.join(root, "p1"), p = { alias: "p1", id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", dir };
    expect(() => ensureByHumanSystem({ ...p, hasCreator: false })).toThrow(/has no Creator/);
    expect(fs.existsSync(byHumanSystemDir(dir))).toBe(false);
    const s = ensureByHumanSystem({ ...p, hasCreator: true });
    expect(s.created).toBe(true); expect(s.dir).toBe(byHumanSystemDir(dir));
    expect(fs.existsSync(path.join(s.dir, "qr"))).toBe(false); expect(s.bin).toBe(qrTemplate());   // no copy: the one qr serves it
    expect(ensureByHumanSystem({ ...p, hasCreator: true }).created).toBe(false);
    expect(qr(s, "coordinator", "list").split("\n").map((l) => l.split("\t")[0]!.trim()).filter(Boolean)).toEqual(["page"]);
    expect(listSubscriptions().filter((r) => r.project === "p1").map((r) => fs.realpathSync(r.qr_dir))).toEqual([fs.realpathSync(s.dir)]);
  }, 120_000);

  it("registers a snapshot as a read-only file outside the system, readable at hr-<8>~<uuid>, printing exactly the snapshot", () => {
    const dir = path.join(root, "p2"), s = ensureByHumanSystem({ alias: "p2", id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", dir, hasCreator: true });
    const snap = "edge a -> b blocked\nnode c failed twice";
    const q = registerSnapshot(s, dir, { uuid: U, title: "Gate stuck", snapshot: snap, source_surface: "work-graph", picked_at: "2026-11-22T10:00:00Z" });
    expect(q).toEqual({ doc: docName(U), uuid: U });
    const file = path.join(snapshotsDir(dir), `${U}.txt`);
    expect(fs.statSync(file).mode & 0o222).toBe(0); expect(file.startsWith(s.dir + path.sep)).toBe(false);
    const out = qr(s, "read", `${q.doc}~${U}`);
    expect(out).toContain("edge a -> b blocked"); expect(out).toContain("node c failed twice");
    // registering the same reference again is refused by qr (the document name is taken); the file is never rewritten with other text
    expect(() => registerSnapshot(s, dir, { uuid: U, title: "x", snapshot: "other text", source_surface: "work-graph", picked_at: "t" })).toThrow(/never rewritten/);
  }, 120_000);

  it("refuses every writer other than the page", () => {
    const dir = path.join(root, "p3"), s = ensureByHumanSystem({ alias: "p3", id: "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee", dir, hasCreator: true });
    const f = path.join(root, "p3-extra.txt"); fs.writeFileSync(f, "x\n");
    expect(fails(s, "doc", "add", "intruder", f, "--as", "boss")).toMatch(/coordinator|refused|not/i);
    expect(fails(s, "coordinator", "add", "boss", "--as", "boss")).not.toBe("");
  }, 120_000);
});

// An edit is placed in the file it was actually found ine data-platform terraform/main.tf, an unchanged file in another repository).
// Red: the edit's text is found only through git in repository C, while repository S holds a terraform/main.tf with the same suffix; the edit must not be keyed to S's file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { mergeTouches, type Touches } from "./attempts.js";

const mk = (p: string, text: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const snippet = "resource \"grafana_dashboard\" \"payments\" {\n  title = \"payments\"\n}\n";
const other = "variable \"x\" {}\n";

describe("an edit is keyed to the file it was located in", () => {
  it("found only in git in repository C: the key is not repository S's terraform/main.tf (S has the same suffix, not the text)", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "locate-")));
    const S = path.join(base, "data-platform"), C = path.join(base, "finance-app");
    mk(path.join(S, "terraform", "main.tf"), other.repeat(136));                     // S: unchanged, same tail, not the text
    mk(path.join(C, "README"), "c\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    execFileSync("git", ["init", "-q", "-b", "main", C], { env });
    mk(path.join(C, "deploy", "grafana", "payments", "terraform", "main.tf"), other + snippet);   // the edit lives here, committed
    execFileSync("git", ["-C", C, "-c", "user.name=t", "-c", "user.email=t@x", "add", "-A"], { env }); execFileSync("git", ["-C", C, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "c"], { env });
    fs.rmSync(path.join(C, "deploy"), { recursive: true });                           // the working tree no longer has it (a removed worktree)
    const t: Touches = { reads: [], edits: [{ file: "deploy/grafana/payments/terraform/main.tf", snippets: [snippet] }] };
    const sets = mergeTouches({}, t, [S, C], [], { repos: [{ path: C, ref: "main" }] });
    const keys = Object.keys(sets);
    expect(keys.some((k) => k.startsWith(S))).toBe(false);                            // never S's file
    const edit = Object.values(sets).flatMap((s) => s.edit);
    expect(edit.length).toBe(1); expect(edit[0]).toEqual([2, 4]);                     // the snippet's lines in C's committed file
  });
});

import { sourceText } from "./attempts.js";
describe("the code shown for an edit comes from the file it was located in", () => {
  it("a relative edited path is read from the registered repository that holds its text, never from another repository's suffix match", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "show-")));
    const S = path.join(base, "data-platform"), C = path.join(base, "finance-app");
    mk(path.join(S, "terraform", "main.tf"), other.repeat(136));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    execFileSync("git", ["init", "-q", "-b", "main", C], { env });
    mk(path.join(C, "deploy", "grafana", "payments", "terraform", "main.tf"), other + snippet);
    execFileSync("git", ["-C", C, "-c", "user.name=t", "-c", "user.email=t@x", "add", "-A"], { env });
    execFileSync("git", ["-C", C, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "c"], { env });
    const shown = sourceText("deploy/grafana/payments/terraform/main.tf", [S, C], [{ path: C, ref: "main" }]);
    expect(shown).toContain("grafana_dashboard");
    expect(shown).not.toContain(other.repeat(3));
  });
});

import { localCandidates } from "./attempts.js";
describe("the coder's own worktree first, and no guess for an edit that names no text", () => {
  it("case 1: the coder's worktree beside the registered roots is the first candidate, before a suffix match in another repository", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-")));
    const S = path.join(base, "data-platform"), C = path.join(base, "finance-app");
    const W = path.join(base, "finance-app-ac6-wt-g156");
    mk(path.join(S, "terraform", "main.tf"), other.repeat(136));
    mk(path.join(W, "deploy", "grafana", "payments", "terraform", "main.tf"), other + snippet);
    const file = path.join("/mnt/cgcp", "interviews", "finance-app-ac6-wt-g156", "deploy", "grafana", "payments", "terraform", "main.tf");
    const first = localCandidates(file, [S, C], [])[0];
    expect(first).toBe(path.join(W, "deploy", "grafana", "payments", "terraform", "main.tf"));
  });
  it("case 4: an edit with no text and no range is never placed in a suffix match of another repository (unlocated instead)", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nt-")));
    const S = path.join(base, "data-platform");
    mk(path.join(S, "terraform", "main.tf"), other.repeat(136));
    const unl: { file: string; lines: number; reason: string }[] = [];
    const sets = mergeTouches({}, { reads: [], edits: [{ file: "deploy/grafana/payments/terraform/main.tf" }] } as Touches, [S], [], { unlocated: unl as never });
    expect(Object.values(sets).flatMap((s) => s.edit)).toEqual([]);
    expect(Object.keys(sets).some((k) => k.startsWith(S))).toBe(false);
    expect(unl.length).toBe(1);
  });
});

describe("repository that holds the full path, whatever the registration order", () => {
  it("S (acme, terraform/main.tf) registered FIRST: the text is C's full path, never S's shared tail", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "q1-")));
    const S = path.join(base, "data-platform"), C = path.join(base, "finance-app");
    mk(path.join(S, "terraform", "main.tf"), "SAKANA STATE\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    execFileSync("git", ["init", "-q", "-b", "main", S], { env }); execFileSync("git", ["-C", S, "-c", "user.name=t", "-c", "user.email=t@x", "add", "-A"], { env }); execFileSync("git", ["-C", S, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "s"], { env });
    execFileSync("git", ["init", "-q", "-b", "main", C], { env }); mk(path.join(C, "deploy", "grafana", "payments", "terraform", "main.tf"), "CLIENT BANK\n");
    execFileSync("git", ["-C", C, "-c", "user.name=t", "-c", "user.email=t@x", "add", "-A"], { env }); execFileSync("git", ["-C", C, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "c"], { env });
    expect(sourceText("deploy/grafana/payments/terraform/main.tf", [S, C], [{ path: S, ref: "main" }, { path: C, ref: "main" }])).toBe("CLIENT BANK\n");
    expect(sourceText("deploy/grafana/payments/terraform/main.tf", [C, S], [{ path: C, ref: "main" }, { path: S, ref: "main" }])).toBe("CLIENT BANK\n");
  });
});

describe(": a tie on a shorter tail is refused", () => {
  it("two repositories both hold only terraform/main.tf, the edit's full path is in neither: null, not a guess", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tie-")));
    const S = path.join(base, "s"), C = path.join(base, "c");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    for (const [d, txt] of [[S, "S\n"], [C, "C\n"]] as const) { mk(path.join(d, "terraform", "main.tf"), txt); execFileSync("git", ["init", "-q", "-b", "main", d], { env }); execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@x", "add", "-A"], { env }); execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "x"], { env }); }
    expect(sourceText("deploy/grafana/terraform/main.tf", [S, C], [{ path: S, ref: "main" }, { path: C, ref: "main" }])).toBeNull();
  });
});

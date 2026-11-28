// Git reads for code traces. Every call uses an argument array (execFile, never a shell), and the
// caller has already proven the repo is registered in the project. Hidden paths are never read.
import { execFile } from "node:child_process";
import path from "node:path";

const HIDDEN_BASENAME = [/^\.env/i, /\.key$/i, /\.pem$/i, /secret/i, /credential/i, /\.tfvars$/i];

// True for .env*, *.key, *.pem, *secret*, *credential*, *.tfvars, and anything under a run/ folder.
export function isHiddenPath(file: string): boolean {
  const parts = file.split("/");
  const base = parts[parts.length - 1] ?? "";
  if (parts.slice(0, -1).includes("run")) return true;
  return HIDDEN_BASENAME.some((rx) => rx.test(base));
}

// Plain relative path inside the repo: no absolute path, no "..", no leading dash, no backslash, no NUL.
export function isSafeRelativePath(file: string): boolean {
  return (
    file.length > 0 &&
    file.length <= 400 &&
    !file.startsWith("/") &&
    !file.startsWith("-") &&
    !file.includes("..") &&
    !file.includes("\\") &&
    !file.includes("\0")
  );
}

export function isCommitSha(sha: string): boolean {
  return /^[0-9a-f]{7,40}$/.test(sha);
}

export function runGit(repo: string, args: string[], maxBytes = 8 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repo, ...args],
      { maxBuffer: maxBytes, timeout: 15_000, encoding: "utf8" },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
}

export async function isGitRepo(repo: string): Promise<boolean> {
  try {
    await runGit(repo, ["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

// "only commits that exist": the object must be a commit in this repository.
export async function commitExists(repo: string, sha: string): Promise<boolean> {
  if (!isCommitSha(sha)) return false;
  try {
    await runGit(repo, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export interface HunkText {
  file: string;
  start: number;
  count: number;
  lines: { no: number; text: string }[];
  totalLines: number;
}

// Reads a file as it is at a commit and returns the hunk lines (new-file numbering).
export async function readHunk(
  repo: string,
  sha: string,
  file: string,
  start: number,
  count: number,
): Promise<HunkText> {
  const text = await runGit(repo, ["show", `${sha}:${file}`]);
  const all = text.split("\n");
  if (all.length && all[all.length - 1] === "") all.pop();
  const lines = all.slice(start - 1, start - 1 + count).map((t, i) => ({ no: start + i, text: t }));
  return { file, start, count, lines, totalLines: all.length };
}

export function repoName(p: string): string {
  return path.basename(p);
}

// The Bash command that extracts a code range from git. A code section is never copied into the database: this command is
// its representation, built only from validated fields (a registered repo path, a hex commit, a safe relative path, line numbers).
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
export function extractCommand(repo: string, sha: string, file: string, start: number, count: number): string {
  return `git -C ${shq(repo)} show ${sha}:${shq(file)} | sed -n '${start},${start + count - 1}p'`;
}

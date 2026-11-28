// Transcript helpers for pictures. Image references pinned on Work items (migration 114, the dropped attach_image_reference) are gone: a picture is a
// sub-reading of a source (src/store/source-pictures.ts). What stays here: finding a session's transcript by its id and a line's byte offset in it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UserError } from "../util/errors.js";

export const defaultProjectsDir = (): string => process.env.CW_CLAUDE_PROJECTS ?? path.join(os.homedir(), ".claude", "projects");

/** The transcript of a session: <projects>/<any folder>/<session id>.jsonl, exactly one. The id is a UUID, so no path text from a caller reaches the file system. */
export function transcriptOf(session: string, projectsDir = defaultProjectsDir()): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(session)) throw new UserError("session must be a session id (a UUID)");
  const found: string[] = [];
  for (const d of fs.readdirSync(projectsDir, { withFileTypes: true })) { if (!d.isDirectory()) continue; const f = path.join(projectsDir, d.name, `${session}.jsonl`); if (fs.existsSync(f)) found.push(fs.realpathSync(f)); }
  if (found.length !== 1) throw new UserError(found.length ? `session ${session} has ${found.length} transcripts; it needs exactly one` : `no transcript of session ${session} under the Claude projects folder`);
  return found[0]!;
}

/** The byte offset where the 1-based line starts (a scan for newlines, no parsing). */
export function offsetOfLine(file: string, line: number): number {
  if (!Number.isInteger(line) || line < 1) throw new UserError("line must be a whole number from 1");
  const fd = fs.openSync(file, "r"), buf = Buffer.allocUnsafe(1 << 22);
  try {
    let seen = 1, pos = 0; if (line === 1) return 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos); if (n === 0) throw new UserError(`the transcript has only ${seen} line(s); line ${line} does not exist`);
      for (let i = 0; i < n; i++) if (buf[i] === 10 && ++seen === line) return pos + i + 1;
      pos += n;
    }
  } finally { fs.closeSync(fd); }
}

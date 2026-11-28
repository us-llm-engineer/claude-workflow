// The by-human system of references. Every project has one quick-read
// system that only the page writes: its single coordinator is the reserved name "page" (no member or Creator may take that name, comm.ts and registry.ts),
// so a quick-read MCP write from any agent session is refused by qr's own coordinator check. Each human reference's frozen snapshot is a document of it,
// kept read-only beside the system (never inside it), with one line extraction whose UUID is the reference's own uuid: agents read the pick through qr like
// any other reference (qr:hr-<8>~<uuid>), and the global index names this system for it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { UserError } from "../util/errors.js";
import { oneQr, qrEnv } from "./one-qr.js";
import { addSystem } from "./qr-systems.js";
import type { ReferenceRow } from "./human-refs.js";

export const PAGE_COORDINATOR = "page";
export const RESERVED_NAMES = [PAGE_COORDINATOR];
/** The one qr that serves the by-human system. CW_QR_TEMPLATE still overrides it in tests. */
export const qrTemplate = (): string => process.env.CW_QR_TEMPLATE ?? oneQr();
export const byHumanRoot = (projectDir: string): string => path.join(projectDir, "by-human");
export const byHumanSystemDir = (projectDir: string): string => path.join(byHumanRoot(projectDir), "quick-read-scripts");
export const snapshotsDir = (projectDir: string): string => path.join(byHumanRoot(projectDir), "snapshots");
export const docName = (uuid: string): string => `hr-${uuid.slice(0, 8)}`;

/** One run of the one qr (sys.bin) on the system folder sys.dir. */
const run = (sys: { dir: string; bin: string }, args: string[]): string => {
  try {
    return execFileSync(sys.bin, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: qrEnv(sys.dir, { QR_SOURCE: "system" }) });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new UserError(`the by-human system: ${args.slice(0, 2).join(" ")} failed: ${(err.stderr || err.message || "").toString().trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
  }
};

export interface ByHumanSystem { dir: string; bin: string; created: boolean }

/** Creates the project's by-human system once (a data folder that the one qr initialises, with the page as the only coordinator; no qr copy is made, human
 *  2026-11-25) and subscribes the project to it. A project with no Creator is refused: the system is reserved for a project somebody leads (hr-backfill-existing). Idempotent. */
export function ensureByHumanSystem(project: { alias: string; id: string; dir: string; hasCreator: boolean }): ByHumanSystem {
  const dir = byHumanSystemDir(project.dir), bin = qrTemplate();
  if (fs.existsSync(path.join(dir, "refs.sqlite"))) return { dir, bin, created: false };
  if (!project.hasCreator) throw new UserError(`project ${project.alias} has no Creator: its by-human system of references is created once a Creator leads it`);
  if (!fs.existsSync(bin)) throw new UserError(`the quick-read script ${bin} is missing: the by-human system cannot be created`);
  fs.mkdirSync(dir, { recursive: true });
  run({ dir, bin }, ["init", "--coordinators", PAGE_COORDINATOR]);
  addSystem({ alias: project.alias, id: project.id }, dir);
  return { dir, bin, created: true };
}

/** Registers a reference's frozen snapshot: the file (read-only, outside the system), the document, and one line extraction carrying the reference's uuid. */
export function registerSnapshot(sys: ByHumanSystem, projectDir: string, ref: Pick<ReferenceRow, "uuid" | "title" | "snapshot" | "source_surface" | "picked_at">): { doc: string; uuid: string } {
  const folder = snapshotsDir(projectDir); fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${ref.uuid}.txt`), text = ref.snapshot.endsWith("\n") ? ref.snapshot : ref.snapshot + "\n";
  if (fs.existsSync(file)) { if (fs.readFileSync(file, "utf8") !== text) throw new UserError(`the snapshot file of ${ref.uuid} exists with other text: it is never rewritten`); }
  else { fs.writeFileSync(file, text, { mode: 0o444 }); }
  const doc = docName(ref.uuid), lines = text.split("\n").length - 1;
  run(sys, ["doc", "add", doc, file, "--origin", `human pick on ${ref.source_surface} at ${ref.picked_at}`, "--as", PAGE_COORDINATOR]);
  run(sys, ["extract", "add", doc, "--lines", `1-${lines}=the human's pick as shown on the page`, "--uuid", ref.uuid, "--note", ref.title.slice(0, 200), "--as", PAGE_COORDINATOR]);
  return { doc, uuid: ref.uuid };
}

// One qr. A system of references is a DATA
// folder (refs.sqlite, reads.sqlite, sources/); it never holds a qr. The one qr is the script of the system-of-references repository, told which system to work on
// with QR_SYSTEM. Nothing in this product copies it, and nothing runs any other qr. A system is named by its folder everywhere, never by a qr path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UserError } from "../util/errors.js";

/** The one qr. CW_QR_SCRIPT replaces only the script (tests: one fake that reads the folder QR_SYSTEM names). CW_QR, the older test switch, is a fake in its
 *  own folder that is also the one system read (qrSystems). */
export const oneQr = (): string => process.env.CW_QR_SCRIPT || process.env.CW_QR || "qr";

/** The environment of one qr run on the system folder `dir` (plus any extra variables, such as QR_SOURCE). */
export const qrEnv = (dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, ...extra, QR_SYSTEM: dir });

/** The folder of a system row that may still carry an older per-folder qr path: the folder itself when given, else the qr's folder. */
export const dirOf = (row: { qr_dir?: string | null; qr_bin?: string | null; path?: string | null }): string => row.qr_dir || row.path || path.dirname(String(row.qr_bin ?? ""));

/** Refuses a system folder that holds a qr copy (copies are banned since 2026-11-25): registering it would keep the copy alive. */
export function refuseCopy(dir: string): void {
  if (fs.existsSync(path.join(dir, "qr"))) throw new UserError(`${dir} holds a copy of qr, and copies are banned: every system runs the one qr, ${oneQr()}. Remove ${path.join(dir, "qr")} first.`);
}

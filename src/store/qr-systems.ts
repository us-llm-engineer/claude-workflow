// Systems of refs: a quick-read system is the folder that holds `refs.sqlite` and `reads.sqlite`. Since 2026-11-25 it holds no qr: the one qr
// (one-qr.ts) runs on it with QR_SYSTEM, and a subscription's qr_bin is that one script, kept for older readers. A project SUBSCRIBES to one;
// the subscription is a small file in ONE fixed, global folder, so neither the server nor qr needs a hard-coded qr path:
//   - qr looks the folder up by its own location on every touch and pushes the event to each subscriber (see scripts/qr, `subscribers()`);
//   - the server finds the qr it runs (`qr doc list`, `qr read`) among the systems that have subscribers.
// File name: <system key>__<project id>.json, where the key is the first 16 hex characters of sha256(real path of the system folder).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { DEFAULT_PORT } from "../paths.js";
import { UserError } from "../util/errors.js";
import { dropSpool } from "./qr-spool.js";
import { oneQr, qrEnv, refuseCopy } from "./one-qr.js";

/** The fixed global folder. QR_SUBSCRIPTIONS overrides it (tests, and qr reads the same variable). */
export const subscriptionsDir = (): string => process.env.QR_SUBSCRIPTIONS || path.join(os.homedir(), ".claude", "qr-subscriptions");

const Subscription = z.object({
  version: z.literal(1),
  qr_dir: z.string().refine((p) => path.isAbsolute(p)),
  qr_bin: z.string().refine((p) => path.isAbsolute(p)),
  project: z.string().min(1).max(64),
  project_id: z.string().uuid(),
  url: z.string().regex(/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/, "the Web UI address must be http://127.0.0.1:<port>"),
  added_at: z.string(),
});
export type SubscriptionRecord = z.infer<typeof Subscription>;

/** The key qr computes for itself from its own folder: sha256 of the real path, 16 hex characters. */
export const systemKey = (qrDir: string): string => crypto.createHash("sha256").update(fs.realpathSync(qrDir)).digest("hex").slice(0, 16);

const fileOf = (qrDir: string, projectId: string): string => path.join(subscriptionsDir(), `${systemKey(qrDir)}__${projectId}.json`);

/** The Web UI address qr pushes to: this server's own port (CW_PORT, else the default). */
export const webUiUrl = (): string => `http://127.0.0.1:${process.env.CW_PORT ?? DEFAULT_PORT}`;

/** One run of the one qr on the system folder `dir` (since 2026-11-25 no system holds its own qr). */
const asRecord = (dir: string, args: string[]): string => {
  try {
    return execFileSync(oneQr(), args, { encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: qrEnv(dir, { QR_SOURCE: "system" }) });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new UserError(`qr ${args.slice(0, 2).join(" ")} failed in ${dir}:${(err.stderr || err.message || "").toString().trim().split("\n").slice(-2).join(" ").slice(0, 300)}`);
  }
};

/** What a caller may name: the folder, `refs.sqlite`, `reads.sqlite`, or any file inside the folder. Returns the real folder and the one qr that serves it, or says why it is not a system of refs.
 *  A folder that still holds a qr copy is refused (copies are banned since 2026-11-25). */
export function resolveSystem(input: string): { dir: string; bin: string } {
  if (!path.isAbsolute(input)) throw new UserError("file_path_to_qr_refs must be an absolute path");
  let real: string;
  try { real = fs.realpathSync(input); } catch { throw new UserError(`${input} does not exist`); }
  const dir = fs.statSync(real).isDirectory() ? real : path.dirname(real);
  if (!fs.existsSync(path.join(dir, "refs.sqlite"))) throw new UserError(`${dir} holds no refs.sqlite: it is not a system of refs (qr_init creates one)`);
  refuseCopy(dir);
  asRecord(dir, ["doc", "list"]);   // the one qr must run on this folder and read its databases
  return { dir, bin: oneQr() };
}

/** Subscribes a project to a system of refs. Idempotent: the same project and system rewrite one file and keep the first `added_at`. */
export function addSystem(project: { alias: string; id: string }, input: string, url = webUiUrl()): SubscriptionRecord & { file: string; created: boolean; indexed: boolean } {
  const { dir, bin } = resolveSystem(input);
  const file = fileOf(dir, project.id);
  let added_at = new Date().toISOString(), created = true;
  try { const old = Subscription.parse(JSON.parse(fs.readFileSync(file, "utf8"))); added_at = old.added_at; created = false; } catch { /* a new subscription, or an unreadable one that is replaced */ }
  const rec = Subscription.parse({ version: 1, qr_dir: dir, qr_bin: bin, project: project.alias, project_id: project.id, url, added_at });
  fs.mkdirSync(subscriptionsDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", { mode: 0o644 });
  fs.renameSync(tmp, file);   // atomic: qr never reads half a file
  // The system also goes into the global index (its references and work-hashes), through its own qr; an older qr without the command is left as it is.
  let indexed = true;
  try { execFileSync(bin, ["systems", "sync"], { encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: qrEnv(dir, { QR_SOURCE: "system" }) }); } catch { indexed = false; }
  return { ...rec, file, created, indexed };
}

/** Every valid subscription in the folder, with its file (a file that does not parse is ignored, never fatal). */
export function listSubscriptions(): (SubscriptionRecord & { file: string })[] {
  let names: string[];
  try { names = fs.readdirSync(subscriptionsDir()).filter((n) => n.endsWith(".json")).sort(); } catch { return []; }
  const out: (SubscriptionRecord & { file: string })[] = [];
  for (const n of names) {
    const file = path.join(subscriptionsDir(), n);
    try { out.push({ ...Subscription.parse(JSON.parse(fs.readFileSync(file, "utf8"))), file }); } catch { /* ignored */ }
  }
  return out;
}

/** Removes the project's subscription to the system the path names. False when there was none. The system itself is never touched.
 *  A system whose folder is gone is found by the path recorded in its subscription. */
export function removeSystem(project: { id: string }, input: string): boolean {
  let dir: string;
  try { dir = resolveSystem(input).dir; } catch { dir = path.resolve(input); }
  const hits = listSubscriptions().filter((r) => r.project_id === project.id && r.qr_dir === dir);
  for (const h of hits) { fs.rmSync(h.file); dropSpool(path.basename(h.file).split("__")[0]!, h.project_id); }
  return hits.length > 0;
}

/** The system folders the server may read: one per distinct subscribed system whose refs.sqlite still exists. With CW_QR set (tests and scratch runs) the one
 *  system is CW_QR_SYSTEM, else the fake qr's own folder, exclusively. Since 2026-11-25 a system is named by its folder, never by a qr path. */
export function qrSystems(): string[] {
  if (process.env.CW_QR) return [process.env.CW_QR_SYSTEM || path.dirname(process.env.CW_QR)];
  const dirs: string[] = [];
  for (const r of listSubscriptions()) if (!dirs.includes(r.qr_dir) && fs.existsSync(path.join(r.qr_dir, "refs.sqlite"))) dirs.push(r.qr_dir);
  return dirs;
}

// ---- the global index (written by qr itself; see skills/scripts/qr, "The global index of systems of refs") -----------------------------------------------------------
// One SQLite file beside the subscriptions. A work-hash and a DOC~UUID each name ONE system of refs; this is the reader. The server never writes it.
export const indexFile = (): string => path.join(subscriptionsDir(), "systems.sqlite");
export interface SystemOf { qr_bin: string; qr_dir: string }
export type RefSystem = SystemOf | { error: string };

function readIndex<T>(fn: (db: Database.Database) => T): T | null {
  const f = indexFile();
  if (!fs.existsSync(f)) return null;
  let db: Database.Database | undefined;
  try { db = new Database(f, { readonly: true, fileMustExist: true, timeout: 3000 }); return fn(db); } catch { return null; } finally { try { db?.close(); } catch { /* ignored */ } }
}

/** The ONE system that holds DOC~UUID (the UUID may be cut to 8 or more characters). null: the index knows nothing of it (or there is no index); {error}: it is held by several systems. Same rules as `qr systems resolve-ref`. */
export function systemOfRef(doc: string, uuid: string): RefSystem | null {
  const u = uuid.toLowerCase();
  if (u.length < 8) return null;
  return readIndex((db) => {
    const conflict = db.prepare("SELECT 1 FROM system_ref_conflict WHERE doc = ? AND substr(uuid, 1, ?) = ?").get(doc, u.length, u);
    if (conflict) return { error: `${doc}~${uuid} is held by more than one system of references (qr systems check): it names no single qr` } as RefSystem;
    let rows = db.prepare("SELECT DISTINCT s.qr_bin, s.qr_dir FROM system_ref r JOIN system s ON s.key = r.system_key WHERE r.doc = ? AND r.uuid = ?").all(doc, u) as SystemOf[];
    if (!rows.length) rows = db.prepare("SELECT DISTINCT s.qr_bin, s.qr_dir FROM system_ref r JOIN system s ON s.key = r.system_key WHERE r.doc = ? AND substr(r.uuid, 1, ?) = ?").all(doc, u.length, u) as SystemOf[];
    if (rows.length > 1) return { error: `${doc}~${uuid} is held by ${rows.length} systems: ${rows.map((r) => r.qr_dir).join(", ")}` } as RefSystem;
    return rows[0] ?? null;
  }) ?? null;
}

/** The ONE system that issued this work-hash, and its peer. The hash is looked up by its SHA-256 (the index never holds the hash itself). null: nobody issued it. */
export function systemOfWorkHash(hash: string): (SystemOf & { peer: string }) | null {
  const h = crypto.createHash("sha256").update(hash.trim()).digest("hex");
  return readIndex((db) => (db.prepare("SELECT s.qr_bin, s.qr_dir, w.peer FROM system_work_hash w JOIN system s ON s.key = w.system_key WHERE w.hash_sha256 = ?").get(h) as (SystemOf & { peer: string }) | undefined) ?? null) ?? null;
}

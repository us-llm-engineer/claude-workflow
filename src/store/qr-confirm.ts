// A Reading reference must name an extraction that really exists in a registered system of references (after five the plan readings pointed at one extraction that printed 29 characters and could not support four of
// their five titles). quick-read now registers an extraction only by EXACT TEXT found once in a stored source snapshot (no hand-written command, nothing to confirm); this gate asks the qr that holds the reference (found through the global index)
// for its status (`exact`, `lines` or `legacy`) and commits the reference to the project database only when qr knows it. A typo, a dropped or never-registered address is refused.
import { spawnSync } from "node:child_process";
import { oneQr, qrEnv } from "./one-qr.js";
import { qrSystems, systemOfRef } from "./qr-systems.js";
import { UserError } from "../util/errors.js";

export type QrCheck = { ok: true } | { ok: false; why: string };
export type QrChecker = (doc: string, uuid: string) => QrCheck;

/** Splits the part of a qr: address after the scheme (DOC~UUID; the DOC may hold colons, the UUID never holds a ~). */
export function splitRef(rest: string): { doc: string; uuid: string } | null {
  const i = rest.lastIndexOf("~");
  return i > 0 && i < rest.length - 1 ? { doc: rest.slice(0, i), uuid: rest.slice(i + 1) } : null;
}

export const realChecker: QrChecker = (doc, uuid) => {
  const sys = systemOfRef(doc, uuid);
  if (!sys) return { ok: false, why: `no system of references holds ${doc}~${uuid} (qr systems list); register it with qr, re-read it and confirm it first` };
  if ("error" in sys) return { ok: false, why: sys.error };
  const r = spawnSync(oneQr(), ["extract", "status", doc, "--uuid", uuid], { encoding: "utf8", timeout: 10_000, env: qrEnv(sys.qr_dir, { QR_SOURCE: "system" }) });
  if (r.error) return { ok: false, why: `could not ask qr about ${doc}~${uuid}: ${r.error.message}` };
  const out = (r.stdout || "").trim();
  if (r.status === 0 && /^(exact|lines|legacy) /.test(out)) return { ok: true };
  return { ok: false, why: out ? `${out}: not a registered extraction` : `qr does not know ${doc}~${uuid}: ${(r.stderr || "").trim().slice(0, 200)}` };
};

/** The kind of the source an extraction's document is (web, notebook, human-prompt, human-interview), or null when qr does not know it. The documents of source extractions carry the source's name. */
export type SourceKindOf = (doc: string) => string | null;
/** A registered source by its name: its kind and address, or null when no subscribed system knows it. */
export type SourceOf = (doc: string) => { doc: string; kind: string; address: string } | null;
export const realSourceOf: SourceOf = (doc) => {
  // Every system the server may ask (the subscribed ones): the document of a source extraction is named like the source, and `qr source list` says its kind and address.
  for (const dir of qrSystems()) {
    const r = spawnSync(oneQr(), ["source", "list"], { encoding: "utf8", timeout: 10_000, env: qrEnv(dir, { QR_SOURCE: "system" }) });   // the script lists every source; it has no search flag (the quick-read MCP pages and filters itself)
    if (r.status !== 0) continue;
    for (const line of (r.stdout || "").split("\n")) { const c = line.split("\t"); if (c[0] === doc && c[1]) return { doc, kind: c[1], address: c[2] ?? "" }; }
  }
  return null;
};
let sourceOfImpl: SourceOf = realSourceOf;
export function setSourceOf(f: SourceOf): void { sourceOfImpl = f; }
export const sourceOf: SourceOf = (doc) => sourceOfImpl(doc);
export const realSourceKindOf: SourceKindOf = (doc) => realSourceOf(doc)?.kind ?? null;
let kindOf: SourceKindOf = realSourceKindOf;
export function setSourceKindOf(f: SourceKindOf): void { kindOf = f; }
export const HUMAN_KINDS = ["human-prompt", "human-interview"] as const;
/** A Decision node accepts only extractions of the human's own words: qr: references whose source is a human-prompt or a human-interview. */
export function assertHumanExtraction(address: string): void {
  const ref = address.startsWith("qr:") ? splitRef(address.slice(3)) : null;
  if (!ref) throw new UserError(`a Decision node takes only human-prompt and human-interview extractions (qr:DOC~UUID of the human's own words), not ${address.split(":")[0]}: references`);
  const k = kindOf(ref.doc);
  if (!k || !(HUMAN_KINDS as readonly string[]).includes(k)) throw new UserError(`a Decision node takes only human-prompt and human-interview extractions, and ${ref.doc} is ${k ? `a ${k} source` : "not a source qr knows"}. Register the human's words with qr_source_add (kind human-prompt or human-interview) and extract from it.`);
}

let checker: QrChecker = realChecker;
/** Tests install a permissive checker in src/test-setup.ts; the tests of this gate put the real one back. */
export function setQrChecker(c: QrChecker): void { checker = c; }

/** Refuses a qr: address whose extraction qr does not know. Other schemes pass. */
export function assertConfirmed(address: string): void {
  if (!address.startsWith("qr:")) return;
  const ref = splitRef(address.slice(3));
  if (!ref) return;   // the shape is checked elsewhere
  const c = checker(ref.doc, ref.uuid);
  if (!c.ok) throw new UserError(`Reading reference ${address} refused: ${c.why}`);
}

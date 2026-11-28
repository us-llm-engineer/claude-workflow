// The Interviews corner of the Web UI.
// A trace is an extraction of a human-interview source in a system of references the project subscribes to: the human's own answer, word for word. This module only READS: it asks qr for the sources and the extractions
// and caches the answer for 30 seconds, because every ask starts a qr process.
import { spawnSync } from "node:child_process";
import { oneQr, qrEnv } from "./one-qr.js";
import { listSubscriptions } from "./qr-systems.js";

export interface InterviewExtraction { ref: string; text: string; comments: string }
export interface InterviewSource { system: string; name: string; address: string; extractions: InterviewExtraction[] }
export interface Interviews { count: number; sources: InterviewSource[] }

const qr = (dir: string, args: string[]): string => {   // the one qr on the system folder dir
  const r = spawnSync(oneQr(), args, { encoding: "utf8", timeout: 15_000, env: qrEnv(dir, { QR_SOURCE: "system" }) });
  return r.status === 0 ? (r.stdout ?? "") : "";
};
const MAX_SOURCES = 60, MAX_EXTRACTIONS = 200, MAX_TEXT = 4000;

/** Splits the output of `qr read`: a header line, the passage, then (optionally) the comments block. */
export function parseRead(out: string): { text: string; comments: string } {
  const lines = out.replace(/\r/g, "").split("\n");
  if (lines[0]?.startsWith("#")) lines.shift();
  const body = lines.join("\n"), cut = body.indexOf("\n--- comments");
  const text = (cut >= 0 ? body.slice(0, cut) : body).trim(), comments = cut >= 0 ? body.slice(cut).replace(/^\n--- comments[^\n]*\n?/, "").trim() : "";
  return { text: text.slice(0, MAX_TEXT), comments: comments.slice(0, MAX_TEXT) };
}

const cache = new Map<string, { at: number; value: Interviews }>();
export function listInterviews(projectId: string, now: number = Date.now()): Interviews {
  const hit = cache.get(projectId);
  if (hit && now - hit.at < 30_000) return hit.value;
  const sources: InterviewSource[] = [];
  let count = 0;
  for (const sub of listSubscriptions().filter((s) => s.project_id === projectId)) {
    for (const line of qr(sub.qr_dir, ["source", "list"]).split("\n").slice(0, 400)) {
      const [name, kind, address] = line.split("\t");
      if (!name || kind !== "human-interview" || line.startsWith("#")) continue;
      const extractions: InterviewExtraction[] = [];
      for (const l of qr(sub.qr_dir, ["extract", "list", name]).split("\n")) {
        const ref = l.split("\t")[0]?.trim();
        if (!ref || l.startsWith("#") || !ref.startsWith(`${name}~`) || count >= MAX_EXTRACTIONS) continue;
        const { text, comments } = parseRead(qr(sub.qr_dir, ["read", ref]));
        if (text) { extractions.push({ ref, text, comments }); count++; }
      }
      if (extractions.length === 0) continue;   // a source nobody extracted from has no trace to show yet
      if (sources.length >= MAX_SOURCES) break;
      sources.push({ system: sub.qr_dir, name, address: address ?? "", extractions });
    }
  }
  const value = { count, sources };
  cache.set(projectId, { at: now, value });
  return value;
}

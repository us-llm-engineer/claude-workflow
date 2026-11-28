// The hosts a web picture may come from. The list is read from a JSON file the user maintains (`ALLOWED_HOSTS_FILE`);
// without a file only Wikipedia and arXiv HTML pages are allowed. Patterns: `host`, `host/path-prefix`, `*.host` (one leading label). https only.
import fs from "node:fs";

export const DEFAULT_ALLOWED = ["en.wikipedia.org", "arxiv.org/html"];

export function allowedPatterns(): string[] {
  const file = process.env.ALLOWED_HOSTS_FILE;
  if (!file) return [...DEFAULT_ALLOWED];
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [...DEFAULT_ALLOWED];
  } catch { return [...DEFAULT_ALLOWED]; }
}

export function urlAllowed(address: string): boolean {
  let u: URL;
  try { u = new URL(address); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const host = u.hostname.toLowerCase();
  for (const pat of allowedPatterns()) {
    const [ph, ...rest] = pat.toLowerCase().split("/"); const pp = rest.join("/");
    const hostOk = ph!.startsWith("*.") ? host.endsWith("." + ph!.slice(2)) && host !== ph!.slice(2) : host === ph;
    if (!hostOk) continue;
    const pn = u.pathname.toLowerCase();
    if (!pp || pn === "/" + pp || pn.startsWith("/" + pp.replace(/\/$/, "") + "/")) return true;
  }
  return false;
}

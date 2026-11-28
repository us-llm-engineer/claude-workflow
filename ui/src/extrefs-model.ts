// External references pop-up, the pure part: filtering by several kinds of component at once, never one linear list.
export interface RefRow { link: string; title: string; added_by: string; traces: string[]; cited_by: { graph: string; node: string; title: string }[] }
export interface RefFilter { q: string; cited: "" | "cited" | "uncited"; passages: "" | "with" | "without"; host: string; by: string }
export const NO_FILTER: RefFilter = { q: "", cited: "", passages: "", host: "", by: "" };

/** The site a link points at, without "www."; a link that is not a URL falls under "other". */
export function hostOf(link: string): string {
  try { return new URL(link).hostname.replace(/^www\./, "") || "other"; } catch { return "other"; }
}

export function filterRefs(rows: RefRow[], f: RefFilter): RefRow[] {
  const q = f.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (f.cited === "cited" && r.cited_by.length === 0) return false;
    if (f.cited === "uncited" && r.cited_by.length > 0) return false;
    if (f.passages === "with" && r.traces.length === 0) return false;
    if (f.passages === "without" && r.traces.length > 0) return false;
    if (f.host && hostOf(r.link) !== f.host) return false;
    if (f.by && r.added_by !== f.by) return false;
    if (!q) return true;
    return [r.title, r.link, r.added_by, ...r.traces, ...r.cited_by.flatMap((c) => [c.title, c.graph, c.node])].some((t) => t.toLowerCase().includes(q));
  });
}

/** Chip values with how many references each has, most first; empty values are not offered. */
export function facet(rows: RefRow[], pick: (r: RefRow) => string): { value: string; n: number }[] {
  const m = new Map<string, number>();
  for (const r of rows) { const v = pick(r); if (v) m.set(v, (m.get(v) ?? 0) + 1); }
  return [...m.entries()].map(([value, n]) => ({ value, n })).sort((a, b) => b.n - a.n || a.value.localeCompare(b.value));
}
export const active = (f: RefFilter): boolean => Object.values(f).some((v) => v !== "");

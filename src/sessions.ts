// Live sessions, detected by the Web UI itself: the Claude in GCP daemon already knows every session that is watched in the cloud and every
// local session that is open and live, so the Stacks read that list instead of waiting for a delegation to name a peer.
export interface LiveSession { name: string; location: "cloud" | "local"; status: string }

const DEFAULT_URL = "http://127.0.0.1:18020/api/agents";

/** Pure: the daemon's agent list into sessions. A restarted session shows as "name (3)"; the role name is the part before it. */
export function parseSessions(raw: unknown): LiveSession[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LiveSession[] = [];
  for (const a of raw as { name?: unknown; location?: unknown; status?: unknown }[]) {
    if (!a || typeof a.name !== "string" || (a.location !== "cloud" && a.location !== "local")) continue;
    const name = a.name.replace(/ \(\d+\)$/, "").trim();
    if (!name || name.length > 200 || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, location: a.location, status: typeof a.status === "string" ? a.status : "unknown" });
  }
  return out;
}

let cache: { at: number; rows: LiveSession[] } = { at: 0, rows: [] };

/** The live sessions, refreshed at most every 5 seconds. The daemon being down gives an empty list and never an error. */
export async function liveSessions(url = process.env.CW_SESSIONS_URL ?? DEFAULT_URL, now = Date.now(), fetchImpl: typeof fetch = fetch): Promise<LiveSession[]> {
  if (now - cache.at < 5000) return cache.rows;
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
    cache = { at: now, rows: r.ok ? parseSessions(await r.json()) : [] };
  } catch {
    cache = { at: now, rows: [] };
  }
  return cache.rows;
}

/** The daemon's live agents with their session ids (invite needs the id and where the session runs). null when the daemon cannot be reached: that is "lack of connectivity", never an empty list. */
export async function liveAgents(url = process.env.CW_SESSIONS_URL ?? DEFAULT_URL, fetchImpl: typeof fetch = fetch): Promise<{ id: string; name: string; location: "cloud" | "local"; status: string }[] | null> {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const raw = (await r.json()) as unknown;
    if (!Array.isArray(raw)) return null;
    return (raw as { id?: unknown; name?: unknown; location?: unknown; status?: unknown }[]).filter((a) => typeof a.id === "string" && typeof a.name === "string" && (a.location === "cloud" || a.location === "local")).map((a) => ({ id: a.id as string, name: a.name as string, location: a.location as "cloud" | "local", status: typeof a.status === "string" ? a.status : "unknown" }));
  } catch { return null; }
}

/** research peer sessions of one project. research peer's API needs a bearer token that only the human holds: CW_SCIENCE_URL and CW_SCIENCE_TOKEN configure this check, and without them a research peer invite is refused with that instruction. The path can be changed with CW_SCIENCE_SESSIONS_PATH ({project} is replaced). */
export interface ScienceSession { id: string; name: string }
export type ScienceResult = { sessions: ScienceSession[] } | { problem: string };
export async function scienceSessions(project: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<ScienceResult> {
  const base = env.CW_SCIENCE_URL, token = env.CW_SCIENCE_TOKEN;
  if (!base || !token) return { problem: "no research peer authority is configured: set CW_SCIENCE_URL and CW_SCIENCE_TOKEN (the bearer token of research peer, kept by you) so the back-end can list its sessions" };
  if (!/^[A-Za-z0-9._ -]{1,80}$/.test(project)) return { problem: "the research peer project name has characters that cannot be checked" };
  try {
    const url = new URL((env.CW_SCIENCE_SESSIONS_PATH ?? "/api/projects/{project}/sessions").replace("{project}", encodeURIComponent(project)), base);
    const r = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (r.status === 401 || r.status === 403) return { problem: "research peer refused the token" };
    if (!r.ok) return { problem: `research peer answered HTTP ${r.status}` };
    const raw = (await r.json()) as unknown, list = Array.isArray(raw) ? raw : (raw as { sessions?: unknown } | null)?.sessions;
    if (!Array.isArray(list)) return { problem: "research peer answered with a list the back-end cannot read" };
    return { sessions: (list as { id?: unknown; name?: unknown }[]).filter((x) => typeof x.id === "string" && x.id.length > 0).map((x) => ({ id: x.id as string, name: typeof x.name === "string" && x.name ? x.name : (x.id as string).slice(0, 8) })) };
  } catch { return { problem: "research peer could not be reached" }; }
}

// The address of a Stack page: `#stacks` is the list, `#stacks/<key>` an open Stack, `?name=value` pairs are that Stack's own state.
export interface Route { stack: string | null; params: Record<string, string> }
export function parseHash(h: string): Route | null {
  if (h !== "#stacks" && !h.startsWith("#stacks/") && !h.startsWith("#stacks?")) return null;
  const rest = h.slice("#stacks".length).replace(/^\//, "");
  const [path = "", q = ""] = rest.split("?");
  let stack: string | null = null;
  try { stack = path ? decodeURIComponent(path) : null; } catch { stack = null; }
  return { stack, params: Object.fromEntries(new URLSearchParams(q)) };
}
export function formatHash(r: Route | null): string {
  if (!r) return "";
  const q = new URLSearchParams(r.params).toString();
  return `#stacks${r.stack ? `/${encodeURIComponent(r.stack)}` : ""}${q ? `?${q}` : ""}`;
}

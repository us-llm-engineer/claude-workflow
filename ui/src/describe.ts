// Pure helper of the node card.
/** Pure: the description split into its Change and Done-when parts; a description without those words is one part. */
export function describeParts(text: string): { label: string; body: string }[] {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (!t) return [];
  const m = /^(?:Change:\s*)?(.*?)\s*(?:Done when:\s*(.*?))?(?:\s*Not in scope:.*)?$/i.exec(t);
  const change = (m?.[1] ?? t).trim(), done = (m?.[2] ?? "").trim();
  return [...(change ? [{ label: done || /Change:/i.test(t) ? "What changes" : "About", body: change }] : []), ...(done ? [{ label: "Done when", body: done }] : [])];
}


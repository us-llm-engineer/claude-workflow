// Copied from session-host (src/shared/normalize.ts, trimmed: no usage-limit alert classes): one Claude Code transcript line becomes events.
export type Role = "user" | "assistant" | "tool_use" | "tool_result" | "system";
export interface TEvent { seq: number; ts: string; role: Role; text?: string; toolName?: string; toolInput?: unknown; toolUseId?: string; isError?: boolean }
type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);
const resultText = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p): p is J => isObj(p) && p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n") : "";

export function normalizeLine(m: unknown, nextSeq: () => number, ts: string): TEvent[] {
  if (!isObj(m) || m.isCompactSummary) return [];
  const out: Omit<TEvent, "seq" | "ts">[] = [];
  if (m.type === "attachment" && isObj(m.attachment) && m.attachment.type === "queued_command" && typeof m.attachment.prompt === "string" && m.attachment.prompt.trimStart().startsWith("<channel ")) out.push({ role: "user", text: m.attachment.prompt });
  else if (m.type === "user" || m.type === "assistant") {
    const role: Role = m.type, content = isObj(m.message) ? m.message.content : undefined;
    if (typeof content === "string") out.push({ role, text: content });
    else if (Array.isArray(content)) for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === "text" && typeof b.text === "string") out.push({ role, text: b.text });
      else if (b.type === "tool_use") out.push({ role: "tool_use", toolName: typeof b.name === "string" ? b.name : undefined, toolInput: b.input, toolUseId: typeof b.id === "string" ? b.id : undefined });
      else if (b.type === "tool_result") out.push({ role: "tool_result", text: resultText(b.content), isError: b.is_error === true, toolUseId: typeof b.tool_use_id === "string" ? b.tool_use_id : undefined });
    }
  }
  return out.map((d) => ({ seq: nextSeq(), ts, ...d }));
}

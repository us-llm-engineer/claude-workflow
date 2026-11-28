// Human references for agents: agents only READ them. The human picks, comments and pushes from the page; there is
// deliberately no tool that writes a human reference. A pushed reference reaches the Creator as a HUMAN_REFERENCE alert carrying the uuid; these
// tools return the words themselves (comment, snapshot, every sent clarification).
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProjectHub } from "../project.js";
import { HumanReferenceStore } from "../store/human-refs.js";
import { makeTool, project } from "./kit.js";

export function registerHumanRefTools(server: McpServer, hub: ProjectHub, agentLabel: string): void {
  const tool = makeTool(server, hub, agentLabel);

  tool("get_human_reference", "One human reference by the uuid named in a HUMAN_REFERENCE alert: the human's title, intent, fixed comment, the frozen snapshot of what was picked, the picked items, and every clarification the human sent with a push (oldest first). Read-only: only the human writes references, from the page.",
    { project, uuid: z.string().regex(/^[0-9a-f-]{36}$/).describe("the uuid from the alert") },
    (a, s) => new HumanReferenceStore(s).forCreator(a.uuid));

  tool("list_human_references", "The human's references, newest pick first, without the snapshot text: title, intent, surface, pick time, qr address and push counts. Filter by surface, intent (or none) and pushed state.",
    { project, source: z.string().max(40).optional(), intent: z.string().max(40).optional(), pushed: z.enum(["never", "sent", "cancelled-only"]).optional(), limit: z.number().int().min(1).max(100).default(20) },
    (a, s) => new HumanReferenceStore(s).list({ source: a.source, intent: a.intent, pushed: a.pushed }).slice(0, a.limit).map(({ snapshot: _s, items, details: _d, ...r }) => ({ ...r, items: items.length })));
}

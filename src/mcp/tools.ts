// The MCP servers share one build: node dist/mcp/main.js workflow | graph.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProjectHub } from "../project.js";
import { registerGraphTools } from "./graph.js";
import { registerWorkflowTools } from "./workflow.js";

export type Group = "workflow" | "graph";
export const SERVER_NAMES: Record<Group, string> = { workflow: "manage_workflow", graph: "manage_workflow_graph" };

export function registerTools(server: McpServer, hub: ProjectHub, agentLabel: string, group: Group): void {
  if (group === "workflow") registerWorkflowTools(server, hub, agentLabel);
  else registerGraphTools(server, hub, agentLabel);
}

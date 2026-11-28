// MCP server over stdio. Start it from the agent's MCP config: node dist/mcp/main.js workflow | graph
// Environment: CW_REGISTRY (registry file), CW_AGENT_LABEL (shown as the agent's presence label).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ProjectHub } from "../project.js";
import { Registry } from "../registry.js";
import { DEFAULT_REGISTRY } from "../paths.js";
import { registerTools, SERVER_NAMES, type Group } from "./tools.js";

async function main(): Promise<void> {
  const hub = new ProjectHub(new Registry(process.env.CW_REGISTRY ?? DEFAULT_REGISTRY));
  const group = process.argv[2] as Group;
  if (!(group in SERVER_NAMES)) throw new Error("usage: node dist/mcp/main.js workflow | graph");
  const server = new McpServer({ name: SERVER_NAMES[group], version: "0.2.0" });
  registerTools(server, hub, process.env.CW_AGENT_LABEL ?? "agent", group);
  await server.connect(new StdioServerTransport());
  const stop = () => {
    hub.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});

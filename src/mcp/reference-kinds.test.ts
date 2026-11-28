//: an agent registers only qr: (and url:) references; node:, idea: and stack: are picked by the human in the Web UI.
// Driven through the MCP servers in process, the same path an agent uses.
import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { freshProject, type Fixture } from "../test-helpers.js";
import { registerTools, type Group } from "./tools.js";
import { assertAgentAddress } from "../lab/three-level.js";

const ALIAS = "test-project-00000000";
let fx: Fixture;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); fx?.cleanup?.(); });

async function connect(group: Group) {
  const server = new McpServer({ name: group, version: "0" });
  registerTools(server, fx.hub, "test-agent", group);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  closers.push(async () => { await client.close(); await server.close(); });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: { project: ALIAS, ...args } });
    const text = (res.content as { text: string }[])[0]!.text;
    return { isError: Boolean(res.isError), text, json: res.isError ? null : JSON.parse(text) };
  };
}

describe("reference kinds an agent may register", () => {
  it("the check: node:, idea: and stack: are refused with what to do; qr: and url: pass", () => {
    for (const a of ["node:00000000-0000-4000-8000-000000000000", "idea:00000000-0000-4000-8000-000000000000#why", "stack:reading-trace/1"])
      expect(() => assertAgentAddress(a)).toThrow(/registered by the human in the Web UI only.*What to do: cite the passage with a qr:DOC~UUID/s);
    expect(() => assertAgentAddress("qr:doc~1234abcd")).not.toThrow();
    expect(() => assertAgentAddress("url:https://example.org/a")).not.toThrow();
  });

});

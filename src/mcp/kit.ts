// Shared by the three MCP servers: the tool wrapper (opens the project by alias, marks the agent alive, turns refusals into readable errors) and the id types.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ProjectHub } from "../project.js";
import { ownSessionId } from "../channel/session.js";
import { forwardedSession } from "./session-context.js";
import { ALIAS, UUID } from "../registry.js";
import { UserError } from "../util/errors.js";
import { gateTool, TOOL_CLASS } from "../store/modes.js";
import { brief, logEvent } from "../obs/eventlog.js";
import { scrub } from "../errlog.js";

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message: string): Result => ({ content: [{ type: "text", text: message }], isError: true });

/** The calling session, read from the Claude Code process's own session file on EVERY call. Found live (2026-11-17): the id was cached once per MCP process, and /clear starts a new session id in the same
 *  process, so every call after a /clear was attributed to the OLD session (its action count, its idle hook, its role). The file is a few hundred bytes: reading it per call is cheap. */
export const callingSession = (): string | null => {
  if (process.env.CW_TEST_SESSION) return process.env.CW_TEST_SESSION;
  const forwarded = forwardedSession();   // set by the tool bridge for the call being served; null means the bridge found no session (it must NOT fall back to this process's own ancestry); undefined means a direct stdio server
  return forwarded !== undefined ? forwarded : ownSessionId();
};

/** Who is calling. Fails CLOSED: when a Creator is registered, a call whose session cannot be found is a Worker's, never the Creator's. Only a project with no registered Creator
 *  (older projects) treats every caller as the Creator. The Creator proves itself by its session id alone. */
export function roleOf(creator: { session_id: string } | null | undefined, session: string | null, isPeer: (session: string) => boolean): "creator" | "worker" | "peer" {
  if (!creator) return "creator";
  if (!session) return "worker";
  if (session === creator.session_id) return "creator";
  return isPeer(session) ? "peer" : "worker";
}

/** The project every tool but create_project takes: its alias. */
export const project = z.string().max(64).regex(ALIAS, "a project is named by its alias: lowercase words joined by - or _").describe("project alias, e.g. my-project");
/** A graph, work node, checklist item or decision: the UUID a search returned. */
export const id = z.string().regex(UUID, "an id is the UUID a search or create returned").describe("id (UUID) from search_graph / search_decisions or from the tool that created it");
/** A name: unique inside its parent, used to create a row. After that the id is what other tools take. */
export const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "use lowercase letters, digits, - or _").describe("short unique name");
export const page = z.number().int().min(1).max(10000).default(1).describe("page of 20 results");

export type Store = ReturnType<ProjectHub["open"]>["store"];

/** The refusal text of a tool: a UserError or a bad input is the message; anything else is an internal error. */
function errorResult(err: unknown): Result {
  if (err instanceof UserError) return fail(err.message);
  if (err instanceof z.ZodError) return fail("bad input: " + err.issues.map((i) => i.message).join("; "));
  return fail("internal error: " + (err as Error).message);
}

/** Every tool call goes into the event log: the tool, its server, project, calling session, duration, outcome and the arguments
 *  (shortened when the call went well, whole and with the stack when it failed inside). An internal error's reply ends with its log id, so the human can quote it and the
 *  call is found with `node scripts/logs.mjs show <id>`. A refusal or bad input is logged too (a wrong refusal is a bug as well) but its text is left as it is. */
export function recordCall(tool: string, server: string, args: unknown, t0: number, res: Result, err?: unknown): Result {
  const outcome = err === undefined ? "ok" : err instanceof UserError ? "refused" : err instanceof z.ZodError ? "bad_input" : "error";
  let session: string | null = null; try { session = callingSession(); } catch { /* no session */ }
  const project = args && typeof args === "object" && "project" in args ? String((args as { project?: unknown }).project ?? "") || null : null;
  const id = logEvent("mcp", {
    tool, server, project, session, ms: Date.now() - t0, outcome, reply_chars: res.content[0]?.text.length ?? 0,
    ...(err === undefined ? {} : { error: String((err as Error)?.message ?? err).slice(0, 2000) }),
    ...(outcome === "error" ? { stack: String((err as Error)?.stack ?? "").slice(0, 4000), args: scrub(args) } : { args: brief(args) }),
  });
  if (outcome === "error" && res.content[0]) res.content[0].text += ` (log id: ${id}; quote it when you report this bug)`;
  return res;
}

/** A read-only tool for observers: opens the project by alias and answers. It does not mark an agent alive or bind a session, so reading leaves no trace in the project. */
export function makeReadTool(server: McpServer, hub: ProjectHub) {
  return <S extends z.ZodRawShape>(
    toolName: string,
    description: string,
    shape: S,
    run: (args: z.infer<z.ZodObject<S>>, s: Store) => unknown | Promise<unknown>,
  ) => {
    const handler = async (args: { project: string }): Promise<Result> => {
      const t0 = Date.now();
      try {
        return recordCall(toolName, "read", args, t0, ok(await run(args as unknown as z.infer<z.ZodObject<S>>, hub.open(args.project).store)));
      } catch (err) {
        return recordCall(toolName, "read", args, t0, errorResult(err), err);
      }
    };
    server.registerTool(toolName, { description, inputSchema: shape }, handler as never);
  };
}

/** The Work nodes a tool call acts on: its node arguments, and upsert_node's own name. */
const nodeRefs = (tool: string, args: Record<string, unknown>): string[] =>
  [args.node, args.blocking_node, ...(Array.isArray(args.nodes) ? args.nodes : []), tool === "upsert_node" ? args.name : undefined].filter((x): x is string => typeof x === "string" && x !== "");

export function makeTool(server: McpServer, hub: ProjectHub, agentLabel: string) {
  return <S extends z.ZodRawShape>(
    toolName: string,
    description: string,
    shape: S,
    run: (args: z.infer<z.ZodObject<S>>, s: Store) => unknown | Promise<unknown>,
  ) => {
    const handler = async (args: { project: string }): Promise<Result> => {
      const t0 = Date.now();
      try { return recordCall(toolName, agentLabel, args, t0, await body(args)); } catch (err) { return recordCall(toolName, agentLabel, args, t0, errorResult(err), err); }
    };
    const body = async (args: { project: string }): Promise<Result> => {
      {
        // create_project creates the project, so there is nothing to open yet.
        if (toolName === "create_project") return ok(await run(args as unknown as z.infer<z.ZodObject<S>>, undefined as never));
        const opened = hub.open(args.project);
        opened.store.heartbeat("agent", agentLabel);
        const session = callingSession();
        const creator = hub.registry.creatorOf(args.project), role = roleOf(creator, session, (x) => opened.store.isPeerSession(x));
        // Only the Creator's calls bind the project's push target (live run 12: a tool call by another session rebound it, and the Creator's drive alerts were delivered to that session).
        if (session && role === "creator") opened.store.bindAgentSession(session);
        gateTool(opened.store, toolName, `${agentLabel}${session ? ` ${session.slice(0, 8)}` : ""}`, session, role);   // the project mode decides whether this tool may run now
        const out = await run(args as unknown as z.infer<z.ZodObject<S>>, opened.store);
        return ok(out);
      }
    };
    server.registerTool(toolName, { description, inputSchema: shape }, handler as never);
  };
}

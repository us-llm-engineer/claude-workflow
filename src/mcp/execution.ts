// Execution orchestration tools, registered with manage_workflow: the next Work node, delegation (3 in parallel, 30 s apart), release, who may use the page's tools, the peer's recorded searches.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProjectHub } from "../project.js";
import { UserError } from "../util/errors.js";
import { delegateWork, refuseBareItem, listGrants, myWork, nextWork, reassignWork, peerSearches, releaseWork, unreachableWorker } from "../store/execution.js";
import { WORKER_PERMISSIONS, requestWorkerPermission, toolsOf } from "../store/worker-permissions.js";
import { installHooksForWorker, runningSessions } from "../store/creator-adopt.js";
import { SERVER_ROOT as HOOKS_ROOT } from "../paths.js";
import { callingSession, makeTool, name, project } from "./kit.js";

export function registerExecutionTools(server: McpServer, hub: ProjectHub, agentLabel: string): void {
  const tool = makeTool(server, hub, agentLabel);
  const who = (): string => `${agentLabel}${callingSession() ? ` ${callingSession()!.slice(0, 8)}` : ""}`;
  /** The Worker's hooks (lease check, Stop hook) go into its own folder's settings when it runs on this machine; a Cloud session is told to fetch the bundle. Never blocks or fails the delegation. */
  const workerHooks = (alias: string, session: string): unknown => {
    if (process.env.CW_NO_HOOK_INSTALL === "1") return null;
    try { const h = installHooksForWorker(session, alias, HOOKS_ROOT, () => runningSessions()); return h.cloud ? { cloud: true, note: `this session is not on this machine: GET /api/projects/${alias}/hook-bundle?role=worker and put it on its VM` } : { ...h, note: h.restart_needed ? "the Worker must restart for its new hooks to apply" : undefined }; } catch { return null; }
  };
  const creatorOnly = (alias: string, what: string): void => {
    const creator = hub.registry.creatorOf(alias), caller = callingSession();
    if (creator && caller && caller !== creator.session_id) throw new UserError(`Only the Creator ${what}. Why: the Creator orchestrates the Work nodes. What to do: ask the Creator through an open question.`);
  };

  tool("get_my_work",
    "Read the Work order(s) delegated to YOUR session and still open: node, graph, title, description (the change, caller, Done-when), its tasks and when you were handed it. Nothing else of the page is readable to a Worker. Call it first when you are told you hold a Work order.",
    { project }, (_a, s) => myWork(s, callingSession()));

  tool("next_work",
    "The Work nodes you can delegate now: pending, not recovery, not Optional, not blocked, every predecessor done, every graph linked into theirs finished, independent of the open delegations; ordered by the Linked Graphs chain, then graph and node order. Also the open delegations (at most 3 in parallel), the free slots and the seconds to wait before the next delegation (30 s apart).",
    { project }, (_a, s) => nextWork(s));

  tool("delegate_work",
    "Creator only. Hand a ready Work node to a Worker session (its exact session id) and mark the node active. At most 3 Work nodes are open at once, they must be independent (no path between them, no linked graphs), delegations are 30 seconds apart, and a session holds one node. A session that ends its turn with the node not done is reminded, and you are told once. Every refusal says why and what to do.",
    { project, node: name.describe("the Work node's name"), session: z.string().min(8).max(80).describe("the Worker's exact session id") },
    (a, s) => { creatorOnly(a.project, "delegates Work nodes"); refuseBareItem(s, a.node); if (!process.env.VITEST) { const why = unreachableWorker(a.session); if (why) throw new UserError(why); } const r = delegateWork(s, a.node, a.session, who()); return { ...r, worker_hooks: workerHooks(a.project, a.session) }; });

  tool("reassign_work",
    "Creator only. Move one open Work order to another live session (its exact session id) when its holder is stuck, gone, or contradicts the plan. Same node and slot: the cap of three, independence and the 30 s spacing do not apply, but a session holds one open node only. The new session's first-work-order mark starts. Say why in at least 15 characters.",
    { project, node: name.describe("the Work node's name"), session: z.string().min(8).max(80).describe("the new holder's exact session id"), reason: z.string().min(15).max(300) },
    (a, s) => { creatorOnly(a.project, "reassigns Work nodes"); return reassignWork(s, a.node, a.session, a.reason, who()); });

  tool("release_work", "Creator only. Take a delegation back (the worker is gone or the node was handed over wrongly): the node returns to pending. Needs a reason of 15+ characters.",
    { project, node: name, reason: z.string().min(15).max(600) }, (a, s) => { creatorOnly(a.project, "releases a delegation"); releaseWork(s, a.node, a.reason, who()); return { released: a.node }; });

  tool("allow_worker",
    "Creator only. Worker sessions only code: the page's tools are refused to them unless they hold the PERMISSION of the tool's class. A permission is one tool class (note, plan, execute, research, budget; read, mode and peer tools need none), and only the HUMAN grants or revokes it, in the desktop app's Worker permissions tab. With `permission` and a `reason` (15+ characters, the human reads it), this asks the human for that one permission of that one session: the request is queued in the desktop app and nothing is granted yet. Without `permission` it shows what each Worker session holds and what still waits (a request waits one hour, then ask again). The hand-over tools (delegate_work, release_work, reassign_work, allow_worker) are never granted to a Worker. The Creator cannot revoke: the human does, in the same tab.",
    {
      project,
      session: z.string().min(8).max(80).describe("the Worker's exact session id"),
      permission: z.enum(WORKER_PERMISSIONS).optional().describe("one tool class to ask the human for; leave out to see where this session's permissions stand"),
      reason: z.string().max(2000).optional().describe("what the Worker will do with these tools (15+ characters; required with permission)"),
      revoke: z.boolean().default(false).describe("not available to agents: only the human revokes, in the desktop app"),
    },
    (a, s) => {
      creatorOnly(a.project, "asks for a Worker permission");
      if (a.revoke) throw new UserError("Only the human revokes a Worker permission, in the desktop app (Worker permissions tab). What to do: ask the human there, or record an open question (record_decision with open=true) saying which session and permission should end and why.");
      if (!a.permission) return { session: a.session, permissions: listGrants(s, a.session), classes: WORKER_PERMISSIONS };
      const r = requestWorkerPermission(s, a.project, a.session, a.permission, a.reason ?? "", who());
      return { ...r, tools: toolsOf(a.permission), permissions: listGrants(s, a.session) };
    });

  tool("get_peer_searches", "Read the web searches research peer peers made (the query, the content each returned, the confusing trace it was charged to; 4 per trace). With `session`, one peer's.",
    { project, session: z.string().min(8).max(80).optional() }, (a, s) => ({ searches: peerSearches(s, a.session) }));
}

// manage_workflow_graph: the graphs of work, their nodes, steps and what is blocking them. Found by search_graph, recalled by id.
import { strictOnly } from "../store/strict-only.js";
import { assertAgentAddress } from "../lab/three-level.js";
import { defineGraph } from "../store/graph-shape.js";
import { searchGraphRanked } from "../store/search-ops.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProjectHub } from "../project.js";
import { UserError } from "../util/errors.js";
import { currentSpec, diffSpecs, ensureVersion, listVersions, versionSpec } from "../store/graph-versions.js";
import { callingSession, id, makeTool, name, page, project, roleOf, type Store } from "./kit.js";
import { listTraces, reportTraces } from "../store/trace-writer.js";
import { actionsSinceReport, findTranscript } from "../store/transcript.js";
import { LabLevels } from "../store/lab-levels.js";
import { assertHumanExtraction } from "../store/qr-confirm.js";
import { markDecisionNode } from "../store/decision-node.js";
import { fetchNodeDetails, TOKEN_TTL_S } from "../store/node-details.js";
import { registerWebPictureTools } from "./web-picture-tools.js";

const stateEnum = z.enum(["pending", "active", "blocked", "paused", "done"]);
/** A Reading reference that backs more tasks than this gets a warning in upsert_checklist_item's answer (peer report 2026-11-25, C5). */
export const WIDE_REFERENCE = 3;

export function registerGraphTools(server: McpServer, hub: ProjectHub, agentLabel: string): void {
  const tool = makeTool(server, hub, agentLabel);
  registerWebPictureTools(server, hub, agentLabel);   // web pictures of a source; attach_image_reference and list_image_references are dropped

  tool(
    "search_graph",
    "Find graphs, sheets, plan items, work nodes and checklist items by name or title. No key_word lists them all (graphs first), 20 per page. Every result carries the id that other tools take, and its parent's id. status=open lists the nodes and tasks not yet done, status=done the finished ones (other kinds are left out); kind narrows to one kind, e.g. kind=item status=open is the open task list.",
    { project, key_word: z.string().max(200).optional(), status: z.enum(["open", "done"]).optional(), kind: z.enum(["graph", "sheet", "plan", "node", "item"]).optional(), page },
    async (a, s) => searchGraphRanked(s, a.key_word, a.page, 20, a.status, a.kind),
  );

  tool(
    "report_action_trace",
    `Report what you are doing on a Work node as ACTION TRACES (one short line each, a state per line). Do it at least every 6 actions: after more than 6 actions without a report the next tool call of this back-end is refused. Give existing traces by number (trace) with their new state, and new ones by label. A new trace starts as confusing, clear or doing. Rules for moving a trace: confusing to clear or doing; clear to pursuit or doing; doing to confusing or clear; pursuit to doing; any live state to done; any live state to discarded (needs a reason of 15+ characters). NOT allowed: confusing to pursuit, doing to pursuit (a trace must be clear before you pursue it). done and discarded are final: to reopen one, report a NEW trace with reopens=<its number>. A trace that stays confusing for three reports in a row goes to the Stuck store and every later report reminds you to resolve it or switch to Research. Every report is a log the human reads on the Work item.`,
    { project, node: id.describe("the Work node you are on"), summary: z.string().max(500).default("").describe("one line: what you are doing now"),
      traces: z.array(z.object({ trace: z.number().int().min(1).optional().describe("an existing trace's number"), label: z.string().max(500).optional().describe("a new trace's one line"), state: z.enum(["confusing", "clear", "doing", "pursuit", "done", "discarded"]), reason: z.string().max(1000).optional().describe("required when discarding"), reopens: z.number().int().min(1).optional().describe("a new trace that reopens this done or discarded one") })).min(1).max(20) },
    (a, s) => {
      const session = callingSession(), file = session ? findTranscript(session) : null;
      return reportTraces(s, s.keyOfUuid("node", a.node), session, a.summary, a.traces, file ? actionsSinceReport(file) : null);
    },
  );

  tool(
    "get_action_traces",
    "The action traces of a Work node with the state each is in, the states each may move to, and which ones are stuck (confusing for three reports in a row), with the reminder.",
    { project, node: id.describe("the Work node") },
    (a, s) => listTraces(s, s.keyOfUuid("node", a.node)),
  );

  tool(
    "filter_nodes",
    "The work nodes to tackle next, filtered by label and ordered: active first, then pending (then blocked, paused, done when asked for). Inside a state, nodes whose upstream work is done (ready) come first, then nodes outside the Optional queue, then creation order. Default: active and pending nodes. Narrow by tag, graph, blocker_kind (an open blocker) or optional. Each row has its graph, tags, blocker, open_tasks and ready. Be careful what you mark active: active nodes lead the list, so mark only what you are working on right now.",
    { project, states: z.array(stateEnum).optional().describe("default [active, pending]"), tag: z.string().regex(/^[a-z0-9_-]{1,64}$/).optional(), graph: id.optional().describe("graph id"), blocker_kind: z.enum(["human", "ci", "node", "external"]).optional(), optional: z.boolean().optional().describe("true: only Optional-queued nodes; false: none of them"), page },
    (a, s) => s.filterNodes({ states: a.states, tag: a.tag, graph: a.graph, blocker_kind: a.blocker_kind, optional: a.optional, page: a.page }),
  );

  tool(
    "fetch_graph_details",
    "The FULL details of graphs (search_graph shows only brief ones): its nodes with state and description, edges with their reasons, the Experiment graph's latest version and the HISTORY of its version ids (every save that changed it is a new version), and the peer on it with the version it runs. Give graph ids. Trace a version back with find_diffs(graph, version).",
    { project, graph_ids: z.array(id).min(1).max(20).describe("graph ids from search_graph") },
    (a, s) => ({ graphs: a.graph_ids.map((gid) => {
      const key = s.keyOfUuid("graph", gid);
      const g = s.db.prepare("SELECT id, key, title, description FROM work_graph WHERE project_id = ? AND key = ?").get(s.projectId, key) as { id: number; key: string; title: string; description: string };
      const lab = s.db.prepare("SELECT kind, loop_budget FROM lab_graph WHERE graph_id = ?").get(g.id) as { kind: string; loop_budget: number } | undefined;
      const spec = currentSpec(s.db, g.id);
      const strict = s.strictEdges();
      const nodeInfo = s.db.prepare("SELECT n.key, n.uuid, n.state FROM work_node n WHERE n.graph_id = ? ORDER BY n.key").all(g.id) as { key: string; uuid: string; state: string }[];
      // A strict project: the node's detail is fetch_node_details.
      if (strict) return { id: gid, name: g.key, title: g.title, kind: lab?.kind ?? "ordinary", nodes: nodeInfo.map((x) => ({ id: x.uuid, name: x.key })), edges: spec.edges.map(([f, t]) => ({ from: f, to: t })), note: "Structure only: fetch_node_details gives a node's tasks, Reading references, incoming gates and carried context." };
      return { id: gid, name: g.key, title: g.title, description: g.description, kind: lab?.kind ?? "ordinary", loop_budget: lab?.loop_budget ?? null,
        nodes: spec.nodes.map((n) => ({ ...n, id: nodeInfo.find((x) => x.key === n.key)?.uuid, state: nodeInfo.find((x) => x.key === n.key)?.state })), edges: spec.edges.map(([f, t]) => ({ from: f, to: t, reason: spec.reasons[`${f}>${t}`] ?? null })) };
    }) }),
  );

  tool(
    "fetch_node_details",
    `One Work node's context, and the way to start acting on it: its tasks (which are completable now, which wait for an earlier node and which), their Reading references with read state, the edges INTO it with their gates and carried context, and the Code Diff configuration state. Each fetch that brings new scope also returns ONE token, valid ${TOKEN_TTL_S / 60} minutes, only for your session, one live per node; a fetch with nothing new returns no token and tells you to reuse the live one. fetch_graph_details gives the structure; this gives the node.`,
    { project, node: name.describe("the Work node") },
    (a, s) => fetchNodeDetails(s, a.node, callingSession()),
  );

  // (strict projects only): Definition events, listeners and the reflection loop.
  tool(
    "upsert_graph",
    "Create or update a work graph by name, WITH its nodes and edges. A graph must be connected (one component, edges read both ways), have at least 3 nodes and be at least three levels deep (the longest chain of edges holds at least three nodes); the database proves it and refuses anything else. A NEW graph needs `nodes` (name, title, optional description) and `edges` ({from, to} by node name); naming an existing node updates it. A graph from before this rule may be retitled with no nodes; on a layered graph, new nodes must come with the edges that attach them. Returns its id and its shape.",
    { project, name, title: z.string().min(1).max(300), description: z.string().max(2000).optional(),
      nodes: z.array(z.object({ name, title: z.string().min(1).max(300), description: z.string().max(4000).optional() })).max(200).optional().describe("the graph's nodes, by name (at least 3 for a new graph)"),
      edges: z.array(z.object({ from: name, to: name })).max(600).optional().describe("the dependencies between those nodes, by node name: from must finish before to") },
    (a, s) => {
      const known = s.db.prepare("SELECT id, layered FROM work_graph WHERE project_id = ? AND key = ?").get(s.projectId, a.name) as { id: number; layered: number } | undefined;
      if (!a.nodes && !a.edges) {
        if (known) { s.upsertGraph(a.name, a.title, a.description); return { id: s.uuidOf("graph", a.name), layered: known.layered === 1, note: known.layered === 1 ? "retitled" : "retitled; this graph predates the layered-graph rule" }; }
        throw new UserError("upsert_graph refused: a new graph needs its nodes and edges together (at least 3 nodes, one connected graph, a chain of at least three levels), e.g. nodes [{name: 'a', title: '...'}, {name: 'b', ...}, {name: 'c', ...}] and edges [{from: 'a', to: 'b'}, {from: 'b', to: 'c'}]");
      }
      const r = defineGraph(s, { name: a.name, title: a.title, description: a.description, nodes: a.nodes ?? [], edges: a.edges ?? [] });
      return { id: s.uuidOf("graph", a.name), layered: r.layered, nodes: r.nodes, edges: r.edges, created: r.created };
    },
  );

  const referenceShape = z.array(z.object({ address: z.string().min(3).max(500), title: z.string().min(1).max(300) })).max(20);

  tool(
    "upsert_node",
    "Create or update one work node (one deliverable) in a graph, by name. Setting state done needs every checklist item done. A NEW node needs a non-empty after or before in every graph (it may never stand alone). A node that would make the graph deeper than 4 layers per loop of its budget is refused at once; one that is within budget but needs a loop that does not exist yet is FILED, not written (the reply says so): resolve it within 5 minutes with resolve_loops. Returns its id.",
    // description, state and tags are optional with no default: an omitted one keeps the stored value on an existing nodescriptions; an omitted state reset nodes to pending). A new node with no state starts pending.
    { project, graph: id.describe("graph id"), name, title: z.string().min(1).max(300).optional().describe("required for a NEW node; omitted on an existing node, the stored title is kept (e.g. to change only its state)"), description: z.string().max(4000).optional(), state: stateEnum.optional(), tags: z.array(z.string()).optional(), soon: z.string().min(3).max(300).nullable().optional().describe("Soon completion: say what the ONE remaining test or event is (e.g. \"waits for the gate run of commit abc\"). The page then counts this node in the second, `soon` progress. null clears it; omitted keeps it. A node with exactly one open ci or external blocker and at most one unfinished task is soon without this."), after: z.array(name).max(50).optional().describe("existing nodes of this graph that must finish before this one (a layered graph takes a new node only with its edges)"), before: z.array(name).max(50).optional().describe("existing nodes of this graph that follow this one"), tasks: z.array(z.object({ name, title: z.string().min(1).max(300), references: referenceShape.optional().describe("REQUIRED: the Reading references the task rests on, as for upsert_checklist_item")})).max(20).optional().describe("the new node's own atomic tasks, created with it, so the edges INTO it can be routed to them"), recovery: z.boolean().optional().describe("true: a recovery node (out-of-plan progress); it may point into build-plan nodes with add_target"), decision: z.boolean().optional().describe("true: a DECISION node. It takes Reading references that are extractions of human-prompt or human-interview sources only (the human's own words), and the page shows them as the decision. There is no other kind of decision.") },
    (a, s) => {
      // Self-delegation: a task goes active only through a delegation record. A Worker the Creator allowed to use page tools may not mark a node active unless the Creator delegated that node to this session.
      if (a.state === "active") {
        const caller = callingSession();
        if (roleOf(hub.registry.creatorOf(a.project), caller, (x) => s.isPeerSession(x)) === "worker" && !s.db.prepare("SELECT 1 FROM work_delegation d JOIN work_node n ON n.id = d.node_id WHERE d.project_id = ? AND d.session_id = ? AND d.closed_at IS NULL AND n.key = ?").get(s.projectId, caller ?? "", a.name))
          throw new UserError(`Refused: you cannot mark ${a.name} active. Why: a node goes active only through the Creator's delegation record, and none names your session for it. What to do: wait for the Creator's delegation (get_my_work), or report through report_action_trace.`);
      }
      if (a.decision) for (const t of a.tasks ?? []) for (const r of t.references ?? []) assertHumanExtraction(r.address);   // refused before anything is written
      if (s.strictEdges()) for (const t of a.tasks ?? []) for (const r of t.references ?? []) assertAgentAddress(r.address);   // node:, idea:, stack: are the human's (Web UI) only
      // Peer report 2026-11-25 (C4): title is needed only to create a node; a state-only update keeps the stored one. (C2) The answer carries the node's resulting state.
      const stored = s.db.prepare("SELECT title FROM work_node WHERE project_id = ? AND key = ?").get(s.projectId, a.name) as { title: string } | undefined;
      const title = a.title ?? stored?.title; if (!title) throw new UserError(`node "${a.name}" does not exist yet: a new node needs a title. Nothing was written.`);
      const gk = s.keyOfUuid("graph", a.graph); const r = s.upsertNodeWithEdges({ graphKey: gk, key: a.name, title, description: a.description, state: a.state, tags: a.tags, recovery: a.recovery }, a.after, a.before, agentLabel, { tasks: a.tasks, makeTasks: () => { for (const t of a.tasks ?? []) new LabLevels(s).createTask(a.name, t.name, t.title, t.references, agentLabel); } }); if (typeof r !== "number") return r; if (a.soon !== undefined) s.setSoon(a.name, a.soon); if (a.decision) markDecisionNode(s, a.name, agentLabel); return { id: s.uuidOf("node", a.name), state: (s.db.prepare("SELECT state FROM work_node WHERE project_id = ? AND key = ?").get(s.projectId, a.name) as { state: string }).state }; },
  );

  // ---- the loop tools: moved here from manage_lab_workflow; set_loop and set_node_loop are gone, loops are derived from layers ----
  tool(
    "set_loop_budget",
    "Give any Work graph its loop budget: 1, 2 or 4 loops (default 1). A loop holds at most four layers, so a graph may be at most 4 x budget layers deep; a node that would make it deeper is refused. It cannot drop below the loops the graph's depth already fills.",
    { project, graph: id.describe("graph id"), budget: z.union([z.literal(1), z.literal(2), z.literal(4)]) },
    (a, s) => { new LabLevels(s).setLoopBudget(s.keyOfUuid("graph", a.graph), a.budget); return { ok: true }; },
  );

  tool(
    "add_target",
    "Point a recovery node (recovery=true in upsert_node) at a build-plan node it touched: the recovery node is the story of out-of-plan work, the build-plan node is the target the plan pursues. Both are node ids. remove=true takes the pointer away.",
    { project, from: id.describe("recovery node id"), to: id.describe("build-plan node id"), remove: z.boolean().default(false) },
    (a, s) => { s.addTarget(s.keyOfUuid("node", a.from), s.keyOfUuid("node", a.to), a.remove); return { ok: true, removed: a.remove }; },
  );

  tool(
    "add_edge",
    "Add a dependency inside one graph: node `from` must finish before node `to` (cycles are refused), or with remove=true take it away. An edge may have no gate. A gate (Rule configuration) is routed to a non-empty subset of the atomic tasks of the target node `to` (which must then already have those tasks): the edge blocks exactly those tasks until the gate passes. Giving gates for an edge that exists ADDS them to it. In a strict project a node with Code Diffs needs every split on a gate of an edge leaving it (route_gate_splits).",
    { project, graph: id.describe("graph id"), from: id.describe("node id"), to: id.describe("node id"), remove: z.boolean().default(false), reason: z.string().max(80).optional().describe("why the edge climbs from a lower loop to a higher one: five words or fewer")},
    (a, s) => { const gk = s.keyOfUuid("graph", a.graph), from = s.keyOfUuid("node", a.from), to = s.keyOfUuid("node", a.to); if (a.remove) { s.removeEdge(gk, from, to); return { removed: true }; } s.addEdge(gk, from, to, a.reason); return { ok: true }; },
  );

  tool(
    "upsert_checklist_item",
    "Create or update a checklist item (an atomic task) on a node, by name. done=true marks it done, done=false reopens it (a finished node goes back to active). Progress is the share of done items. Adding a NEW task to a done node reopens that node (active) and resets its progress; the reply says so (node_reopened). Returns its id and its real state.",
    { project, node: id.describe("node id"), name, title: z.string().min(1).max(300).optional().describe("required for a NEW task; omitted on an existing task (to tick it, reopen it or remove it), the stored title is kept"), done: z.boolean().default(false).describe("true: done; false: not done (reopens a done task)"), takeover_reason: z.string().min(15).max(600).optional().describe("CREATOR ONLY, with done=true: the Creator ticks this task itself and overrules the Reading-read requirement. Give the reason (15+ characters): a disconnection, a mis-delegation, a Worker that was cleared."), references: z.array(z.object({ address: z.string().min(3).max(500).describe("qr:DOC~UUID, url:https://..., node:<id>, idea:<node id>#what|why|motivation|title or stack:<slug>/<id>"), title: z.string().min(1).max(300) })).max(20).optional().describe("The Reading references the task rests on (each address must be one qr knows), added all or nothing. A task MAY be created with none, but a task with no Reading reference of its own is never accepted as done, in any graph, takeover included."), remove: z.boolean().default(false).describe("true: delete this task and its history") },
    (a, s) => {
      const nodeKey = s.keyOfUuid("node", a.node);
      if (a.remove) { s.removeChecklistItem(nodeKey, a.name); return { removed: true }; }
      if (s.strictEdges()) for (const r of a.references ?? []) assertAgentAddress(r.address);   // refused before anything is written
      // Peer report 2026-11-25 (C4): title is needed only to create a task; a tick, a reopen or a remove keeps the stored one.
      const stored = s.db.prepare("SELECT c.title FROM checklist_item c JOIN work_node w ON w.id = c.node_id WHERE w.project_id = ? AND w.key = ? AND c.key = ?").get(s.projectId, nodeKey, a.name) as { title: string } | undefined;
      const title = a.title ?? stored?.title; if (!title) throw new UserError(`node "${nodeKey}" has no task "${a.name}" yet: a new task needs a title. Nothing was written.`);
      const { reopened, readings } = new LabLevels(s).createTask(nodeKey, a.name, title, a.references, agentLabel);
      if (a.takeover_reason !== undefined) {
        // only the Creator takes a task over, and only as a tick (done=true); the reason is kept in the task's record.
        const creator = hub.registry.creatorOf(a.project), caller = callingSession();
        if (!creator || caller !== creator.session_id) throw new UserError("only the Creator may take a task over (takeover_reason). What to do: ask the Creator through an open question.");
        if (!a.done) throw new UserError("takeover_reason applies to a tick: set done=true with it.");
      }
      const done = s.setItemDone(nodeKey, a.name, a.done, a.takeover_reason);
      // Peer report 2026-11-25 (C5): tasks of different nodes may share a Reading reference, so a generic passage can end up backing many tasks it only stretches to. Warn, never refuse.
      const wide = (a.references ?? []).map((r) => ({ address: r.address, tasks: (s.db.prepare("SELECT COUNT(DISTINCT checklist_item_id) AS n FROM lab_reading WHERE project_id = ? AND address = ?").get(s.projectId, r.address) as { n: number }).n })).filter((x) => x.tasks > WIDE_REFERENCE);
      return { id: s.uuidOf("item", a.name, nodeKey), done, ...(readings.length ? { readings } : {}), ...(wide.length ? { warning: `${wide.map((w) => `${w.address} now backs ${w.tasks} tasks`).join("; ")}: a passage that backs more than ${WIDE_REFERENCE} tasks is usually too generic for some of them. Check that it states what each task needs, or register a closer passage.` } : {}), ...(reopened ? { node_reopened: true, note: `The node was done; adding the task "${a.name}" reopened it (state active) and its progress is now the share of done tasks. Set it done again once every task has passing evidence.` } : {}) };
    },
  );

  tool(
    "open_blocker",
    "Open a blocker on a node: human (waiting for a person), ci, node (waiting for another node) or external.",
    { project, node: id.describe("node id"), kind: z.enum(["human", "ci", "node", "external"]), reason: z.string().min(1).max(1000), blocking_node: id.optional().describe("node id, for kind node") },
    (a, s) => ({ blocker_id: s.openBlocker({ nodeKey: s.keyOfUuid("node", a.node), kind: a.kind, reason: a.reason, blockingNodeKey: a.blocking_node ? s.keyOfUuid("node", a.blocking_node) : undefined }) }),
  );

  tool(
    "remove",
    "Delete a record and everything hanging on it. graph (its nodes, tasks, links go too), node, sheet (its Plan items go too), plan_item (a split part only: its graphs go back to the sheet's default item, which cannot be removed): give the id from search_graph. comment: give the number add_comment returned. attempt: give the `id` log_attempt returned (not its per-node `attempt` number). Decisions left with no work node are deleted as well (the Human deletes other decisions in the Web UI). Edges and tasks are removed with add_edge / upsert_checklist_item (remove=true).",
    { project, kind: z.enum(["graph", "node", "sheet", "plan_item", "comment", "attempt"]), id: z.string().min(1).max(64) },
    (a, s) => {
      const num = () => { const n = Number(a.id); if (!Number.isInteger(n) || n < 1) throw new UserError("comment and attempt ids are the numbers the tools returned"); return n; };
      switch (a.kind) {
        case "graph": return { removed: "graph", ...s.removeGraph(s.keyOfUuid("graph", a.id)) };
        case "node": { const nk = s.keyOfUuid("node", a.id); const gk = s.graphKeyOfNode(nk); return { removed: "node", ...s.removeNode(nk) }; }
        case "sheet": s.removeSheet(s.keyOfUuid("sheet", a.id)); return { removed: "sheet" };
        case "plan_item": s.removePlanItem(s.keyOfUuid("plan", a.id)); return { removed: "plan_item" };
        case "comment": s.removeComment(num()); return { removed: "comment" };
        default: s.removeAttempt(num()); return { removed: "attempt" };
      }
    },
  );

  tool(
    "close_blocker",
    "Close every open blocker of a node (node id). Use it when the thing the node was waiting for is resolved.",
    { project, node: id.describe("node id") },
    (a, s) => ({ closed: s.closeNodeBlockers(s.keyOfUuid("node", a.node)) }),
  );

  tool(
    "log_attempt",
    "Note what you just tried on a work node and what happened, in one or two plain sentences. Call this whenever something new happens.",
    { project, node: id.describe("node id"), text: z.string().min(1).max(1000) },
    (a, s) => s.logAttempt({ nodeKey: s.keyOfUuid("node", a.node), text: a.text }),
  );

  tool(
    "set_optional",
    "Move a work node into the Optional features queue (queued true) or back out (false), with a reason.",
    { project, node: id.describe("node id"), queued: z.boolean(), reason: z.string().min(1).max(2000) },
    (a, s) => { s.setOptional(s.keyOfUuid("node", a.node), a.queued, a.reason); return { ok: true }; },
  );

  tool(
    "add_comment",
    "Add a comment to a node or to a recorded decision (exactly one of node or decision, by id).",
    // `text` is accepted as an alias of `body` (live run 2, finding F8: log_attempt names it `text`, and a Haiku actor sent `text` here and was rejected once).
    { project, node: id.optional(), decision: id.optional(), body: z.string().min(1).max(4000).optional(), text: z.string().min(1).max(4000).optional().describe("alias of body") },
    (a, s) => { const body = a.body ?? a.text; if (!body) throw new UserError("say the comment: body (or text)"); return { comment_id: s.comment({ nodeKey: a.node ? s.keyOfUuid("node", a.node) : undefined, decisionKey: a.decision ? s.keyOfUuid("decision", a.decision) : undefined, body, author: "agent" }) }; },
  );

  tool(
    "upsert_tag",
    "Create or update a system tag used for filtering (a client or a subsystem).",
    { project, name: z.string().regex(/^[a-z0-9_-]{1,64}$/), kind: z.enum(["client", "subsystem", "other"]) },
    (a, s) => ({ tag_id: s.upsertTag(a.name, a.kind) }),
  );

  // every sheet always has one default Plan item that holds its graphs; no tool creates a Plan item, a tool can only SPLIT that default.
  tool(
    "split_sheet_plan",
    "Split the default Plan item of a sheet into parts, or merge it back. Every sheet always has one default item that holds all its graphs, and the sheet's progress is computed from its items, so nothing needs to be created. `parts` is the sheet's WHOLE split: each part has a name, a title, a weight and graphs OF THIS SHEET; no graph is in two parts; graphs in no part stay in the default; a part left out is merged back; an empty list puts everything back in the default. A Plan item never holds graphs of two sheets. All or nothing. Returns the sheet's items.",
    { project, sheet: name.describe("the sheet's name (upsert_sheet)"), parts: z.array(z.object({ name, title: z.string().min(1).max(300), weight: z.number().int().min(1).max(100), graphs: z.array(id).min(1).max(200).describe("graph ids, each on this sheet") })).max(50),
      default_weight: z.number().int().min(1).max(100).optional().describe("the weight of the default item beside the parts; omitted keeps it") },
    (a, s) => {
      s.splitSheetPlan(a.sheet, a.parts.map((p) => ({ key: p.name, title: p.title, weight: p.weight, graphKeys: p.graphs.map((g) => s.keyOfUuid("graph", g)) })), a.default_weight);
      return { plan_items: s.sheetPlan(a.sheet).map((p) => ({ ...p, id: s.uuidOf("plan", p.name), graphs: p.graphs.map((g) => s.uuidOf("graph", g)) })) };
    },
  );

  tool(
    "upsert_prompt",
    "Cache one of the human's prompts (refined) in the page's Prompts panel; the human presses Reply to send it back. Same name updates it.",
    { project, name, title: z.string().min(1).max(200), text: z.string().min(1).max(4000), ordinal: z.number().int().min(0).max(10000).default(0), retired: z.boolean().optional() },
    (a, s) => ({ prompt_id: s.upsertPrompt({ key: a.name, title: a.title, text: a.text, ordinal: a.ordinal, retired: a.retired }) }),
  );
}

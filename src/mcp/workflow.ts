// manage_workflow: the project itself, its Stacks, decisions and sheets. What the human decides (answering a question, pausing, deadlines) is in the Web UI, not here.
import { ALLOWED, MODE_LABEL, START_MODE, getMode, setStartMode, switchMode } from "../store/modes.js";
import { searchDecisionsRanked } from "../store/search-ops.js";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProjectHub } from "../project.js";
import { ALIAS } from "../registry.js";
import { UserError } from "../util/errors.js";
import os from "node:os";
import { SERVER_ROOT } from "../paths.js";
import { liveAgents, scienceSessions } from "../sessions.js";
import { installHooksForSession, runningSessions, uninstallHooksForSessions } from "../store/creator-adopt.js";
import { SERVER_ROOT as HOOKS_ROOT } from "../paths.js";
import { addSystem, listSubscriptions, removeSystem } from "../store/qr-systems.js";
import { callingSession, id, makeTool, name, page, project, roleOf } from "./kit.js";
import { registerExecutionTools } from "./execution.js";
import { registerHumanRefTools } from "./human-ref-tools.js";

const settingsFile = () => process.env.CW_CLAUDE_SETTINGS ?? path.join(os.homedir(), ".claude", "settings.json");
const daemonUrl = () => process.env.CW_DAEMON_URL ?? "http://127.0.0.1:18020";
const patienceMs = () => Number(process.env.CW_INVITE_PATIENCE_MS ?? 30_000);

type Opened = ReturnType<ProjectHub["open"]>["store"];
/** Who is calling: the Creator (the session that ran create_project; also any caller when no Creator is registered, as in older projects), a research peer peer (a session assigned to an Experiment graph), or another Worker session. */
export function callerRole(hub: ProjectHub, alias: string, s: Opened): "creator" | "worker" | "peer" {
  return roleOf(hub.registry.creatorOf(alias), callingSession(), (x) => s.isPeerSession(x));
}

export function registerWorkflowTools(server: McpServer, hub: ProjectHub, agentLabel: string): void {
  const tool = makeTool(server, hub, agentLabel);
  registerExecutionTools(server, hub, agentLabel);
  registerHumanRefTools(server, hub, agentLabel);

  tool(
    "create_project",
    "Create a project database at db_path (its folder must exist), register it under an alias and show it in the Web UI. The alias is the name every other tool takes as `project`. Refuses if the database exists or the alias is taken. The calling Claude Code session becomes the project's Creator (its exact session id, found from the process tree): the Web UI's Code attempts follow what the Creator delegates, and the alert system reports to it.",
    { name: z.string().min(1).max(200), alias: z.string().max(64).regex(ALIAS, "lowercase words joined by - or _, e.g. my-project").describe("the project's short name"), db_path: z.string().describe("absolute path of the new database file") },
    async (a) => {
      if (!path.isAbsolute(a.db_path)) throw new UserError("db_path must be an absolute path");
      const session = callingSession();
      // The Creator's name is recorded with its id: a member that messages the Creator by name is refused without it, and the Stacks cannot hide the Creator. The daemon's live list gives the name;
      // without the daemon the project is still created (the answer says the name is missing).
      const agents = session ? await liveAgents().catch(() => null) : null;
      const raw = agents?.find((x) => x.id === session)?.name;
      const name = raw ? raw.replace(/ \(\d+\)$/, "").replace(/[<>\u0000-\u001f]/g, " ").trim().slice(0, 100) : "";
      const opened = hub.register({ name: a.name, alias: a.alias, dir: path.dirname(a.db_path), db: a.db_path, creator: session ? { session_id: session, ...(name ? { name } : {}) } : undefined });
      // The Creator's session is the project's push target from the moment it is created.
      if (session) opened.store.bindAgentSession(session);
      setStartMode(opened.store);   // a new project starts in Build-plan craft
      // The Creator's hooks (Round 6 Q4): installed into its own folder at creation, with a backup; a restart loads them. Never fails the creation.
      const hooks = session && process.env.CW_NO_HOOK_INSTALL !== "1" ? installHooksForSession(session, a.alias, HOOKS_ROOT, () => runningSessions()) : null;
      return session
        ? { hooks: hooks ?? undefined, restart_needed: hooks?.restart_needed ?? false, project: a.alias, database: a.db_path, mode: `${MODE_LABEL[START_MODE]}: the human crafts the Build plan first; plan and research tools work, execution tools wait until the human switches the mode`, creator: name ? `this session (${name}; exact id recorded)` : "this session (exact id recorded; its name could not be read from the daemon, so messages to the Creator by name will be refused until a name is set)" }
        : { project: a.alias, database: a.db_path, creator: null, warning: "the calling session could not be found, so the project has no Creator; adopt one in the Web UI" };
    },
  );

  tool(
    "delete_project",
    "Delete a project. Only its Creator (the session that ran create_project) may, and confirm_alias must repeat the alias. A consistent copy of the database is kept in deleted-projects/ beside the registry first, so the delete can be undone by hand; then the registry entry, the rule-file entry (Creator, members, allow rules), the git-gate branches and the subscriptions to systems of refs go, and the database files are removed. A folder shared with the registry or another project is never touched. Every later call naming the project is refused as unknown.",
    { project, confirm_alias: z.string().min(1).max(64).describe("the project's alias again, to confirm") },
    (a) => {
      if (a.confirm_alias !== a.project) throw new UserError(`confirm_alias must repeat the alias "${a.project}"`);
      const creator = hub.registry.creatorOf(a.project), session = callingSession();
      if (!creator || !session || creator.session_id !== session) throw new UserError("only the Creator of the project, the session that ran create_project, may delete it");
      const e = hub.registry.get(a.project);
      const sessions = [creator.session_id, ...(hub.comm.forProject(e.id)?.members ?? []).map((m) => m.session_id).filter((x): x is string => !!x)];
      const out = hub.deleteProject(a.project);
      // The hooks create_project (and delegation) installed for this alias go too, and in the same folders the stale ones of any alias no longer registered (an earlier delete left them).
      // Done after the delete, so a refused delete never touches a settings file. Installing hooks for new projects is unchanged.
      const hooks = process.env.CW_NO_HOOK_INSTALL === "1" ? [] : uninstallHooksForSessions(sessions, (al) => al === out.alias || !hub.registry.list().some((p) => p.alias === al), () => runningSessions());
      return { deleted: true, ...out, hooks_removed: hooks };
    },
  );

  tool(
    "add_system_of_refs",
    "Subscribe this project to a system of refs (a quick-read folder: `qr`, `refs.sqlite`, `reads.sqlite`). file_path_to_qr_refs is that folder, its `qr` script, or `refs.sqlite` (an absolute path); it must already be initialised and its `qr doc list` must run. The subscription is one small file in the fixed global folder ~/.claude/qr-subscriptions (never in the project database): from then on every touch of that qr (a read, a verify, a list) is pushed by qr itself to this project's database, and the Web UI updates through the same write when it is open. Several projects may subscribe to one system, and one project to several. A read is recorded only in a project it belongs to (a coder it delegated to, or a member session). The same system resolves this project's code sections and reference quotes, so no qr path is built into the server. Calling it again changes nothing. Until a project has subscribed, a qr with an observe.json beside it keeps reporting through that file.",
    { project, file_path_to_qr_refs: z.string().min(1).max(1000).describe("absolute path of the quick-read folder, its qr script, or its refs.sqlite") },
    (a) => {
      const e = hub.registry.list().find((x) => x.alias === a.project);
      if (!e) throw new UserError(`no registered project "${a.project}"`);
      const r = addSystem({ alias: e.alias, id: e.id }, a.file_path_to_qr_refs);
      return { project: e.alias, system: r.qr_dir, qr: r.qr_bin, subscription: r.file, created: r.created, indexed: r.indexed, pushes_to: r.url, subscribers_of_this_system: listSubscriptions().filter((x) => x.qr_dir === r.qr_dir).map((x) => x.project) };
    },
  );

  tool(
    "remove_system_of_refs",
    "End this project's subscription to a system of refs (the same path forms as add_system_of_refs; a folder that no longer exists is found by the path it was subscribed under). The reads already recorded stay. The system itself and other projects' subscriptions are never touched. Returns removed: false when there was no subscription.",
    { project, file_path_to_qr_refs: z.string().min(1).max(1000) },
    (a) => {
      const e = hub.registry.list().find((x) => x.alias === a.project);
      if (!e) throw new UserError(`no registered project "${a.project}"`);
      return { project: e.alias, removed: removeSystem({ id: e.id }, a.file_path_to_qr_refs) };
    },
  );

  tool(
    "record_decision",
    "Record or change a decision. New: give name, text, why and the work nodes it affects (node ids). Change: give id plus a new text/why and the reason. Open: open=true with 2 to 8 options asks a short question (no cap on open questions). `to` says who responds: the human (default, answers in the Web UI, see get_human_decisions) or the Creator (answers with answer_agent_question). The Creator may ask either; a Worker session or a research peer peer may only ask the Creator. `gap` is an optional reference: kind reading (missing Reading references, even if a few exist) or test_report, and the Work node it is about; an Original-idea graph raises no gap. Returns the decision's id.",
    {
      project, id: id.optional().describe("the decision to change; leave out to record a new one"),
      name: name.optional().describe("name of a new decision"),
      text: z.string().min(1).max(1000).describe("the decision, or the question when open=true"),
      why: z.string().max(2000).default("").describe("why (required for a recorded decision)"),
      nodes: z.array(id).default([]).describe("node ids the decision affects (new recorded decisions need at least one)"),
      reason: z.string().max(2000).optional().describe("why it changes (required with id)"),
      open: z.boolean().default(false).describe("true: ask the human; options are then required"),
      options: z.array(z.object({ label: z.string().min(1).max(200), description: z.string().max(1000).default("") })).min(2).max(8).optional(),
      multi_select: z.boolean().default(false), allow_other: z.boolean().default(true), recommended: z.string().optional().describe("label of the recommended option"),
      to: z.enum(["human", "creator"]).default("human").describe("who responds to an open question"),
      gap: z.object({ kind: z.enum(["reading", "test_report"]), node: id.optional().describe("the Work node the gap is about"), note: z.string().max(500).default("") }).optional().describe("optional gap this question is about"),
    },
    (a, s) => {
      if (a.open) {
        if (a.id) throw new UserError("an open question cannot be changed; the human answers it. Ask a new one");
        if (!a.name || !a.options) throw new UserError("an open decision needs a name and options");
        const askedBy = callerRole(hub, a.project, s);
        s.openDecision({ key: a.name, question: a.text, options: a.options, multiSelect: a.multi_select, allowOther: a.allow_other, recommendedLabel: a.recommended, responder: a.to, askedBy,
          gap: a.gap ? { kind: a.gap.kind, nodeKey: a.gap.node ? s.keyOfUuid("node", a.gap.node) : undefined, note: a.gap.note } : undefined });
        return { id: s.uuidOf("open_decision", a.name), open: true };
      }
      if (!a.why.trim()) throw new UserError("a recorded decision needs why");
      if (a.id) {
        if (!a.reason) throw new UserError("changing a decision needs reason");
        const key = s.keyOfUuid("decision", a.id);
        s.changeDecision({ key, text: a.text, why: a.why, reason: a.reason, nodeKeys: a.nodes.length ? a.nodes.map((n) => s.keyOfUuid("node", n)) : undefined });
        return { id: s.uuidOf("decision", key), changed: true };
      }
      if (!a.name) throw new UserError("a new decision needs a name");
      s.makeDecision({ key: a.name, text: a.text, why: a.why, nodeKeys: a.nodes.map((n) => s.keyOfUuid("node", n)) });
      return { id: s.uuidOf("decision", a.name) };
    },
  );

  tool(
    "search_decisions",
    "Find decisions and questions by name, text or reason. No key_word lists them all, newest first, 20 per page. Every result carries the id that other tools take.",
    { project, key_word: z.string().max(200).optional(), page },
    async (a, s) => searchDecisionsRanked(s, a.key_word, a.page),
  );

  tool(
    "link_decisions",
    "Record that one decision implies another (both are recorded decisions, by id). A straight chain holds at most 4 decisions; loops are refused.",
    { project, from: id, to: id },
    (a, s) => { s.linkDecisions({ fromKey: s.keyOfUuid("decision", a.from), toKey: s.keyOfUuid("decision", a.to) }); return { linked: true }; },
  );

  tool(
    "get_human_decisions",
    "The questions the human has not answered yet (open) and the ones they answered (settled, with the options they chose). Read it to learn what to do next.",
    { project },
    (_a, s) => s.humanDecisions(),
  );

  tool(
    "get_mode",
    "The project's mode: build_plan (Build-plan craft: the human halted everything), research (only reading, research and page notes) or execution (everything). It also says when and by whom it was last switched and what each mode allows. Read it when a tool is refused.",
    { project },
    (_a, s) => ({ ...getMode(s), label: MODE_LABEL[getMode(s).mode], allowed_classes: ALLOWED[getMode(s).mode], note: "No row means execution." }),
  );

  tool(
    "switch_mode",
    "Creator only. Alternate the project between research and execution, with a reason of at least 15 characters (what the current mode finished, what the next one starts). You can never switch to build_plan: only the human does, and that halts everything. The human may also overrule you in the Web UI.",
    { project, mode: z.enum(["research", "execution"]), reason: z.string().min(15).max(1000) },
    (a, s) => {
      if (callerRole(hub, a.project, s) !== "creator") throw new UserError("only the Creator switches the mode; ask the Creator through an open question");
      return switchMode(s, a.mode, "creator", a.reason);
    },
  );

  tool(
    "get_agent_open_questions",
    "The open questions addressed to the Creator that nobody answered yet (they use the same format as the human's questions: options, an optional recommended one, an optional gap). Answer each with answer_agent_question. The human can take one over with Hand over to human; it then leaves this list.",
    { project },
    (_a, s) => ({ questions: s.agentOpenQuestions() }),
  );

  tool(
    "answer_agent_question",
    "Answer an open question addressed to the Creator (Creator only). Pick option labels (one unless the question is multi-select) or write an Other answer when the question allows it. A question addressed to the human cannot be answered here.",
    { project, id, options: z.array(z.string().min(1).max(200)).max(8).default([]).describe("the labels you pick"), other: z.string().min(1).max(2000).optional(), comment: z.string().max(2000).default("") },
    (a, s) => {
      if (callerRole(hub, a.project, s) !== "creator") throw new UserError("only the Creator answers a question addressed to the Creator");
      const key = s.keyOfUuid("open_decision", a.id);
      s.replyOpenDecision({ key, optionLabels: a.options, otherText: a.other, comment: a.comment, answeredBy: "creator" });
      return { answered: true };
    },
  );

  tool(
    "upsert_sheet",
    "Create or update a sheet: a tab on the right edge of the diagram that shows only its graphs; the top percent shows the selected sheet's progress. Add or remove graphs one by one (graph ids); a sheet with no graphs shows every graph. Returns the sheet's id.",
    { project, name, title: z.string().min(1).max(60), ordinal: z.number().int().min(0).max(10000).optional(), add_graphs: z.array(id).max(200).default([]), remove_graphs: z.array(id).max(200).default([]) },
    (a, s) => {
      s.upsertSheet({ key: a.name, title: a.title, ordinal: a.ordinal, addGraphs: a.add_graphs.map((g) => s.keyOfUuid("graph", g)), removeGraphs: a.remove_graphs.map((g) => s.keyOfUuid("graph", g)) });
      return { id: s.uuidOf("sheet", a.name) };
    },
  );
}

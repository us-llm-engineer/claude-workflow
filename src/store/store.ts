// Write layer for one project database. Every public method runs in one transaction. Human actions
// append a single-line JSON event to <project-dir>/inbox.jsonl only after the transaction commits.
import { withLayeredProof } from "./graph-shape.js";
import { getMode, switchMode } from "./modes.js";
import { assertGrowth, deriveLoops, gateTick, loadGraph, newLoopNeeded, refuseAsUser, budgetOf } from "../lab/three-level.js";
import { Attempts } from "./attempts.js";
import { holderOf } from "./reading-attempts.js";
import { expireReads } from "./node-reads.js";
import { Observability } from "./observability.js";
import { Passes } from "./passes.js";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/database.js";
import { EventEmitter } from "node:events";
import { fromSqlite, UserError } from "../util/errors.js";
import { purgeRows } from "../db/purge.js";
import { isGitRepo } from "../git/git.js";

export type Author = "agent" | "human";
export type NodeState = "pending" | "active" | "blocked" | "paused" | "done";
export type EvidenceKind = "ci_job" | "commit" | "test" | "document" | "other";
export type BlockerKind = "human" | "ci" | "node" | "external";
export type ImprovementKind = "correction" | "refinement" | "supersession";
export interface Improvement {
  kind: ImprovementKind;
  reason: string;
}
export type NodeControlKind = "node_pause" | "node_resume" | "node_block" | "node_unblock";

export interface InboxEvent {
  id: number;
  kind: "pause" | "resume" | "reject" | "reply" | "deadline" | "nudge" | "log_deleted" | "prompt" | NodeControlKind;
  project: string;
  subject: string;
  comment: string;
  detail: Record<string, unknown>;
  created_at: string;
}

const ISO = () => new Date().toISOString();

// An attempt log stays short enough to read at a glance. Past either limit the next note opens a new attempt.
export const ATTEMPT_MAX_CHARS = 1200;
export const ATTEMPT_MAX_ENTRIES = 12;
export const ATTEMPT_NOTE_MAX_CHARS = 1000;

// Tells the channel sender, in the same process, that a message is waiting.
export const channelSignal = new EventEmitter();

const CHANNEL_VERB: Record<string, string> = {
  pause: "paused", resume: "resumed", reject: "rejected", reply: "answered", deadline: "set",
  nudge: "asked to complete faster:", node_pause: "paused", node_resume: "resumed", node_block: "blocked", node_unblock: "unblocked", comment: "commented on",
};
const SEARCH_KINDS = ["node", "decision", "comment"] as const;

/** Failed pushes after which a message is dead-lettered (migration 097): a poison message never holds back the ones behind it. */
export const DEAD_LETTER_AFTER = 30;
/** ...and only after the message has waited this long (live run 12: 30 quick retries killed an order in 6 seconds, which a short outage would do too). */
export const DEAD_LETTER_MIN_MINUTES = 10;
/** A gate is one Rule configuration of an edge: a rule, when it is checked (`live` while the target is built, `post_live` after it is live) and the tasks of the TARGET node it is routed to.
 *  The edge blocks exactly those tasks until the gate passes, so a gate with no task, or an edge with no gate, would constrain nothing and is refused. */
/** The task a node gets when an edge the system writes points into it and it has none. */
export const PLACEHOLDER_TASK = "define-tasks";
export const PLACEHOLDER_TITLE = "TO DEFINE: the atomic tasks this node needs (a placeholder, so every edge into the node can be routed)";
export interface Gate { rule: string; phase?: "live" | "post_live"; tasks: string[]; /** the Code Diff splits of the edge's SOURCE node this gate takes as input */ splits?: { diff: string; split: string }[] }
/** How the edges of a new or changed node get their gates. `routes` is keyed "from>to" and holds the gates of that edge; an edge with no entry has no gate.
 *  `makeTasks` creates the new node's own tasks before its edges are written; `tasks` is the same list as data, for the growth queue. */
export interface Routing { routes?: Record<string, Gate[]>; makeTasks?: () => void; tasks?: { name: string; title: string; references?: { address: string; title: string }[] }[] }

export class Store {
  readonly projectId: number;
  readonly uuid: string;
  readonly inboxFile: string;

  constructor(readonly db: Db, readonly dir: string) {
    const row = db.prepare("SELECT id, uuid FROM project LIMIT 1").get() as { id: number; uuid: string } | undefined;
    if (!row) throw new UserError("this database has no project row yet; register the project first");
    this.projectId = row.id;
    this.uuid = row.uuid;
    this.inboxFile = path.join(dir, "inbox.jsonl");
  }

  /** The name agents use for this project. */
  alias(): string { return (this.db.prepare("SELECT slug FROM project WHERE id = ?").get(this.projectId) as { slug: string }).slug; }
  title(): string { return (this.db.prepare("SELECT title FROM project WHERE id = ?").get(this.projectId) as { title: string }).title; }



  /** Code attempts: the Creator's delegations compared with what each Receiver touched. */
  get attempts(): Attempts { return new Attempts(this.db, this.projectId); }

  // ---------- helpers ----------

  private run<T>(fn: () => T): T {
    try {
      return this.db.transaction(fn)();
    } catch (err) {
      fromSqlite(err);
    }
  }

  private id(sql: string, ...params: unknown[]): number | undefined {
    const row = this.db.prepare(sql).get(...params) as { id: number } | undefined;
    return row?.id;
  }

  private need(sql: string, what: string, ...params: unknown[]): number {
    const id = this.id(sql, ...params);
    if (id === undefined) throw new UserError(`${what} not found in project ${this.alias()}`);
    return id;
  }

  /** Set only by the loop migration (src/store/loop-migrate.ts): an edge may then open a loop that has no row yet; the migration writes the rows (drafted descriptions) when it is done with the graph. */
  allowNewLoops = false;

  graphId(key: string): number {
    return this.need("SELECT id FROM work_graph WHERE project_id = ? AND key = ?", `work graph "${key}"`, this.projectId, key);
  }

  private nodeId(key: string): number {
    return this.need("SELECT id FROM work_node WHERE project_id = ? AND key = ?", `work node "${key}"`, this.projectId, key);
  }

  private decisionHead(key: string): number {
    return this.need(
      // the head is the latest row of the key that nothing improves yet (a corrected row can be corrected again)
      `SELECT d.id FROM decision d WHERE d.project_id = ? AND d.key = ?
         AND NOT EXISTS (SELECT 1 FROM decision n WHERE n.improves_id = d.id) ORDER BY d.id DESC LIMIT 1`,
      `decision "${key}"`,
      this.projectId,
      key,
    );
  }

  private notify(kind: string, message: string, refs: Record<string, number | undefined> = {}): void {
    this.db
      .prepare(
        `INSERT INTO notification (project_id, kind, message, node_id, decision_id, blocker_id, open_decision_id,
           deadline_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.projectId,
        kind,
        message,
        refs.nodeId ?? null,
        refs.decisionId ?? null,
        refs.blockerId ?? null,
        refs.openDecisionId ?? null,
        refs.deadlineId ?? null,
      );
  }

  private index(kind: (typeof SEARCH_KINDS)[number], refId: number | bigint, body: string): void {
    this.db.prepare("DELETE FROM search_index WHERE kind = ? AND ref_id = ?").run(kind, String(refId));
    this.db.prepare("INSERT INTO search_index (kind, ref_id, body) VALUES (?, ?, ?)").run(kind, String(refId), body);
  }

  private improvement(imp?: Improvement): { kind: string | null; reason: string | null } {
    return imp ? { kind: imp.kind, reason: imp.reason } : { kind: null, reason: null };
  }

  // Appends the inbox line. Called after the transaction commits, so a reader never sees an uncommitted event.
  private inbox(event: InboxEvent, channelExtra: Record<string, unknown> = {}): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.inboxFile, JSON.stringify(event) + "\n");
    this.queueChannelMessage(event.kind, event.subject, event.comment, { ...event.detail, ...channelExtra }, event.id);
  }

  // ---------- development channel: human changes pushed to the agent's session ----------

  private queueChannelMessage(kind: string, subject: string, comment: string, detail: Record<string, unknown>, actionId: number | null): void {
    const facts = Object.entries(detail).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(" > ") : String(v)}`);
    const content = [
      `Web UI, project ${this.alias()}: the human ${CHANNEL_VERB[kind] ?? kind} ${subject}.`,
      ...facts,
      ...(comment.trim() ? [`Comment: ${comment.trim()}`] : []),
    ].join("\n");
    this.db
      .prepare("INSERT INTO channel_outbox (project_id, kind, subject, action_id, content) VALUES (?, ?, ?, ?, ?)")
      .run(this.projectId, kind, subject, actionId, content);
    channelSignal.emit("queued");
  }

  bindAgentSession(sessionId: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_session (project_id, session_id, bound_at) VALUES (?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET session_id = excluded.session_id, bound_at = excluded.bound_at
         WHERE agent_session.session_id <> excluded.session_id`,
      )
      .run(this.projectId, sessionId, ISO());
  }

  boundAgentSession(): string | null {
    const row = this.db.prepare("SELECT session_id FROM agent_session WHERE project_id = ?").get(this.projectId) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  }

  waitingChannelMessages(): { id: number; kind: string; subject: string; action_id: number | null; content: string; target_session: string | null }[] {
    return this.db
      .prepare("SELECT id, kind, subject, action_id, content, target_session FROM channel_outbox WHERE project_id = ? AND delivered_at IS NULL AND dead_at IS NULL ORDER BY id")
      .all(this.projectId) as { id: number; kind: string; subject: string; action_id: number | null; content: string; target_session: string | null }[];
  }

  /** Queue a message for ONE session (a Work order for the Worker that holds it). Same outbox, same delivery, same retries; the sender routes it by target_session. */
  queueTargetedMessage(kind: string, subject: string, content: string, targetSession: string): void {
    this.db.prepare("INSERT INTO channel_outbox (project_id, kind, subject, action_id, content, target_session) VALUES (?, ?, ?, NULL, ?, ?)").run(this.projectId, kind, subject, content, targetSession);
    channelSignal.emit("queued");
  }

  /** The message reached the agent, so the human action behind it counts as read (there is no acknowledge tool any more). */
  /** The message reached the agent, so the human action behind it counts as read (there is no acknowledge tool any more). */
  markChannelDelivered(id: number): void {
    this.db.prepare("UPDATE channel_outbox SET delivered_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(ISO(), id);
    this.db.prepare("UPDATE human_action SET acked_at = ? WHERE acked_at IS NULL AND id = (SELECT action_id FROM channel_outbox WHERE id = ?)").run(ISO(), id);
    this.db.prepare("UPDATE human_action SET acked_at = ? WHERE acked_at IS NULL AND id = (SELECT action_id FROM channel_outbox WHERE id = ?)").run(ISO(), id);
  }

  // A repeat of the same failure is not written again, so waiting for an absent agent does not churn the database.
  noteChannelFailure(id: number, reason: string): void {
    this.db.prepare("UPDATE channel_outbox SET attempts = attempts + CASE WHEN last_error IS NOT ? THEN 1 ELSE 0 END, last_error = ?, failures = failures + 1, dead_at = CASE WHEN failures + 1 >= ? AND created_at <= ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE dead_at END WHERE id = ? AND delivered_at IS NULL AND dead_at IS NULL").run(reason, reason, DEAD_LETTER_AFTER, new Date(Date.now() - DEAD_LETTER_MIN_MINUTES * 60_000).toISOString().replace("T", "T"), id);
  }

  // ---------- project setup ----------

  upsertTag(name: string, kind: "client" | "subsystem" | "other"): number {
    return this.run(() => {
      this.db
        .prepare(
          `INSERT INTO system_tag (project_id, name, kind) VALUES (?, ?, ?)
           ON CONFLICT (project_id, name) DO UPDATE SET kind = excluded.kind`,
        )
        .run(this.projectId, name, kind);
      return this.need("SELECT id FROM system_tag WHERE project_id = ? AND name = ?", `tag "${name}"`, this.projectId, name);
    });
  }

  async registerRepo(name: string, repoPath: string): Promise<number> {
    if (!(await isGitRepo(repoPath))) throw new UserError(`${repoPath} is not a git repository`);
    return this.run(() => {
      this.db.prepare("INSERT INTO repo (project_id, name, path) VALUES (?, ?, ?)").run(this.projectId, name, repoPath);
      return this.need("SELECT id FROM repo WHERE project_id = ? AND name = ?", `repo "${name}"`, this.projectId, name);
    });
  }

  // Leaving the description out keeps the one already stored.
  upsertGraph(key: string, title: string, description?: string): number {
    return this.run(() => {
      this.db
        .prepare(
          `INSERT INTO work_graph (project_id, key, title, description) VALUES (?, ?, ?, COALESCE(?, ''))
           ON CONFLICT (project_id, key) DO UPDATE SET title = excluded.title, description = COALESCE(?, description)`,
        )
        .run(this.projectId, key, title, description ?? null, description ?? null);
      return this.graphId(key);
    });
  }

  upsertPlanItem(input: { key: string; title: string; weight: number; ordinal: number; graphKeys: string[] }): number {
    return this.run(() => {
      this.db
        .prepare(
          `INSERT INTO plan_item (project_id, key, title, weight, ordinal) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (project_id, key) DO UPDATE SET title = excluded.title, weight = excluded.weight, ordinal = excluded.ordinal`,
        )
        .run(this.projectId, input.key, input.title, input.weight, input.ordinal);
      const planId = this.need("SELECT id FROM plan_item WHERE project_id = ? AND key = ?", `plan item "${input.key}"`, this.projectId, input.key);
      this.db.prepare("DELETE FROM plan_item_graph WHERE plan_item_id = ?").run(planId);
      for (const g of input.graphKeys) {
        const on = this.db.prepare("SELECT s.key AS k FROM sheet_graph sg JOIN sheet s ON s.id = sg.sheet_id WHERE sg.work_graph_id = ?").get(this.graphId(g)) as { k: string } | undefined;
        if (on) throw new UserError(`graph "${g}" is on the sheet "${on.k}": the Plan items of a sheet's graphs are the sheet's own (its default item, split with split_sheet_plan). Nothing was changed.`);
        this.db
          .prepare("INSERT INTO plan_item_graph (plan_item_id, work_graph_id, project_id) VALUES (?, ?, ?)")
          .run(planId, this.graphId(g), this.projectId);
      }
      return planId;
    });
  }

  /** Split a sheet's default Plan item. `parts` is the sheet's WHOLE split: each part names graphs of this sheet, a graph is in
   *  one part only, graphs in no part stay in the default, and a part left out of the list is merged back. No part: everything is in the default again. All or nothing. */
  splitSheetPlan(sheetKey: string, parts: { key: string; title: string; weight: number; graphKeys: string[] }[], defaultWeight?: number): void {
    this.run(() => {
      const sheet = this.need("SELECT id FROM sheet WHERE project_id = ? AND key = ?", `sheet "${sheetKey}"`, this.projectId, sheetKey);
      const dflt = this.db.prepare("SELECT id, key, ordinal FROM plan_item WHERE sheet_id = ? AND is_default = 1").get(sheet) as { id: number; key: string; ordinal: number };
      const onSheet = new Map((this.db.prepare("SELECT g.key, g.id FROM sheet_graph sg JOIN work_graph g ON g.id = sg.work_graph_id WHERE sg.sheet_id = ?").all(sheet) as { key: string; id: number }[]).map((r) => [r.key, r.id]));
      const keys = new Set<string>(), taken = new Map<string, string>();
      for (const p of parts) {
        if (keys.has(p.key)) throw new UserError(`two parts are named "${p.key}". Nothing was changed.`);
        keys.add(p.key);
        if (p.key === dflt.key) throw new UserError(`"${p.key}" is the sheet's default item; a part needs another name. Nothing was changed.`);
        if (this.db.prepare("SELECT 1 FROM plan_item WHERE project_id = ? AND key = ? AND sheet_id IS NOT ?").get(this.projectId, p.key, sheet)) throw new UserError(`the name "${p.key}" belongs to a Plan item outside this sheet. Nothing was changed.`);
        if (!p.graphKeys.length) throw new UserError(`the part "${p.key}" names no graph. Nothing was changed.`);
        for (const g of p.graphKeys) {
          if (!onSheet.has(g)) throw new UserError(`graph "${g}" is not on the sheet "${sheetKey}": a Plan item never holds graphs of another sheet. Nothing was changed.`);
          if (taken.has(g)) throw new UserError(`graph "${g}" is in both "${taken.get(g)}" and "${p.key}": the parts must not share a graph. Nothing was changed.`);
          taken.set(g, p.key);
        }
      }
      const old = this.db.prepare("SELECT id, key FROM plan_item WHERE sheet_id = ? AND is_default = 0").all(sheet) as { id: number; key: string }[];
      this.db.prepare("DELETE FROM plan_item_graph WHERE plan_item_id IN (SELECT id FROM plan_item WHERE sheet_id = ?)").run(sheet);
      const gone = old.filter((o) => !keys.has(o.key)).map((o) => o.id);
      if (gone.length) this.purging(() => this.purge("plan_item", gone));
      const link = this.db.prepare("INSERT INTO plan_item_graph (plan_item_id, work_graph_id, project_id) VALUES (?, ?, ?)");
      parts.forEach((p, i) => {
        const found = old.find((o) => o.key === p.key);
        const id = found ? (this.db.prepare("UPDATE plan_item SET title = ?, weight = ?, ordinal = ? WHERE id = ?").run(p.title, p.weight, dflt.ordinal + 1 + i, found.id), found.id)
          : Number(this.db.prepare("INSERT INTO plan_item (project_id, key, title, weight, ordinal, sheet_id) VALUES (?, ?, ?, ?, ?, ?)").run(this.projectId, p.key, p.title, p.weight, dflt.ordinal + 1 + i, sheet).lastInsertRowid);
        for (const g of p.graphKeys) link.run(id, onSheet.get(g)!, this.projectId);
      });
      for (const [g, id] of onSheet) if (!taken.has(g)) link.run(dflt.id, id, this.projectId);
      if (defaultWeight !== undefined) this.db.prepare("UPDATE plan_item SET weight = ? WHERE id = ?").run(defaultWeight, dflt.id);
      this.notify("priority_set", `Plan of sheet ${sheetKey} split into ${parts.length + 1} item(s)`);
    });
  }

  /** The Plan items of a sheet: the default first, then the split parts, each with its graph keys. */
  sheetPlan(sheetKey: string): { name: string; title: string; weight: number; default: boolean; graphs: string[] }[] {
    const sheet = this.need("SELECT id FROM sheet WHERE project_id = ? AND key = ?", `sheet "${sheetKey}"`, this.projectId, sheetKey);
    return (this.db.prepare("SELECT id, key, title, weight, is_default FROM plan_item WHERE sheet_id = ? ORDER BY is_default DESC, ordinal, id").all(sheet) as { id: number; key: string; title: string; weight: number; is_default: number }[])
      .map((p) => ({ name: p.key, title: p.title, weight: p.weight, default: p.is_default === 1, graphs: (this.db.prepare("SELECT g.key FROM plan_item_graph pg JOIN work_graph g ON g.id = pg.work_graph_id WHERE pg.plan_item_id = ? ORDER BY g.id").all(p.id) as { key: string }[]).map((r) => r.key) }));
  }

  nodeExists(key: string): boolean { return !!this.db.prepare("SELECT 1 FROM work_node WHERE project_id = ? AND key = ?").get(this.projectId, key); }
  graphKeyOfNode(nodeKey: string): string | null { return (this.db.prepare("SELECT g.key AS k FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.project_id = ? AND n.key = ?").get(this.projectId, nodeKey) as { k: string } | undefined)?.k ?? null; }

  /** A node together with the edges that attach it (after: nodes it follows; before: nodes that follow it). A layered graph takes a NEW node only this way (the database refuses an isolated one); the shape is proven before the transaction ends. */
  upsertNodeWithEdges(input: Parameters<Store["upsertNode"]>[0], after: string[] = [], before: string[] = [], by = "creator", routing?: Routing): number {
    const graphId = this.graphId(input.graphKey);
    if (!this.nodeExists(input.key)) {
      // a NEW node arrives with its edges in EVERY graph (it was enforced only in layered graphs), so no isolated node can be made; the first node of an empty graph is the one exception
      const have = (this.db.prepare("SELECT COUNT(*) AS n FROM work_node WHERE graph_id = ?").get(graphId) as { n: number }).n;
      if (have > 0 && after.length + before.length === 0) throw new UserError(`a new node needs a non-empty "after" or "before": "${input.key}" would stand alone in graph "${input.graphKey}". Name the existing nodes it follows (after) or precedes (before). Nothing was changed.`);
    }
    return withLayeredProof(this, graphId, `adding node "${input.key}"`, () => this.db.transaction(() => {
      const id = this.upsertNode(input);
      routing?.makeTasks?.();   // the new node's own tasks come first: the edges into it are routed to them
      for (const a of after) this.addEdge(input.graphKey, a, input.key, undefined, routing?.routes?.[`${a}>${input.key}`]);
      for (const b of before) this.addEdge(input.graphKey, input.key, b, undefined, routing?.routes?.[`${input.key}>${b}`]);
      return id;
    })());
  }

  /** Writes every node's loop from its layer (balanced bands): loops are derived, never set by hand. */
  deriveLoops(graphId: number): void { deriveLoops(this.db, this.projectId, graphId); }
  /**: the layers one loop may span in this project (a database setting; 4 unless set lower). */
  loopLayerCap(): number { return (this.db.prepare("SELECT loop_layer_cap AS c FROM project WHERE id = ?").get(this.projectId) as { c: number } | undefined)?.c ?? 4; }

  upsertNode(input: {
    graphKey: string;
    key: string;
    title: string;
    /** Omitted (undefined) on an existing node keeps the stored value; an explicit "" or [] clears it. */
    description?: string;
    /** Omitted on an existing node keeps its stored state; a new node with no state starts pending. */
    state?: NodeState;
    tags?: string[];
    /** Recovery: out-of-plan progress. Omitted keeps the stored flag. Turning it on drops the node's outgoing targets (a target starts from a recovery node) and turning it off drops its incoming ones. */
    recovery?: boolean;
  }): number {
    const graphId = this.graphId(input.graphKey);
    return this.run(() => {
      const existing = this.db
        .prepare("SELECT id, graph_id, state, description, recovery FROM work_node WHERE project_id = ? AND key = ?")
        .get(this.projectId, input.key) as { id: number; graph_id: number; state: NodeState; description: string; recovery: number } | undefined;
      const description = input.description ?? existing?.description ?? "";
      const state: NodeState = input.state ?? existing?.state ?? "pending";
      const recovery = input.recovery !== undefined ? (input.recovery ? 1 : 0) : (existing?.recovery ?? 0);
      const tags: string[] = input.tags ?? (existing ? (this.db
        .prepare("SELECT st.name AS name FROM node_tag nt JOIN system_tag st ON st.id = nt.system_tag_id WHERE nt.node_id = ? ORDER BY st.name")
        .all(existing.id) as { name: string }[]).map((r) => r.name) : []);
      let nodeId: number;
      if (existing) {
        if (existing.graph_id !== graphId) throw new UserError(`node "${input.key}" already belongs to another graph`);
        // A human hold wins: the agent may edit the text but cannot move the node until the human releases it.
        const hold = this.db
          .prepare("SELECT kind, to_state FROM node_control_event WHERE node_id = ? ORDER BY id DESC LIMIT 1")
          .get(existing.id) as { kind: string; to_state: string } | undefined;
        if (hold && (hold.kind === "paused" || hold.kind === "blocked") && hold.to_state === existing.state && state !== existing.state) {
          throw new UserError(`node "${input.key}" was ${hold.kind} by the human; it stays ${existing.state} until the human releases it`);
        }
        this.db
          .prepare("UPDATE work_node SET title = ?, description = ?, state = ?, recovery = ? WHERE id = ?")
          .run(input.title, description, state, recovery, existing.id);
        nodeId = existing.id;
        if (recovery !== existing.recovery) {
          // A target always runs from a recovery node into a build-plan node: the links the new label makes invalid go.
          if (recovery === 0) this.db.prepare("DELETE FROM node_target WHERE from_node_id = ?").run(nodeId);
          else this.db.prepare("DELETE FROM node_target WHERE to_node_id = ?").run(nodeId);
        }
      } else {
        const info = this.db
          .prepare(
            "INSERT INTO work_node (project_id, graph_id, key, title, description, state, recovery) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(this.projectId, graphId, input.key, input.title, description, state, recovery);
        nodeId = Number(info.lastInsertRowid);
      }
      if (input.tags !== undefined || !existing) this.db.prepare("DELETE FROM node_tag WHERE node_id = ?").run(nodeId);
      for (const t of input.tags !== undefined || !existing ? tags : []) {
        const tagId = this.need("SELECT id FROM system_tag WHERE project_id = ? AND name = ?", `tag "${t}"`, this.projectId, t);
        this.db.prepare("INSERT INTO node_tag (node_id, system_tag_id, project_id) VALUES (?, ?, ?)").run(nodeId, tagId, this.projectId);
      }
      if (!existing || existing.state !== state) {
        this.notify("node_state", `Node ${input.key} is now ${state}`, { nodeId });
      }
      this.index("node", nodeId, `${input.title} ${description} ${tags.join(" ")}`);
      return nodeId;
    });
  }

  removeEdge(graphKey: string, fromKey: string, toKey: string): void {
    const graphId = this.graphId(graphKey);
    this.refuseIfCorrupt(this.nodeId(fromKey), fromKey, "removing an outgoing edge");
    const r = withLayeredProof(this, graphId, `removing the edge ${fromKey} -> ${toKey}`, () => this.run(() => {
      const res = this.db.prepare("DELETE FROM work_edge WHERE graph_id = ? AND from_node_id = (SELECT id FROM work_node WHERE graph_id = ? AND key = ?) AND to_node_id = (SELECT id FROM work_node WHERE graph_id = ? AND key = ?)").run(graphId, graphId, fromKey, graphId, toKey);
      this.deriveLoops(graphId);   // a layer may have moved up: loops follow
      return res;
    }));
    if (r.changes === 0) throw new UserError(`no dependency from "${fromKey}" to "${toKey}" in graph "${graphKey}"`);
  }

  /** Deletes a task with its evidence history. Progress is recomputed from the tasks that remain. */
  removeChecklistItem(nodeKey: string, itemKey: string): void {
    const row = this.db.prepare("SELECT c.id FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE n.project_id = ? AND n.key = ? AND c.key = ?").get(this.projectId, nodeKey, itemKey) as { id: number } | undefined;
    if (!row) throw new UserError(`checklist item "${itemKey}" not found in project ${this.alias()}`);
    this.refuseIfCorrupt(this.nodeId(nodeKey), nodeKey, "removing a task");
    // A Work item keeps at least one atomic task. This path runs in purge mode, where the database trigger stands aside, so the rule is checked here too.
    if (((this.db.prepare("SELECT COUNT(*) AS n FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE n.project_id = ? AND n.key = ?").get(this.projectId, nodeKey) as { n: number }).n) <= 1) throw new UserError(`"${nodeKey}" must keep at least one atomic task: add another before removing "${itemKey}", or remove the Work item itself`);
    const lone = this.strictEdges() ? this.db.prepare("SELECT g.rule, f.key AS from_key FROM edge_gate g JOIN work_node f ON f.id = g.from_node_id WHERE EXISTS (SELECT 1 FROM edge_gate_split x WHERE x.gate_id = g.id) AND EXISTS (SELECT 1 FROM edge_gate_item i WHERE i.gate_id = g.id AND i.checklist_item_id = ?) AND NOT EXISTS (SELECT 1 FROM edge_gate_item i WHERE i.gate_id = g.id AND i.checklist_item_id <> ?)").get(row.id, row.id) as { rule: string; from_key: string } | undefined : undefined;
    if (lone) throw new UserError(`"${itemKey}" is the only task of the gate "${lone.rule.slice(0, 60)}" from "${lone.from_key}", which enforces Code Diffs: a gate is routed to at least one task. Route another task to it first (upsert_checklist_item with gates). Nothing was changed.`);
    this.purging(() => this.purge("checklist_item", [row.id]));
  }

  /** Is this project strict about edges? Code Diffs must then be routed to gates. demo-platform is not: its edges stay as they are. */
  /** A Work node whose Code Diffs are not all routed to gates of its outgoing edges (or that has Code Diffs and no outgoing edge) is corrupted: the tools that change it refuse until it is fixed. Strict projects only. */
  private refuseIfCorrupt(nodeId: number, nodeKey: string, what: string): void {
    if (!this.strictEdges()) return;
    const problems: string[] = [];
    if (problems.length) throw new UserError(`"${nodeKey}" is corrupted: it has Code Diffs that are not routed to the gates of its outgoing edges, so ${what} is refused until it is fixed. Still missing: ${problems.join("; ")}. Nothing was changed.`);
  }

  /** The reading and delegation records (who was handed which reading, who read it, sends and replies). */
  get obs(): Observability { return new Observability(this.db, this.projectId); }
  get passes(): Passes { return new Passes(this.db, this.projectId); }

  strictEdges(): boolean { return (this.db.prepare("SELECT strict_edges AS v FROM project WHERE id = ?").get(this.projectId) as { v: number }).v === 1; }

  /** Check the gates of an edge into `toKey` and turn their task names into ids. undefined = the system's own callers (a migration, a lab spec, a seed): no gates are written. A given list is the caller's choice:
   *  at least one gate; each gate a non-empty rule and a non-empty list of tasks of the target (an empty list, an unknown task, a blank rule or a target without tasks is refused with what to do). */
  gateRows(toNodeId: number, toKey: string, gates?: Gate[], fromNodeId?: number): { rule: string; phase: string; ids: number[]; splits: { diff: string; split: string }[] }[] {
    if (gates === undefined) return [];
    const items = this.db.prepare("SELECT id, key FROM checklist_item WHERE node_id = ? ORDER BY id").all(toNodeId) as { id: number; key: string }[];
    const names = items.map((i) => i.key).join(", ");
    if (gates.length === 0) throw new UserError(`an edge into "${toKey}" needs at least one gate: "gates" is empty. An edge with no rule would constrain nothing. Give {rule, tasks} with tasks of "${toKey}"${items.length ? ` (${names})` : ""}. Nothing was changed.`);
    if (items.length === 0) throw new UserError(`"${toKey}" has no atomic task yet, so no gate of an edge into it can be routed. Add its tasks first (upsert_checklist_item), then add the edge. Nothing was changed.`);
    return gates.map((g, n) => {
      if (!g.rule || !g.rule.trim()) throw new UserError(`gate ${n + 1} of the edge into "${toKey}" has a blank rule. A gate states the rule that must pass. Nothing was changed.`);
      if (!g.tasks || g.tasks.length === 0) throw new UserError(`gate ${n + 1} ("${g.rule.trim().slice(0, 40)}") of the edge into "${toKey}" is routed to no task: it would block nobody. Name at least one task of "${toKey}" (${names}). Nothing was changed.`);
      const ids = new Set<number>();
      for (const name of g.tasks) {
        const i = items.find((x) => x.key === name);
        if (!i) throw new UserError(`"${name}" is not a task of "${toKey}" (its tasks: ${names}). Nothing was changed.`);
        ids.add(i.id);
      }
      const splits = (g.splits ?? []).map((x) => ({ diff: x.diff.trim(), split: x.split.trim() }));
      for (const x of splits) {   // a gate names only splits that exist on the node the edge leaves
        if (fromNodeId === undefined || !this.db.prepare("SELECT 1 FROM code_diff d JOIN code_diff_split x ON x.code_diff_id = d.id WHERE d.node_id = ? AND d.name = ? AND x.name = ?").get(fromNodeId, x.diff, x.split))
          throw new UserError(`gate ${n + 1} ("${g.rule.trim().slice(0, 40)}") lists the split ${x.diff}/${x.split}, which is not a Code Diff split of the node the edge leaves. Nothing was changed.`);
      }
      return { rule: g.rule.trim(), phase: g.phase ?? "live", ids: [...ids], splits };
    });
  }

  private writeGates(graphId: number, from: number, to: number, rows: { rule: string; phase: string; ids: number[]; splits: { diff: string; split: string }[] }[]): void {
    for (const g of rows) {
      const id = Number(this.db.prepare("INSERT INTO edge_gate (graph_id, from_node_id, to_node_id, phase, rule) VALUES (?, ?, ?, ?, ?)").run(graphId, from, to, g.phase, g.rule).lastInsertRowid);
      for (const i of g.ids) this.db.prepare("INSERT INTO edge_gate_item (gate_id, checklist_item_id) VALUES (?, ?)").run(id, i);
      for (const x of g.splits) this.db.prepare("INSERT OR IGNORE INTO edge_gate_split (gate_id, diff, split) VALUES (?, ?, ?)").run(id, x.diff, x.split);
    }
  }

  addEdge(graphKey: string, fromKey: string, toKey: string, reason?: string, gates?: Gate[]): void {
    const graphId = this.graphId(graphKey);
    const from = this.need(
      "SELECT id FROM work_node WHERE project_id = ? AND graph_id = ? AND key = ?",
      `node "${fromKey}" in graph "${graphKey}"`,
      this.projectId,
      graphId,
      fromKey,
    );
    const to = this.need(
      "SELECT id FROM work_node WHERE project_id = ? AND graph_id = ? AND key = ?",
      `node "${toKey}" in graph "${graphKey}"`,
      this.projectId,
      graphId,
      toKey,
    );
    if (from === to) throw new UserError(`node "${fromKey}" cannot depend on itself`);
    // The system's own callers (lab specs, seeds, loop-migrate, the growth queue) name no gates. In a strict project their edge still gets a rule: one DEFAULT gate routed to every task
    // of the target (a target with no task gets a placeholder task first, inside the edge's transaction below).
    const ownGate = gates === undefined && this.strictEdges();
    const rows = ownGate ? [] : this.gateRows(to, toKey, gates, from);   // refused here, before anything is written
    if (this.db.prepare("SELECT 1 FROM work_edge WHERE graph_id = ? AND from_node_id = ? AND to_node_id = ?").get(graphId, from, to)) {   // already there: only more gates are added
      if (gates !== undefined) this.run(() => this.writeGates(graphId, from, to, rows));
      return;
    }
    {   // an edge may not open a loop that does not exist: a loop is opened by resolve_loops (a new node is filed), not by wiring
      const g = loadGraph(this.db, graphId, budgetOf(this.db, graphId)); g.edges.push([fromKey, toKey]);
      const need = newLoopNeeded(this.db, graphId, g);
      if (need !== null && !this.allowNewLoops) throw new UserError(`this edge would put "${toKey}" in loop ${need}, which does not exist in graph "${graphKey}" yet: a loop is opened by adding a NEW node with upsert_node (it is filed) and resolving it with resolve_loops. Nothing was changed.`);
    }
    assertGrowth(this.db, graphId, { a: fromKey, b: toKey, reason });   // the friendly refusal first: it names the nodes (the triggers of migration 075/116 are the backstop)
    refuseAsUser(() => this.run(() => {
      this.writeGates(graphId, from, to, rows);   // the gates first, then the edge: the rule of migration 123 asks for them when the edge is written
      this.db.prepare("INSERT INTO work_edge (graph_id, from_node_id, to_node_id) VALUES (?, ?, ?)").run(graphId, from, to);
      if (reason !== undefined && reason.trim()) this.db.prepare("INSERT INTO lab_edge_reason (graph_id, from_node_id, to_node_id, reason) VALUES (?, ?, ?, ?) ON CONFLICT(from_node_id, to_node_id) DO UPDATE SET reason = excluded.reason").run(graphId, from, to, reason.trim());
      assertGrowth(this.db, graphId);   // the next loop is refused while the graph breaks a rule: the edge is rolled back
      this.deriveLoops(graphId);
    }));
  }

  /** A recovery node points into a build-plan node it touched (or removes that pointer). Both ends in this project; the source must be recovery, the target must not. */
  addTarget(fromKey: string, toKey: string, remove: boolean): void {
    const from = this.nodeId(fromKey);
    const to = this.nodeId(toKey);
    if (from === to) throw new UserError(`node "${fromKey}" cannot target itself`);
    if (remove) {
      const r = this.run(() => this.db.prepare("DELETE FROM node_target WHERE from_node_id = ? AND to_node_id = ?").run(from, to));
      if (r.changes === 0) throw new UserError(`no target from "${fromKey}" to "${toKey}"`);
      return;
    }
    const flags = this.db.prepare("SELECT id, recovery FROM work_node WHERE id IN (?, ?)").all(from, to) as { id: number; recovery: number }[];
    const fromRec = flags.find((f) => f.id === from)?.recovery;
    const toRec = flags.find((f) => f.id === to)?.recovery;
    if (fromRec !== 1) throw new UserError(`node "${fromKey}" is not a recovery node: only recovery nodes point at build-plan nodes`);
    if (toRec !== 0) throw new UserError(`node "${toKey}" is a recovery node: a target must be a build-plan node`);
    this.run(() => this.db.prepare("INSERT OR IGNORE INTO node_target (project_id, from_node_id, to_node_id) VALUES (?, ?, ?)").run(this.projectId, from, to));
  }

  /** Adding a new task to a finished node reopens it (state active): its progress falls to the new share of done tasks. `reopened` tells the caller. */
  /** Soon completion: the agent says this node only waits for one more test or event to settle. null clears it. A done node never carries one. */
  setSoon(nodeKey: string, reason: string | null): void {
    const id = this.nodeId(nodeKey);
    this.run(() => { this.db.prepare("UPDATE work_node SET soon_reason = ? WHERE id = ?").run(reason === null ? null : reason.trim(), id); });
  }

  upsertChecklistItem(nodeKey: string, key: string, title: string): number { return this.upsertChecklistItemFull(nodeKey, key, title).id; }

  upsertChecklistItemFull(nodeKey: string, key: string, title: string): { id: number; reopened: boolean } {
    const nodeId = this.nodeId(nodeKey);
    this.refuseIfCorrupt(nodeId, nodeKey, "adding or changing a task");
    const isNew = !this.db.prepare("SELECT 1 FROM checklist_item WHERE node_id = ? AND key = ?").get(nodeId, key);
    const reopened = isNew && (this.db.prepare("SELECT state FROM work_node WHERE id = ?").get(nodeId) as { state: string }).state === "done";
    return this.run(() => {
      this.db
        .prepare(
          `INSERT INTO checklist_item (project_id, node_id, key, title) VALUES (?, ?, ?, ?)
           ON CONFLICT (node_id, key) DO UPDATE SET title = excluded.title`,
        )
        .run(this.projectId, nodeId, key, title);
      if (reopened) this.db.prepare("UPDATE work_node SET state = 'active' WHERE id = ?").run(nodeId);
      const id = this.need("SELECT id FROM checklist_item WHERE node_id = ? AND key = ?", `checklist item "${key}"`, nodeId, key) as number;
      return { id, reopened };
    });
  }

  /** The agent says an item is done (a passing row) or not done (a failing row that supersedes the pass; a finished node then goes back to active). Returns the item's real state. */
  setItemDone(nodeKey: string, itemKey: string, done: boolean, takeover?: string): boolean {
    if (takeover !== undefined && !(this.db.prepare("PRAGMA table_info(evidence)").all() as { name: string }[]).some((c) => c.name === "takeover_reason")) {
      throw new UserError("a Creator takeover needs migration 109 (takeover_reason). Until then, the Worker reads the references and ticks.");
    }
    const row = this.db.prepare("SELECT c.id, n.id AS node_id, n.state FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE n.project_id = ? AND n.key = ? AND c.key = ?").get(this.projectId, nodeKey, itemKey) as { id: number; node_id: number; state: string } | undefined;
    if (!row) throw new UserError(`checklist item "${itemKey}" not found in project ${this.alias()}`);
    this.refuseIfCorrupt(row.node_id, nodeKey, "ticking or reopening a task");
    const now = (this.db.prepare("SELECT done FROM v_checklist_status WHERE checklist_item_id = ?").get(row.id) as { done: number }).done === 1;
    if (now === done) return done;
    if (done && this.strictEdges()) { const h = holderOf(this.db, this.projectId, row.node_id); if (h) expireReads(this, h); }   //: a due re-read is Unread again before the gate looks
    if (done) gateTick(this.db, row.node_id, nodeKey, row.id, itemKey, takeover !== undefined);   // upstream finished, the task's own Reading references read, enough references in the graph
    this.addEvidence({ nodeKey, itemKey, kind: "other", pointer: done ? (takeover !== undefined ? "ticked by the Creator's takeover" : "marked done by the agent") : "reopened by the agent", result: done ? "pass" : "fail", note: takeover !== undefined ? `takeover: ${takeover}` : "", ticked: done, takeover });
    if (!done && row.state === "done") this.run(() => this.db.prepare("UPDATE work_node SET state = 'active' WHERE id = ?").run(row.node_id));
    return done;
  }

  addEvidence(input: {
    nodeKey: string;
    itemKey: string;
    kind: EvidenceKind;
    pointer: string;
    result: "pass" | "fail";
    note: string;
    improves?: { id: number } & Improvement;
    /** An AGENT's tick (the tick gate is a trigger on this mark); the system's own completion of a node is not a tick. */
    ticked?: boolean;
    /** The Creator's takeover (migration 109): the reason a tick overrules the Reading-read requirement. */
    takeover?: string;
  }): number {
    const itemId = this.need(
      `SELECT c.id FROM checklist_item c JOIN work_node n ON n.id = c.node_id
       WHERE n.project_id = ? AND n.key = ? AND c.key = ?`,
      `checklist item "${input.itemKey}" on node "${input.nodeKey}"`,
      this.projectId,
      input.nodeKey,
      input.itemKey,
    );
    const imp = this.improvement(input.improves);
    return this.run(() => {
      const info = this.db
        .prepare(
          input.takeover === undefined
            // An ordinary row: the same statement every build has always written (the takeover column comes with migration 109).
            ? `INSERT INTO evidence (project_id, checklist_item_id, kind, pointer, result, note, improves_id, improvement_kind, improvement_reason, ticked)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            : `INSERT INTO evidence (project_id, checklist_item_id, kind, pointer, result, note, improves_id, improvement_kind, improvement_reason, ticked, takeover_reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...(input.takeover === undefined
          ? [this.projectId, itemId, input.kind, input.pointer, input.result, input.note, input.improves?.id ?? null, imp.kind, imp.reason, input.ticked ? 1 : 0]
          : [this.projectId, itemId, input.kind, input.pointer, input.result, input.note, input.improves?.id ?? null, imp.kind, imp.reason, input.ticked ? 1 : 0, input.takeover]));
      return Number(info.lastInsertRowid);
    });
  }

  openBlocker(input: { nodeKey: string; kind: BlockerKind; reason: string; blockingNodeKey?: string }): number {
    const nodeId = this.nodeId(input.nodeKey);
    const blockingId = input.blockingNodeKey ? this.nodeId(input.blockingNodeKey) : null;
    if (input.kind === "node" && blockingId === null) throw new UserError("a blocker of kind node names the blocking node (blocking_node)");
    if (input.kind !== "node" && blockingId !== null) throw new UserError("blocking_node is only for a blocker of kind node");
    if (blockingId === nodeId) throw new UserError("a node cannot block itself");
    return this.run(() => {
      const info = this.db
        .prepare("INSERT INTO blocker (project_id, node_id, kind, reason, blocking_node_id) VALUES (?, ?, ?, ?, ?)")
        .run(this.projectId, nodeId, input.kind, input.reason, blockingId);
      const id = Number(info.lastInsertRowid);
      this.notify("blocker_opened", `Blocker on ${input.nodeKey} (${input.kind}): ${input.reason}`, { nodeId, blockerId: id });
      return id;
    });
  }

  // The human pauses, resumes, blocks or unblocks a node. Releasing restores the state the node had before the hold.
  nodeControl(input: { key: string; action: "pause" | "resume" | "block" | "unblock"; comment: string }): number {
    const comment = input.comment.trim();
    const nodeId = this.nodeId(input.key);
    const node = this.db.prepare("SELECT state FROM work_node WHERE id = ?").get(nodeId) as { state: NodeState };
    const open = this.db.prepare("SELECT id FROM blocker WHERE node_id = ? AND closed_at IS NULL").all(nodeId) as { id: number }[];
    const refuse = (why: string): never => { throw new UserError(`cannot ${input.action} "${input.key}": ${why}`); };
    if (input.action === "pause" || input.action === "block") {
      if (node.state === "done") refuse("it is already done");
      if (node.state === "paused") refuse("it is paused; resume it first");
      if (node.state === "blocked") refuse("it is blocked; unblock it first");
    }
    if (input.action === "block" && !comment) refuse("say why it is blocked");
    if (input.action === "resume" && node.state !== "paused") refuse(`it is ${node.state}, not paused`);
    if (input.action === "unblock" && node.state !== "blocked" && open.length === 0) refuse("it has no blockers");
    const prior = (kind: string): NodeState => {
      const row = this.db
        .prepare("SELECT from_state FROM node_control_event WHERE node_id = ? AND kind = ? ORDER BY id DESC LIMIT 1")
        .get(nodeId, kind) as { from_state: NodeState } | undefined;
      return row?.from_state === "pending" ? "pending" : "active";
    };
    const target: NodeState =
      input.action === "pause" ? "paused"
      : input.action === "block" ? "blocked"
      : input.action === "resume" ? prior("paused")
      : node.state === "blocked" ? prior("blocked")
      : node.state;
    const eventKind = { pause: "paused", resume: "resumed", block: "blocked", unblock: "unblocked" }[input.action];
    const actionKind = `node_${input.action}` as NodeControlKind;
    const actionId = this.run(() => {
      const ev = this.db
        .prepare("INSERT INTO node_control_event (project_id, node_id, kind, comment, from_state, to_state) VALUES (?, ?, ?, ?, ?, ?)")
        .run(this.projectId, nodeId, eventKind, comment, node.state, target);
      if (target !== node.state) this.db.prepare("UPDATE work_node SET state = ? WHERE id = ?").run(target, nodeId);
      if (input.action === "block") this.openBlocker({ nodeKey: input.key, kind: "human", reason: comment });
      if (input.action === "unblock") for (const b of open) this.closeBlocker(b.id);
      const act = this.db
        .prepare("INSERT INTO human_action (project_id, kind, node_control_event_id) VALUES (?, ?, ?)")
        .run(this.projectId, actionKind, Number(ev.lastInsertRowid));
      this.notify("node_state", `Node ${input.key} ${eventKind} by human${comment ? `: ${comment}` : ""}`, { nodeId });
      return Number(act.lastInsertRowid);
    });
    const row = this.db.prepare("SELECT created_at FROM human_action WHERE id = ?").get(actionId) as { created_at: string };
    this.inbox({ id: actionId, kind: actionKind, project: this.alias(), subject: `node:${input.key}`, comment, detail: { from: node.state, to: target }, created_at: row.created_at });
    return actionId;
  }

  // Prompts: the human's recurring reminders. The agent curates the library; the human presses Reply to send one.
  upsertPrompt(input: { key: string; title: string; text: string; ordinal?: number; retired?: boolean }): number {
    return this.run(() => {
      const ex = this.db.prepare("SELECT id FROM prompt_template WHERE project_id = ? AND key = ?").get(this.projectId, input.key) as { id: number } | undefined;
      if (ex) {
        // retired is kept unless the caller sets it: a prompt the human deleted stays in the trash when the agent refines it
        this.db.prepare("UPDATE prompt_template SET title = ?, text = ?, ordinal = ?, retired = COALESCE(?, retired), updated_at = ? WHERE id = ?")
          .run(input.title, input.text, input.ordinal ?? 0, input.retired === undefined ? null : input.retired ? 1 : 0, ISO(), ex.id);
        return ex.id;
      }
      return Number(this.db.prepare("INSERT INTO prompt_template (project_id, key, title, text, ordinal, retired) VALUES (?, ?, ?, ?, ?, ?)")
        .run(this.projectId, input.key, input.title, input.text, input.ordinal ?? 0, input.retired ? 1 : 0).lastInsertRowid);
    });
  }

  prompts(): { key: string; title: string; text: string; ordinal: number; sends: number; last_sent: string | null }[] {
    return this.db.prepare(
      `SELECT p.key, p.title, p.text, p.ordinal, (SELECT COUNT(*) FROM prompt_send s WHERE s.prompt_id = p.id) AS sends,
         (SELECT MAX(s.created_at) FROM prompt_send s WHERE s.prompt_id = p.id) AS last_sent
       FROM prompt_template p WHERE p.project_id = ? AND p.retired = 0 ORDER BY p.ordinal, p.id`,
    ).all(this.projectId) as { key: string; title: string; text: string; ordinal: number; sends: number; last_sent: string | null }[];
  }

  // The human deleted (to the trash) or restored a prompt. Never reaches the agent: no inbox line, no notification.
  setPromptDeleted(key: string, deleted: boolean): void {
    const r = this.run(() => this.db.prepare("UPDATE prompt_template SET retired = ?, updated_at = ? WHERE project_id = ? AND key = ?").run(deleted ? 1 : 0, ISO(), this.projectId, key));
    if (r.changes === 0) throw new UserError(`unknown prompt "${key}"`);
  }

  // The human pressed Save in the Prompts pop-up: the edited text becomes the prompt. Nothing reaches the agent.
  /** Creates or updates a sheet (a tab on the right edge of the diagram). Graphs are added and removed one by one; a sheet with no graphs shows every graph. */
  upsertSheet(input: { key: string; title: string; ordinal?: number; addGraphs: string[]; removeGraphs: string[] }): number {
    return this.run(() => {
      const add = input.addGraphs.map((g) => this.graphId(g));
      const remove = input.removeGraphs.map((g) => this.graphId(g));
      this.db.prepare(
        `INSERT INTO sheet (project_id, key, title, ordinal) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, key) DO UPDATE SET title = excluded.title, ordinal = COALESCE(?, sheet.ordinal)`,
      ).run(this.projectId, input.key, input.title.trim(), input.ordinal ?? 0, input.ordinal ?? null);
      const id = this.need("SELECT id FROM sheet WHERE project_id = ? AND key = ?", `sheet "${input.key}"`, this.projectId, input.key);
      for (const g of remove) this.db.prepare("DELETE FROM sheet_graph WHERE sheet_id = ? AND work_graph_id = ?").run(id, g);
      for (const g of new Set(add)) {
        // A graph is on one sheet only, so the Plan items of a sheet stay a partition of its graphs.
        const other = this.db.prepare("SELECT s.key AS k, g.key AS graph FROM sheet_graph sg JOIN sheet s ON s.id = sg.sheet_id JOIN work_graph g ON g.id = sg.work_graph_id WHERE sg.work_graph_id = ? AND sg.sheet_id <> ?").get(g, id) as { k: string; graph: string } | undefined;
        if (other) throw new UserError(`graph "${other.graph}" is already on the sheet "${other.k}": a graph is on one sheet only. Take it off there first (upsert_sheet remove_graphs). Nothing was changed.`);
      }
      for (const g of new Set(add)) this.db.prepare("INSERT OR IGNORE INTO sheet_graph (sheet_id, work_graph_id, project_id) VALUES (?, ?, ?)").run(id, g, this.projectId);
      this.notify("priority_set", `Sheet ${input.key} changed`);
      return id;
    });
  }

  savePromptText(key: string, text: string): void {
    const body = text.trim();
    if (!body) throw new UserError("a prompt cannot be empty");
    if (body.length > 4000) throw new UserError("keep a prompt under 4000 characters");
    const r = this.run(() => this.db.prepare("UPDATE prompt_template SET text = ?, updated_at = ? WHERE project_id = ? AND key = ? AND retired = 0").run(body, ISO(), this.projectId, key));
    if (r.changes === 0) throw new UserError(`unknown prompt "${key}"`);
  }

  deletedPrompts(): { key: string; title: string; text: string; deleted_at: string }[] {
    return this.db.prepare("SELECT key, title, text, updated_at AS deleted_at FROM prompt_template WHERE project_id = ? AND retired = 1 ORDER BY updated_at DESC")
      .all(this.projectId) as { key: string; title: string; text: string; deleted_at: string }[];
  }

  // The human pressed Reply on a prompt, optionally after editing its text for this one send.
  sendPrompt(key: string, text?: string): number {
    const p = this.db.prepare("SELECT id, title, text FROM prompt_template WHERE project_id = ? AND key = ? AND retired = 0").get(this.projectId, key) as { id: number; title: string; text: string } | undefined;
    if (!p) throw new UserError(`unknown prompt "${key}"`);
    const body = (text ?? p.text).trim();
    if (!body) throw new UserError("the prompt text is empty");
    if (body.length > 4000) throw new UserError("a prompt holds at most 4000 characters");
    const actionId = this.run(() => {
      const sent = this.db.prepare("INSERT INTO prompt_send (project_id, prompt_id, text) VALUES (?, ?, ?)").run(this.projectId, p.id, body);
      return Number(this.db.prepare("INSERT INTO human_action (project_id, kind, prompt_send_id) VALUES (?, 'prompt', ?)").run(this.projectId, Number(sent.lastInsertRowid)).lastInsertRowid);
    });
    const row = this.db.prepare("SELECT created_at FROM human_action WHERE id = ?").get(actionId) as { created_at: string };
    this.inbox({ id: actionId, kind: "prompt", project: this.alias(), subject: `prompt:${key}`, comment: body, detail: { request: "prompt", title: p.title }, created_at: row.created_at });
    return actionId;
  }

  // The Optional features queue: nodes set aside so the core ships first. Queue and release are append-only events.
  setOptional(nodeKey: string, queued: boolean, reason: string): void {
    if (!reason.trim()) throw new UserError("give a reason");
    const nodeId = this.nodeId(nodeKey);
    const now = this.db.prepare("SELECT 1 FROM v_optional_queue WHERE node_id = ?").get(nodeId) !== undefined;
    if (now === queued) return;
    this.run(() => {
      this.db.prepare("INSERT INTO optional_event (project_id, node_id, action, reason) VALUES (?, ?, ?, ?)").run(this.projectId, nodeId, queued ? "queue" : "release", reason);
    });
    this.notify("node_state", `${queued ? "Moved to Optional features" : "Back from Optional features"}: ${nodeKey}`, { nodeId });
  }

  // "Complete faster". An unread reminder for the same target is not repeated, so the agent is not flooded.
  completeFaster(input: { graphKey?: string; nodeKey?: string }): { id: number; already: boolean } {
    if ((input.graphKey === undefined) === (input.nodeKey === undefined)) throw new UserError("remind about exactly one work graph or one node");
    const graphId = input.graphKey !== undefined ? this.graphId(input.graphKey) : null;
    const nodeId = input.nodeKey !== undefined ? this.nodeId(input.nodeKey) : null;
    const subject = input.graphKey !== undefined ? `graph:${input.graphKey}` : `node:${input.nodeKey}`;
    const unfinished = graphId !== null
      ? (this.db.prepare("SELECT COUNT(*) AS c FROM work_node WHERE graph_id = ? AND state <> 'done'").get(graphId) as { c: number }).c
      : (this.db.prepare("SELECT COUNT(*) AS c FROM work_node WHERE id = ? AND state <> 'done'").get(nodeId) as { c: number }).c;
    if (unfinished === 0) throw new UserError(`${subject} has nothing left to finish`);
    const unread = this.db
      .prepare(
        `SELECT h.id FROM human_action h JOIN nudge n ON n.id = h.nudge_id
         WHERE h.project_id = ? AND h.acked_at IS NULL AND n.work_graph_id IS ? AND n.node_id IS ? LIMIT 1`,
      )
      .get(this.projectId, graphId, nodeId) as { id: number } | undefined;
    if (unread) return { id: unread.id, already: true };
    const actionId = this.run(() => {
      const n = this.db.prepare("INSERT INTO nudge (project_id, work_graph_id, node_id) VALUES (?, ?, ?)").run(this.projectId, graphId, nodeId);
      const act = this.db.prepare("INSERT INTO human_action (project_id, kind, nudge_id) VALUES (?, 'nudge', ?)").run(this.projectId, Number(n.lastInsertRowid));
      return Number(act.lastInsertRowid);
    });
    const row = this.db.prepare("SELECT created_at FROM human_action WHERE id = ?").get(actionId) as { created_at: string };
    this.inbox({ id: actionId, kind: "nudge", project: this.alias(), subject, comment: "Complete faster", detail: { request: "complete_faster" }, created_at: row.created_at });
    return { id: actionId, already: false };
  }

  // Appends to the node's latest attempt when it still has room; otherwise opens the next attempt.
  logAttempt(input: { nodeKey: string; text: string }): { id: number; attempt: number; appended: boolean; repeated: boolean } {
    const text = input.text.trim();
    if (!text) throw new UserError("an attempt note cannot be empty");
    if (text.length > ATTEMPT_NOTE_MAX_CHARS) throw new UserError(`keep an attempt note under ${ATTEMPT_NOTE_MAX_CHARS} characters`);
    const nodeId = this.nodeId(input.nodeKey);
    return this.run(() => {
      const last = this.db.prepare("SELECT id, number FROM attempt WHERE node_id = ? ORDER BY number DESC LIMIT 1").get(nodeId) as { id: number; number: number } | undefined;
      let room = false;
      if (last) {
        const used = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(length(body)), 0) AS chars FROM attempt_entry WHERE attempt_id = ?").get(last.id) as { n: number; chars: number };
        const newest = this.db.prepare("SELECT body FROM attempt_entry WHERE attempt_id = ? ORDER BY id DESC LIMIT 1").get(last.id) as { body: string } | undefined;
        if (newest?.body === text) return { id: last.id, attempt: last.number, appended: false, repeated: true };
        room = used.n < ATTEMPT_MAX_ENTRIES && used.chars + text.length <= ATTEMPT_MAX_CHARS;
      }
      let attempt = last;
      if (!attempt || !room) {
        const number = (last?.number ?? 0) + 1;
        const info = this.db.prepare("INSERT INTO attempt (project_id, node_id, number) VALUES (?, ?, ?)").run(this.projectId, nodeId, number);
        attempt = { id: Number(info.lastInsertRowid), number };
      }
      this.db.prepare("INSERT INTO attempt_entry (project_id, attempt_id, body) VALUES (?, ?, ?)").run(this.projectId, attempt.id, text);
      return { id: attempt.id, attempt: attempt.number, appended: room, repeated: false };
    });
  }

  /** Closes every open blocker of a node, so an agent never has to remember blocker numbers. Returns how many it closed. */
  closeNodeBlockers(nodeKey: string): number {
    const nodeId = this.nodeId(nodeKey);
    const open = this.db.prepare("SELECT id FROM blocker WHERE node_id = ? AND closed_at IS NULL").all(nodeId) as { id: number }[];
    if (open.length === 0) throw new UserError(`node "${nodeKey}" has no open blocker`);
    this.db.transaction(() => { for (const b of open) this.closeBlocker(b.id); }).immediate();
    return open.length;
  }

  closeBlocker(blockerId: number): void {
    this.run(() => {
      const info = this.db
        .prepare("UPDATE blocker SET closed_at = ? WHERE id = ? AND project_id = ? AND closed_at IS NULL")
        .run(ISO(), blockerId, this.projectId);
      if (info.changes === 0) throw new UserError(`blocker ${blockerId} is unknown or already closed`);
      const nodeId = this.need("SELECT node_id AS id FROM blocker WHERE id = ?", `blocker ${blockerId}`, blockerId);
      this.notify("blocker_closed", `Blocker ${blockerId} closed`, { nodeId, blockerId });
    });
  }

  // ---------- decisions ----------

  makeDecision(input: { key: string; text: string; why: string; nodeKeys: string[] }): number {
    if (input.nodeKeys.length === 0) throw new UserError("a decision needs at least one work node in its scope");
    const nodeIds = input.nodeKeys.map((k) => this.nodeId(k));
    if (this.db.prepare("SELECT 1 FROM decision WHERE project_id = ? AND key = ?").get(this.projectId, input.key)) throw new UserError(`a decision named "${input.key}" already exists: change it by its id, or pick another name`);
    return this.run(() => {
      const info = this.db
        .prepare("INSERT INTO decision (project_id, key, text, why) VALUES (?, ?, ?, ?)")
        .run(this.projectId, input.key, input.text, input.why);
      const id = Number(info.lastInsertRowid);
      for (const n of nodeIds) this.db.prepare("INSERT INTO decision_scope (decision_id, node_id, project_id) VALUES (?, ?, ?)").run(id, n, this.projectId);
      this.db.prepare("INSERT INTO decision_event (project_id, decision_id, kind, author, comment) VALUES (?, ?, 'made', 'agent', ?)").run(this.projectId, id, input.why);
      this.index("decision", id, `${input.text} ${input.why}`);
      this.notify("decision_made", `Decision made: ${input.text}`, { decisionId: id, nodeId: nodeIds[0] });
      return id;
    });
  }

  // One decision implies another. The database refuses loops and chains of more than 4 decisions.
  linkDecisions(input: { fromKey: string; toKey: string }): void {
    const from = this.decisionHead(input.fromKey);
    const to = this.decisionHead(input.toKey);
    if (from === to) throw new UserError("a decision cannot imply itself");
    this.run(() => {
      const known = this.db.prepare("SELECT 1 FROM decision_implies WHERE from_decision_id = ? AND to_decision_id = ?").get(from, to);
      if (known) return;
      this.db.prepare("INSERT INTO decision_implies (project_id, from_decision_id, to_decision_id) VALUES (?, ?, ?)").run(this.projectId, from, to);
      this.notify("decision_changed", `Decision ${input.fromKey} now implies ${input.toKey}`, { decisionId: from });
    });
  }

  /** A decision keeps only its latest version: changing it edits it in place (its id stays) and logs the reason as a new event. */
  changeDecision(input: { key: string; text: string; why: string; reason: string; nodeKeys?: string[] }): number {
    const id = this.decisionHead(input.key);
    const scopeIds = input.nodeKeys ? input.nodeKeys.map((k) => this.nodeId(k)) : null;
    return this.purging(() => {
      this.db.prepare("UPDATE decision SET text = ?, why = ? WHERE id = ?").run(input.text, input.why, id);
      if (scopeIds) {
        this.db.prepare("DELETE FROM decision_scope WHERE decision_id = ?").run(id);
        for (const n of scopeIds) this.db.prepare("INSERT INTO decision_scope (decision_id, node_id, project_id) VALUES (?, ?, ?)").run(id, n, this.projectId);
      }
      this.db.prepare("INSERT INTO decision_event (project_id, decision_id, kind, author, comment) VALUES (?, ?, 'made', 'agent', ?)").run(this.projectId, id, input.reason);
      this.index("decision", id, `${input.text} ${input.why}`);
      this.notify("decision_changed", `Decision changed: ${input.text}`, { decisionId: id });
      return id;
    });
  }

  // ---------- deleting: a delete takes everything hanging on the record with it; the guards step aside only inside purging() ----------

  /** One transaction in which the database's append-only guards are off. Used only by edits-in-place and deletes below. */
  private purging<T>(fn: () => T): T {
    return this.run(() => {
      this.db.prepare('UPDATE purge_mode SET "on" = 1').run();
      try { return fn(); } finally { this.db.prepare('UPDATE purge_mode SET "on" = 0').run(); }
    });
  }

  private purge(table: string, rowids: number[]): void { purgeRows(this.db, table, rowids); }

  /** Decisions whose work nodes are all gone no longer make sense: they go too (with their comments, events and links). */
  private pruneOrphanDecisions(): number {
    const ids = (this.db.prepare("SELECT d.id FROM decision d WHERE d.project_id = ? AND NOT EXISTS (SELECT 1 FROM decision_scope s WHERE s.decision_id = d.id)").all(this.projectId) as { id: number }[]).map((r) => r.id);
    if (ids.length) {
      for (const id of ids) this.db.prepare("DELETE FROM search_index WHERE kind = 'decision' AND ref_id = ?").run(String(id));
      this.purge("decision", ids);
    }
    return ids.length;
  }

  private dropIndex(kind: string, ids: number[]): void { for (const id of ids) this.db.prepare("DELETE FROM search_index WHERE kind = ? AND ref_id = ?").run(kind, String(id)); }

  removeNode(nodeKey: string): { decisions_removed: number } {
    const id = this.nodeId(nodeKey);
    const graph = (this.db.prepare("SELECT graph_id FROM work_node WHERE id = ?").get(id) as { graph_id: number }).graph_id;
    return withLayeredProof(this, graph, `removing node "${nodeKey}"`, () => this.purging(() => {
      this.dropIndex("node", [id]);
      this.purge("work_node", [id]);
      // the delete guards are off inside purging(): what stays must still fit the capacity (4 layers per loop of its budget, migration 116), or the whole delete is undone
      if (this.db.prepare("SELECT 1 FROM lab_graph_cap WHERE graph_id = ? AND depth > cap").get(graph)) throw new UserError(`three-level rule R3: removing node "${nodeKey}" would leave the graph deeper than its loop budget allows; nothing was removed`);
      this.deriveLoops(graph);
      return { decisions_removed: this.pruneOrphanDecisions() };
    }));
  }

  removeGraph(graphKey: string): { nodes_removed: number; decisions_removed: number } {
    const id = this.graphId(graphKey);
    return this.purging(() => {
      const nodes = (this.db.prepare("SELECT id FROM work_node WHERE graph_id = ?").all(id) as { id: number }[]).map((r) => r.id);
      this.dropIndex("node", nodes);
      this.purge("work_graph", [id]);
      return { nodes_removed: nodes.length, decisions_removed: this.pruneOrphanDecisions() };
    });
  }

  removeSheet(key: string): void {
    const id = this.need("SELECT id FROM sheet WHERE project_id = ? AND key = ?", `sheet "${key}"`, this.projectId, key);
    this.purging(() => this.purge("sheet", [id]));
  }

  /** Removing a split part returns its graphs to the sheet's default; the default itself is never removed. */
  removePlanItem(key: string): void {
    const id = this.need("SELECT id FROM plan_item WHERE project_id = ? AND key = ?", `plan item "${key}"`, this.projectId, key);
    const item = this.db.prepare("SELECT sheet_id, is_default FROM plan_item WHERE id = ?").get(id) as { sheet_id: number | null; is_default: number };
    if (item.is_default === 1) throw new UserError(`"${key}" is the default Plan item of a sheet: it holds every graph that no split part holds, and goes only with its sheet. Nothing was removed.`);
    this.purging(() => {
      const graphs = (this.db.prepare("SELECT work_graph_id AS g FROM plan_item_graph WHERE plan_item_id = ?").all(id) as { g: number }[]).map((r) => r.g);
      this.purge("plan_item", [id]);
      if (item.sheet_id !== null) for (const g of graphs) this.db.prepare("INSERT OR IGNORE INTO plan_item_graph (plan_item_id, work_graph_id, project_id) SELECT id, ?, project_id FROM plan_item WHERE sheet_id = ? AND is_default = 1").run(g, item.sheet_id);
    });
  }

  removeComment(id: number): void {
    this.need("SELECT id FROM comment WHERE project_id = ? AND id = ?", `comment ${id}`, this.projectId, id);
    this.purging(() => { this.dropIndex("comment", [id]); this.purge("comment", [id]); });
  }

  removeAttempt(id: number): void {
    this.need("SELECT id FROM attempt WHERE project_id = ? AND id = ?", `attempt ${id}`, this.projectId, id);
    this.purging(() => this.purge("attempt", [id]));
  }

  /** The Human's delete of a decision from the Web UI list. */
  removeDecision(key: string): void {
    const ids = (this.db.prepare("SELECT id FROM decision WHERE project_id = ? AND key = ?").all(this.projectId, key) as { id: number }[]).map((r) => r.id);
    if (ids.length === 0) throw new UserError(`decision "${key}" not found`);
    this.purging(() => { this.dropIndex("decision", ids); this.purge("decision", ids); });
  }

  // Human side: pause, resume or reject. Writes the event, the inbox action, and then the inbox line.
  decisionAction(input: { key: string; kind: "pause" | "resume" | "reject"; comment: string }): number {
    const headId = this.decisionHead(input.key);
    const state = (this.db.prepare("SELECT state FROM v_decision_state WHERE decision_id = ?").get(headId) as { state: string }).state;
    const allowed: Record<string, string[]> = { pause: ["active"], resume: ["paused"], reject: ["active", "paused"] };
    if (!allowed[input.kind].includes(state)) {
      throw new UserError(`cannot ${input.kind} a decision that is ${state}`);
    }
    const actionId = this.run(() => {
      const ev = this.db
        .prepare("INSERT INTO decision_event (project_id, decision_id, kind, author, comment) VALUES (?, ?, ?, 'human', ?)")
        .run(this.projectId, headId, input.kind === "pause" ? "paused" : input.kind === "resume" ? "resumed" : "rejected", input.comment);
      const eventId = Number(ev.lastInsertRowid);
      const act = this.db
        .prepare("INSERT INTO human_action (project_id, kind, decision_event_id) VALUES (?, ?, ?)")
        .run(this.projectId, input.kind, eventId);
      const id = Number(act.lastInsertRowid);
      this.notify(`decision_${input.kind === "pause" ? "paused" : input.kind === "resume" ? "resumed" : "rejected"}`, `Decision ${input.key} ${input.kind}d by human`, { decisionId: headId });
      return id;
    });
    const row = this.db.prepare("SELECT created_at FROM human_action WHERE id = ?").get(actionId) as { created_at: string };
    this.inbox({ id: actionId, kind: input.kind, project: this.alias(), subject: `decision:${input.key}`, comment: input.comment, detail: { from: state, to: input.kind === "reject" ? "rejected" : input.kind === "pause" ? "paused" : "active" }, created_at: row.created_at });
    return actionId;
  }

  comment(input: { nodeKey?: string; decisionKey?: string; body: string; author: Author }): number {
    if ((input.nodeKey === undefined) === (input.decisionKey === undefined)) throw new UserError("a comment targets exactly one node or one decision");
    const nodeId = input.nodeKey !== undefined ? this.nodeId(input.nodeKey) : null;
    const decisionId = input.decisionKey !== undefined ? this.decisionHead(input.decisionKey) : null;
    if (input.author === "human") {
      // A double submit of the newest comment on the same target is not a change.
      const newest = this.db
        .prepare("SELECT id, author, body FROM comment WHERE node_id IS ? AND decision_id IS ? ORDER BY id DESC LIMIT 1")
        .get(nodeId, decisionId) as { id: number; author: string; body: string } | undefined;
      if (newest && newest.author === "human" && newest.body === input.body) return newest.id;
    }
    const commentId = this.run(() => {
      const info = this.db
        .prepare("INSERT INTO comment (project_id, node_id, decision_id, author, body) VALUES (?, ?, ?, ?, ?)")
        .run(this.projectId, nodeId, decisionId, input.author, input.body);
      const id = Number(info.lastInsertRowid);
      this.index("comment", id, input.body);
      return id;
    });
    if (input.author === "human") {
      const subject = input.nodeKey !== undefined ? `node:${input.nodeKey}` : `decision:${input.decisionKey}`;
      this.queueChannelMessage("comment", subject, input.body, {}, null);
    }
    return commentId;
  }

  // ---------- open decisions (questions for the human) ----------

  openDecision(input: {
    key: string;
    question: string;
    options: { label: string; description: string }[];
    multiSelect: boolean;
    allowOther: boolean;
    recommendedLabel?: string;
    /** Who responds (default the human). A Worker session or a peer can only ask the Creator (a trigger holds that too). */
    responder?: "human" | "creator";
    askedBy?: "creator" | "worker" | "peer";
    /** A gap is only an optional reference inside the question. */
    gap?: { kind: "reading" | "test_report"; nodeKey?: string; note?: string };
    reopensId?: number;
  }): number {
    if (input.options.length < 2) throw new UserError("an open decision needs at least two options");
    const responder = input.responder ?? "human", askedBy = input.askedBy ?? "creator";
    if (askedBy !== "creator" && responder !== "creator") throw new UserError("a Worker session or a research peer peer may only ask the Creator, not the human: set the question to the Creator");
    const gapNode = input.gap?.nodeKey ? this.need("SELECT id FROM work_node WHERE project_id = ? AND key = ?", `work node "${input.gap.nodeKey}"`, this.projectId, input.gap.nodeKey) : null;
    return this.run(() => {
      const info = this.db
        .prepare("INSERT INTO open_decision (project_id, key, question, multi_select, allow_other, responder, asked_by, gap_kind, gap_node_id, gap_note, reopens_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(this.projectId, input.key, input.question, input.multiSelect ? 1 : 0, input.allowOther ? 1 : 0, responder, askedBy, input.gap?.kind ?? null, gapNode, input.gap?.note ?? "", input.reopensId ?? null);
      const id = Number(info.lastInsertRowid);
      input.options.forEach((o, i) => {
        this.db
          .prepare("INSERT INTO open_decision_option (project_id, open_decision_id, ordinal, label, description) VALUES (?, ?, ?, ?, ?)")
          .run(this.projectId, id, i + 1, o.label, o.description);
      });
      if (input.recommendedLabel) {
        const opt = this.need("SELECT id FROM open_decision_option WHERE open_decision_id = ? AND label = ?", `recommended option "${input.recommendedLabel}"`, id, input.recommendedLabel);
        this.db.prepare("UPDATE open_decision SET recommended_option_id = ? WHERE id = ?").run(opt, id);
      }
      this.notify("open_decision", responder === "creator" ? `Question for the Creator: ${input.question}` : `Question for you: ${input.question}`, { openDecisionId: id });
      if (responder === "creator") this.alertCreatorOfQuestion(input.key, input.question, askedBy, input.gap);
      return id;
    });
  }

  /** The human presses "Switch to Research" on a question: the agent is told what to research. (The project mode itself arrives with the modes piece; today only the message goes.) */
  switchToResearch(key: string): { sent: true; subject: string } {
    const od = this.db.prepare("SELECT od.question, od.gap_kind, od.gap_note, (SELECT n.title FROM work_node n WHERE n.id = od.gap_node_id) AS node_title FROM open_decision od WHERE od.project_id = ? AND od.key = ?").get(this.projectId, key) as { question: string; gap_kind: string | null; gap_note: string; node_title: string | null } | undefined;
    if (!od) throw new UserError(`no open decision "${key}"`);
    const something = od.node_title ? `${od.node_title}${od.gap_kind ? ` (${od.gap_kind === "reading" ? "missing Reading references" : "missing test report"}${od.gap_note ? `: ${od.gap_note}` : ""})` : ""}` : od.question.slice(0, 200);
    const content = `Web UI, project ${this.alias()}: Needs Research on ${something}. Mode automatically switched to Research.\nFrom question ${key}: ${od.question.slice(0, 300)}`;
    // The message says "Mode automatically switched to Research": make it true. The human's button switches the project mode (one message tells the Creator, so the mode alert stays silent).
    if (getMode(this).mode !== "research") switchMode(this, "research", "human", `Switch to Research pressed on question ${key}`, { silent: true });
    this.db.prepare("INSERT INTO channel_outbox (project_id, kind, subject, action_id, content) VALUES (?, 'switch_research', ?, NULL, ?)").run(this.projectId, `open_decision:${key}`, content);
    this.db.prepare("UPDATE open_decision SET research_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE project_id = ? AND key = ?").run(this.projectId, key);
    channelSignal.emit("queued");
    return { sent: true, subject: `open_decision:${key}` };
  }

  /** The toggle back (the button then reads "Switch to Claude"): research on this question is over, so the agent goes back to the work. Only valid while the question is in Research. */
  switchToClaude(key: string): { sent: true; subject: string } {
    const od = this.db.prepare("SELECT od.question, od.research_at, (SELECT n.title FROM work_node n WHERE n.id = od.gap_node_id) AS node_title FROM open_decision od WHERE od.project_id = ? AND od.key = ?").get(this.projectId, key) as { question: string; research_at: string | null; node_title: string | null } | undefined;
    if (!od) throw new UserError(`no open decision "${key}"`);
    if (!od.research_at) throw new UserError(`"${key}" is not in Research: press Switch to Research first`);
    const something = od.node_title ?? od.question.slice(0, 200);
    const content = `Web UI, project ${this.alias()}: Research on ${something} is over. Mode automatically switched back to Claude (Execution): continue the work.\nFrom question ${key}: ${od.question.slice(0, 300)}`;
    this.db.prepare("INSERT INTO channel_outbox (project_id, kind, subject, action_id, content) VALUES (?, 'switch_claude', ?, NULL, ?)").run(this.projectId, `open_decision:${key}`, content);
    this.db.prepare("UPDATE open_decision SET research_at = NULL WHERE project_id = ? AND key = ?").run(this.projectId, key);
    channelSignal.emit("queued");
    return { sent: true, subject: `open_decision:${key}` };
  }

  /** Peer sessions are not tracked in this edition. */
  isPeerSession(_sessionId: string): boolean { return false; }

  /** An alert to the Creator's session. It goes through the development channel, like the human's actions. */
  private alertCreatorOfQuestion(key: string, question: string, askedBy: string, gap?: { kind: string; nodeKey?: string; note?: string }): void {
    const content = [
      `Web UI, project ${this.alias()}: a question is addressed to you, the Creator${askedBy === "creator" ? "" : ` (asked by a ${askedBy === "peer" ? "research peer peer" : "Worker session"})`}.`,
      `Question ${key}: ${question}`,
      ...(gap ? [`Gap: ${gap.kind === "reading" ? "Reading references" : "Test report"}${gap.nodeKey ? ` of node ${gap.nodeKey}` : ""}${gap.note ? ` (${gap.note})` : ""}`] : []),
      `Read it with get_agent_open_questions and answer it with answer_agent_question; the human can take it over with Hand over to human.`,
    ].join("\n");
    this.db.prepare("INSERT INTO channel_outbox (project_id, kind, subject, action_id, content) VALUES (?, 'creator_question', ?, NULL, ?)").run(this.projectId, `open_decision:${key}`, content);
    channelSignal.emit("queued");
  }

  /** Tell the Creator's session something the human changed in the Web UI (one message, delivered through the development channel). */
  alertCreator(kind: string, subject: string, content: string): void {
    this.db.prepare("INSERT INTO channel_outbox (project_id, kind, subject, action_id, content) VALUES (?, ?, ?, NULL, ?)").run(this.projectId, kind, subject, content);
    channelSignal.emit("queued");
  }

  /** The questions addressed to the Creator that nobody answered yet, in the same shape the human sees them. */
  agentOpenQuestions(): { id: string; name: string; question: string; asked_by: string; multi_select: boolean; allow_other: boolean; recommended: string | null; options: { label: string; description: string }[]; gap: { kind: string; node: string | null; note: string } | null; asked_at: string }[] {
    const rows = this.db.prepare(
      `SELECT od.open_decision_id AS rid, od.key, od.question, od.asked_by, od.multi_select, od.allow_other, od.created_at, od.gap_kind, od.gap_note,
         (SELECT n.key FROM work_node n WHERE n.id = od.gap_node_id) AS gap_node, (SELECT o.label FROM open_decision_option o WHERE o.id = od.recommended_option_id) AS recommended,
         (SELECT uuid FROM open_decision x WHERE x.id = od.open_decision_id) AS uuid
       FROM v_open_decision od WHERE od.project_id = ? AND od.responder = 'creator' ORDER BY od.open_decision_id`).all(this.projectId) as { rid: number; key: string; question: string; asked_by: string; multi_select: number; allow_other: number; created_at: string; gap_kind: string | null; gap_note: string; gap_node: string | null; recommended: string | null; uuid: string }[];
    return rows.map((r) => ({
      id: r.uuid, name: r.key, question: r.question, asked_by: r.asked_by, multi_select: r.multi_select === 1, allow_other: r.allow_other === 1, recommended: r.recommended, asked_at: r.created_at,
      options: this.db.prepare("SELECT label, description FROM open_decision_option WHERE open_decision_id = ? ORDER BY ordinal").all(r.rid) as { label: string; description: string }[],
      gap: r.gap_kind ? { kind: r.gap_kind, node: r.gap_node, note: r.gap_note } : null,
    }));
  }

  /** The human takes a Creator question over. Unanswered: the question turns the human's and agents can no longer answer it. Answered by the Creator: it is asked again as a new question (one reply per question stays true) that quotes the Creator's answer. */
  handOverToHuman(key: string): { key: string; reopened_as?: string } {
    const od = this.db.prepare("SELECT id, question, multi_select, allow_other, responder, asked_by, gap_kind, gap_node_id, gap_note FROM open_decision WHERE project_id = ? AND key = ?").get(this.projectId, key) as { id: number; question: string; multi_select: number; allow_other: number; responder: string; asked_by: string; gap_kind: "reading" | "test_report" | null; gap_node_id: number | null; gap_note: string } | undefined;
    if (!od) throw new UserError(`no open decision "${key}"`);
    const reply = this.db.prepare("SELECT id, answered_by, other_text FROM decision_reply WHERE open_decision_id = ?").get(od.id) as { id: number; answered_by: string; other_text: string | null } | undefined;
    if (!reply) {
      if (od.responder === "human") throw new UserError(`"${key}" is already the human's`);
      this.db.prepare("UPDATE open_decision SET responder = 'human' WHERE id = ?").run(od.id);
      this.notify("open_decision", `Handed over to you: ${od.question}`, { openDecisionId: od.id });
      return { key };
    }
    if (reply.answered_by !== "creator") throw new UserError(`"${key}" was answered by the human; there is nothing to hand over`);
    const chosen = (this.db.prepare("SELECT o.label FROM decision_reply_option ro JOIN open_decision_option o ON o.id = ro.option_id WHERE ro.reply_id = ?").all(reply.id) as { label: string }[]).map((x) => x.label);
    const options = this.db.prepare("SELECT label, description FROM open_decision_option WHERE open_decision_id = ? ORDER BY ordinal").all(od.id) as { label: string; description: string }[];
    const newKey = `${key}-human`.slice(0, 64);
    const gapNode = od.gap_node_id ? (this.db.prepare("SELECT key FROM work_node WHERE id = ?").get(od.gap_node_id) as { key: string } | undefined)?.key : undefined;
    this.openDecision({ key: newKey, question: `Handed over (the Creator answered ${chosen.length ? chosen.map((c) => `"${c}"`).join(", ") : `"${reply.other_text}"`}): ${od.question}`.slice(0, 1000), options, multiSelect: od.multi_select === 1, allowOther: od.allow_other === 1, responder: "human", askedBy: od.asked_by as "creator" | "worker" | "peer",
      gap: od.gap_kind ? { kind: od.gap_kind, nodeKey: gapNode, note: od.gap_note } : undefined, reopensId: od.id });
    return { key, reopened_as: newKey };
  }

  replyOpenDecision(input: { key: string; optionLabels: string[]; otherText?: string; comment?: string; answeredBy?: "human" | "creator" }): number {
    const od = this.db
      .prepare("SELECT id, multi_select, allow_other, question, responder FROM open_decision WHERE project_id = ? AND key = ?")
      .get(this.projectId, input.key) as { id: number; multi_select: number; allow_other: number; question: string; responder: string } | undefined;
    if (!od) throw new UserError(`no open decision "${input.key}"`);
    const by = input.answeredBy ?? "human";
    if (by === "creator" && od.responder !== "creator") throw new UserError(`"${input.key}" is addressed to the human; only the human answers it`);
    if (by === "human" && od.responder === "creator") throw new UserError(`"${input.key}" is addressed to the Creator: press Hand over to human first, then answer it`);
    if (this.id("SELECT id FROM decision_reply WHERE open_decision_id = ?", od.id) !== undefined) throw new UserError(`"${input.key}" was already answered`);
    if (input.optionLabels.length === 0 && !input.otherText) throw new UserError("pick an option or write an Other answer");
    if (input.optionLabels.length > 1 && od.multi_select === 0) throw new UserError("this question accepts one option only");
    if (input.otherText && od.allow_other === 0) throw new UserError("this question does not accept an Other answer");
    const optionIds = input.optionLabels.map((l) =>
      this.need("SELECT id FROM open_decision_option WHERE open_decision_id = ? AND label = ?", `option "${l}"`, od.id, l),
    );
    return this.run(() => {
      const info = this.db
        .prepare("INSERT INTO decision_reply (project_id, open_decision_id, other_text, comment, answered_by) VALUES (?, ?, ?, ?, ?)")
        .run(this.projectId, od.id, input.otherText ?? null, input.comment ?? "", by);
      const replyId = Number(info.lastInsertRowid);
      for (const o of optionIds) {
        this.db.prepare("INSERT INTO decision_reply_option (reply_id, open_decision_id, option_id) VALUES (?, ?, ?)").run(replyId, od.id, o);
      }
      if (by === "creator") { this.notify("human_reply", `The Creator answered "${od.question}"`, { openDecisionId: od.id }); return replyId; }   // the Creator knows its own answer: no inbox line, no channel message
      const act = this.db.prepare("INSERT INTO human_action (project_id, kind, decision_reply_id) VALUES (?, 'reply', ?)").run(this.projectId, replyId);
      const actionId = Number(act.lastInsertRowid);
      this.notify("human_reply", `Answer to "${od.question}"`, { openDecisionId: od.id });
      const row = this.db.prepare("SELECT created_at FROM human_action WHERE id = ?").get(actionId) as { created_at: string };
      this.inbox({
        id: actionId,
        kind: "reply",
        project: this.alias(),
        subject: `open_decision:${input.key}`,
        comment: input.comment ?? "",
        detail: { options: input.optionLabels, other: input.otherText ?? null },
        created_at: row.created_at,
      });
      return actionId;
    });
  }

  // ---------- deadlines (a point in time, or an interval counted from now) ----------

  setDeadline(input: { nodeKey: string; dueAt?: string; intervalMinutes?: number; reason: string; author: Author }): number {
    const nodeId = this.nodeId(input.nodeKey);
    if ((input.dueAt === undefined) === (input.intervalMinutes === undefined)) throw new UserError("give either due_at or interval_minutes");
    const setAt = new Date();
    let due: Date;
    if (input.intervalMinutes !== undefined) {
      due = new Date(setAt.getTime() + input.intervalMinutes * 60_000);
    } else {
      due = new Date(input.dueAt as string);
      if (Number.isNaN(due.getTime())) throw new UserError(`due_at "${input.dueAt}" is not a valid time`);
      if (due.getTime() <= setAt.getTime()) throw new UserError("due_at must be in the future");
    }
    const prior = this.id("SELECT deadline_id AS id FROM v_deadline_current WHERE node_id = ?", nodeId);
    if (prior !== undefined && input.intervalMinutes === undefined) {
      // The same fixed time again is not a change.
      const same = this.db.prepare("SELECT 1 FROM deadline WHERE id = ? AND kind = 'point' AND due_at = ?").get(prior, due.toISOString());
      if (same) return prior;
    }
    const deadlineId = this.run(() => {
      const info = this.db
        .prepare(
          `INSERT INTO deadline (project_id, node_id, kind, due_at, interval_minutes, set_at, author, reason,
             improves_id, improvement_kind, improvement_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.projectId, nodeId, input.intervalMinutes !== undefined ? "interval" : "point",
          due.toISOString(), input.intervalMinutes ?? null, setAt.toISOString(), input.author, input.reason,
          prior ?? null, prior !== undefined ? "supersession" : null, prior !== undefined ? input.reason : null,
        );
      const id = Number(info.lastInsertRowid);
      this.notify("deadline_set", `Deadline on ${input.nodeKey}: due ${due.toISOString()}`, { nodeId, deadlineId: id });
      if (input.author === "human") {
        this.db.prepare("INSERT INTO human_action (project_id, kind, deadline_id) VALUES (?, 'deadline', ?)").run(this.projectId, id);
      }
      return id;
    });
    if (input.author === "human") {
      const act = this.db.prepare("SELECT id, created_at FROM human_action WHERE deadline_id = ?").get(deadlineId) as { id: number; created_at: string };
      this.inbox({ id: act.id, kind: "deadline", project: this.alias(), subject: `deadline:${input.nodeKey}`, comment: input.reason, detail: { due_at: due.toISOString() }, created_at: act.created_at });
    }
    return deadlineId;
  }

  // Run by the server on a timer. Inserts each alert once; the UNIQUE(deadline_id, level) keeps it idempotent.
  /** The next moment a deadline of an unfinished node turns "near" (15 minutes before) or "passed" and has not been alerted yet, or null. */
  nextDeadlineDue(now: Date = new Date()): number | null {
    const rows = this.db.prepare(`SELECT d.deadline_id AS id, d.due_at FROM v_deadline_current d JOIN work_node n ON n.id = d.node_id WHERE n.state <> 'done'`).all() as { id: number; due_at: string }[];
    const has = this.db.prepare("SELECT 1 FROM deadline_alert WHERE project_id = ? AND deadline_id = ? AND level = ?");
    let best: number | null = null;
    for (const r of rows) {
      const due = Date.parse(r.due_at);
      for (const [lv, at] of [["near", due - 15 * 60_000], ["passed", due]] as const) {
        if (at > now.getTime() && !has.get(this.projectId, r.id, lv) && (best === null || at < best)) best = at;
      }
    }
    return best;
  }

  checkDeadlines(now: Date = new Date()): { near: number; passed: number } {
    const rows = this.db
      .prepare(
        `SELECT d.deadline_id AS id, d.node_id, d.set_at, d.due_at, n.key AS node_key FROM v_deadline_current d
         JOIN work_node n ON n.id = d.node_id WHERE n.state <> 'done'`,
      )
      .all() as { id: number; node_id: number; set_at: string; due_at: string; node_key: string }[];
    let near = 0;
    let passed = 0;
    this.run(() => {
      for (const r of rows) {
        const due = Date.parse(r.due_at);
        // Near means within 15 minutes of the due time. (The set time is kept in the history rows, not used here.)
        const window = 15 * 60_000;
        const level = now.getTime() >= due ? "passed" : now.getTime() >= due - window ? "near" : null;
        if (!level) continue;
        const levels = level === "passed" ? ["near", "passed"] : ["near"];
        for (const lv of levels) {
          const info = this.db
            .prepare("INSERT OR IGNORE INTO deadline_alert (project_id, deadline_id, level) VALUES (?, ?, ?)")
            .run(this.projectId, r.id, lv);
          if (info.changes === 1) {
            this.notify(lv === "passed" ? "deadline_passed" : "deadline_near", `Deadline ${lv} on ${r.node_key} (due ${r.due_at})`, { nodeId: r.node_id, deadlineId: r.id });
            if (lv === "passed") passed++;
            else near++;
          }
        }
      }
    });
    return { near, passed };
  }

  // ---------- presence, human actions, visits ----------

  heartbeat(role: "agent" | "monitor" | "ui", label: string): void {
    this.db
      .prepare(
        `INSERT INTO presence (project_id, role, label, last_seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, role, label) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      )
      .run(this.projectId, role, label, ISO());
  }

  ackHumanAction(id: number): void {
    const info = this.db
      .prepare("UPDATE human_action SET acked_at = ? WHERE id = ? AND project_id = ? AND acked_at IS NULL")
      .run(ISO(), id, this.projectId);
    if (info.changes === 0) throw new UserError(`human action ${id} is unknown or already acknowledged`);
  }

  pendingHumanActions(): Record<string, unknown>[] {
    const rows = this.db
      .prepare(
        `SELECT h.id, h.kind, h.created_at,
           COALESCE(e.comment, nc.comment) AS comment, dd.key AS decision_key, ncn.key AS control_node, nug.key AS nudge_graph, nun.key AS nudge_node,
           r.other_text AS other_text, od.key AS open_key,
           (SELECT json_group_array(o.label) FROM decision_reply_option ro JOIN open_decision_option o ON o.id = ro.option_id
              WHERE ro.reply_id = r.id) AS options,
           dl.due_at AS due_at, dn.key AS deadline_node, dl.interval_minutes AS interval_minutes,
           ld.decision_items AS deleted_items, ld.mode AS deleted_mode, ps.text AS prompt_text, pt.key AS prompt_key
         FROM human_action h
         LEFT JOIN decision_event e ON e.id = h.decision_event_id
         LEFT JOIN decision dd ON dd.id = e.decision_id
         LEFT JOIN decision_reply r ON r.id = h.decision_reply_id
         LEFT JOIN open_decision od ON od.id = r.open_decision_id
         LEFT JOIN deadline dl ON dl.id = h.deadline_id
         LEFT JOIN work_node dn ON dn.id = dl.node_id
         LEFT JOIN node_control_event nc ON nc.id = h.node_control_event_id
         LEFT JOIN work_node ncn ON ncn.id = nc.node_id
         LEFT JOIN nudge nu ON nu.id = h.nudge_id
         LEFT JOIN work_graph nug ON nug.id = nu.work_graph_id
         LEFT JOIN work_node nun ON nun.id = nu.node_id
         LEFT JOIN log_deletion ld ON ld.id = h.log_deletion_id
         LEFT JOIN prompt_send ps ON ps.id = h.prompt_send_id
         LEFT JOIN prompt_template pt ON pt.id = ps.prompt_id
         WHERE h.project_id = ? AND h.acked_at IS NULL ORDER BY h.id`,
      )
      .all(this.projectId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      created_at: r.created_at,
      subject:
        r.decision_key ? `decision:${r.decision_key}` : r.open_key ? `open_decision:${r.open_key}` : r.deadline_node ? `deadline:${r.deadline_node}` : r.control_node ? `node:${r.control_node}` : r.nudge_graph ? `graph:${r.nudge_graph}` : r.nudge_node ? `node:${r.nudge_node}` : r.kind === "log_deleted" ? "activity:deleted-decision-notices" : r.kind === "prompt" ? `prompt:${r.prompt_key}` : "priority",
      comment: r.kind === "nudge" ? "Complete faster" : r.kind === "prompt" ? (r.prompt_text as string) : r.kind === "log_deleted" ? `Deleted decision notices (${r.deleted_mode})` : (r.comment ?? ""),
      deleted_notices: r.deleted_items ? JSON.parse(r.deleted_items as string) : undefined,
      other: r.other_text ?? null,
      options: r.options ? JSON.parse(r.options as string) : [],
      due_at: r.due_at ?? null,
    }));
  }

  // Notifications about decisions and the human's open questions; every other kind is a status log the human may clear.
  static readonly DECISION_KINDS = ["decision_made", "decision_changed", "decision_paused", "decision_resumed", "decision_rejected", "open_decision", "human_reply"] as const;

  deleteNotifications(ids: number[]): number {
    if (!ids.length) return 0;
    if (ids.length > 1000) throw new UserError("delete at most 1000 notifications at once");
    const marks = ids.map(() => "?").join(", ");
    return this.removeNotifications("selected", `id IN (${marks})`, ids);
  }

  clearNonDecisionNotifications(): number {
    const kinds = Store.DECISION_KINDS.map(() => "?").join(", ");
    return this.removeNotifications("non_decision", `kind NOT IN (${kinds}) AND decision_id IS NULL AND open_decision_id IS NULL`, [...Store.DECISION_KINDS]);
  }

  // Deletes notification rows. When any removed row was about a decision or an open question, the agent is told:
  // a human action (kind log_deleted) plus the inbox line and channel message, listing what was removed.
  private removeNotifications(mode: "selected" | "non_decision", where: string, params: unknown[]): number {
    const decisionKinds = Store.DECISION_KINDS.map(() => "?").join(", ");
    const result = this.run(() => {
      const aboutDecisions = this.db
        .prepare(
          `SELECT n.id, n.kind, n.message, d.key AS decision, od.key AS open_decision FROM notification n
           LEFT JOIN decision d ON d.id = n.decision_id LEFT JOIN open_decision od ON od.id = n.open_decision_id
           WHERE n.project_id = ? AND (${where.replace(/\b(id|kind|decision_id|open_decision_id)\b/g, "n.$1")})
             AND (n.kind IN (${decisionKinds}) OR n.decision_id IS NOT NULL OR n.open_decision_id IS NOT NULL)`,
        )
        .all(this.projectId, ...params, ...Store.DECISION_KINDS) as { id: number; kind: string; message: string; decision: string | null; open_decision: string | null }[];
      const removed = this.db.prepare(`DELETE FROM notification WHERE project_id = ? AND (${where})`).run(this.projectId, ...params).changes;
      if (!aboutDecisions.length) return { removed, actionId: null as number | null, items: aboutDecisions };
      const del = this.db
        .prepare("INSERT INTO log_deletion (project_id, mode, removed, decision_items) VALUES (?, ?, ?, ?)")
        .run(this.projectId, mode, removed, JSON.stringify(aboutDecisions));
      const act = this.db.prepare("INSERT INTO human_action (project_id, kind, log_deletion_id) VALUES (?, 'log_deleted', ?)").run(this.projectId, Number(del.lastInsertRowid));
      return { removed, actionId: Number(act.lastInsertRowid), items: aboutDecisions };
    });
    if (result.actionId !== null) {
      const row = this.db.prepare("SELECT created_at FROM human_action WHERE id = ?").get(result.actionId) as { created_at: string };
      const keys = [...new Set(result.items.map((i) => i.decision ?? i.open_decision).filter(Boolean))];
      this.inbox({
        id: result.actionId, kind: "log_deleted", project: this.alias(),
        subject: keys.length ? keys.map((k) => `decision:${k}`).join(", ") : "decision notices",
        comment: `The human deleted ${result.items.length} decision notice${result.items.length === 1 ? "" : "s"} from the activity box`,
        detail: { request: "log_deleted", mode, removed: result.removed, notices: result.items.map((i) => ({ kind: i.kind, message: i.message, decision: i.decision, open_decision: i.open_decision })) },
        created_at: row.created_at,
      });
    }
    return result.removed;
  }

  markSeen(): void {
    const through = (this.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM notification WHERE project_id = ?").get(this.projectId) as { m: number }).m;
    this.db.prepare("INSERT INTO visit (project_id, seen_through) VALUES (?, ?)").run(this.projectId, through);
  }

  // ---------- search ----------

  search(query: string): { kind: string; ref_id: string; body: string }[] {
    const terms = query.split(/\s+/).map((t) => t.replace(/[^\p{L}\p{N}_-]/gu, "")).filter((t) => t.length > 0).slice(0, 12);
    if (terms.length === 0) return [];
    const match = terms.map((t) => `"${t}"*`).join(" ");
    const rows = this.db
      .prepare("SELECT kind, ref_id, body FROM search_index WHERE search_index MATCH ? ORDER BY rank LIMIT 50")
      .all(match) as { kind: string; ref_id: string; body: string }[];
    // A comment hit opens the node or decision it was written on.
    return rows.map((r) => {
      if (r.kind !== "comment") return r;
      const c = this.db.prepare("SELECT node_id, decision_id FROM comment WHERE id = ?").get(Number(r.ref_id)) as { node_id: number | null; decision_id: number | null } | undefined;
      if (c?.node_id) return { kind: "node", ref_id: String(c.node_id), body: r.body };
      if (c?.decision_id) return { kind: "decision", ref_id: String(c.decision_id), body: r.body };
      return r;
    });
  }

  // ---------- ids for agents: graphs, nodes, checklist items and decisions are found by search and recalled by UUID; the key is only their name ----------

  /** The key (name) behind a UUID of the given kind. Refuses a UUID that is not in this project. */
  keyOfUuid(kind: "graph" | "node" | "decision" | "open_decision" | "sheet" | "plan", id: string): string {
    const table = { graph: "work_graph", node: "work_node", decision: "decision", open_decision: "open_decision", sheet: "sheet", plan: "plan_item" }[kind];
    const row = this.db.prepare(`SELECT key FROM ${table} WHERE project_id = ? AND uuid = ?`).get(this.projectId, id) as { key: string } | undefined;
    if (!row) throw new UserError(`no ${kind.replace("_", " ")} with id ${id} in project ${this.alias()}; find ids with search_${kind === "graph" || kind === "node" || kind === "sheet" || kind === "plan" ? "graph" : "decisions"}`);
    return row.key;
  }

  itemOfUuid(id: string): { nodeKey: string; itemKey: string } {
    const row = this.db.prepare("SELECT n.key AS nodeKey, c.key AS itemKey FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE c.project_id = ? AND c.uuid = ?").get(this.projectId, id) as { nodeKey: string; itemKey: string } | undefined;
    if (!row) throw new UserError(`no checklist item with id ${id} in project ${this.alias()}; find ids with search_graph`);
    return row;
  }

  uuidOf(kind: "graph" | "node" | "item" | "decision" | "open_decision" | "sheet" | "plan", key: string, nodeKey?: string): string {
    const q: Record<string, string> = {
      graph: "SELECT uuid FROM work_graph WHERE project_id = ? AND key = ?",
      node: "SELECT uuid FROM work_node WHERE project_id = ? AND key = ?",
      decision: "SELECT uuid FROM decision WHERE project_id = ? AND key = ? AND improves_id IS NULL",
      open_decision: "SELECT uuid FROM open_decision WHERE project_id = ? AND key = ?",
      sheet: "SELECT uuid FROM sheet WHERE project_id = ? AND key = ?",
      plan: "SELECT uuid FROM plan_item WHERE project_id = ? AND key = ?",
      item: "SELECT c.uuid FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE c.project_id = ? AND c.key = ? AND n.key = ?",
    };
    const row = (kind === "item" ? this.db.prepare(q.item!).get(this.projectId, key, nodeKey) : this.db.prepare(q[kind]!).get(this.projectId, key)) as { uuid: string } | undefined;
    if (!row) throw new UserError(`${kind} "${key}" not found in project ${this.alias()}`);
    return row.uuid;
  }

  private like(q: string | undefined): string { return `%${(q ?? "").trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`; }

  /** Decisions by name, question, text or reason; no key word lists them all. Every row carries the id other tools take. */
  searchDecisions(keyWord: string | undefined, page: number, pageSize = 20): unknown {
    const l = this.like(keyWord);
    const rows = this.db.prepare(
      `SELECT * FROM (
         SELECT d.uuid AS id, d.key AS name, 'recorded' AS kind, 'recorded' AS state,
           (SELECT h.text FROM decision h WHERE h.project_id = d.project_id AND h.key = d.key ORDER BY h.id DESC LIMIT 1) AS text,
           (SELECT h.why FROM decision h WHERE h.project_id = d.project_id AND h.key = d.key ORDER BY h.id DESC LIMIT 1) AS why, d.created_at
         FROM decision d WHERE d.project_id = ? AND d.improves_id IS NULL
         UNION ALL
         SELECT od.uuid, od.key, 'question', CASE WHEN EXISTS (SELECT 1 FROM decision_reply r WHERE r.open_decision_id = od.id) THEN 'settled' ELSE 'open' END,
           od.question, '', od.created_at
         FROM open_decision od WHERE od.project_id = ?
       ) WHERE (name LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\' OR why LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    ).all(this.projectId, this.projectId, l, l, l, pageSize + 1, Math.max(0, page - 1) * pageSize) as unknown[];
    return { page, results: rows.slice(0, pageSize), has_more: rows.length > pageSize };
  }

  /** Graphs, work nodes and checklist items by name, title or description; no key word lists them all. */
  searchGraph(keyWord: string | undefined, page: number, pageSize = 20, status?: "open" | "done", kind?: string): unknown {
    const l = this.like(keyWord);
    // status applies to work nodes and tasks only: open = not done, done = done. Other kinds are left out when it is set.
    const extra = (status ? " AND kind IN ('node','item') AND state " + (status === "done" ? "=" : "!=") + " 'done'" : "") + (kind ? " AND kind = ?" : "");
    const rows = this.db.prepare(
      `SELECT * FROM (
         SELECT g.uuid AS id, 'graph' AS kind, g.key AS name, g.title AS title, '' AS parent, CASE WHEN EXISTS (SELECT 1 FROM graph_link l WHERE l.from_graph_id = g.id OR l.to_graph_id = g.id) THEN 'linked' ELSE 'not linked' END AS state FROM work_graph g WHERE g.project_id = ?
         UNION ALL
         SELECT sh.uuid, 'sheet', sh.key, sh.title, '', '' FROM sheet sh WHERE sh.project_id = ?
         UNION ALL
         SELECT pi.uuid, 'plan', pi.key, pi.title, '', (SELECT CAST(percent AS TEXT) || '% weight ' || pi.weight FROM v_plan_progress pp WHERE pp.plan_item_id = pi.id) FROM plan_item pi WHERE pi.project_id = ?
         UNION ALL
         SELECT n.uuid, 'node', n.key, n.title, g.uuid, n.state FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.project_id = ?
         UNION ALL
         SELECT c.uuid, 'item', c.key, c.title, n.uuid,
           CASE WHEN (SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id) = 1 THEN 'done' ELSE 'pending' END
         FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE c.project_id = ?
       ) WHERE (name LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')${extra} ORDER BY CASE kind WHEN 'graph' THEN 0 WHEN 'sheet' THEN 1 WHEN 'plan' THEN 2 WHEN 'node' THEN 3 ELSE 4 END, name LIMIT ? OFFSET ?`,
    ).all(this.projectId, this.projectId, this.projectId, this.projectId, this.projectId, l, l, ...(kind ? [kind] : []), pageSize + 1, Math.max(0, page - 1) * pageSize) as unknown[];
    return { page, results: rows.slice(0, pageSize), has_more: rows.length > pageSize };
  }

  /**
   * The work nodes to tackle next, filtered by label. Order: state (active, pending, blocked, paused, done), then nodes whose upstream work is finished (ready)
   * before those still waiting, then nodes outside the Optional queue before queued ones, then creation order. A graph's place on the Linked Graphs chain is not part of this order (priority was dropped, ).
   * Reads only. Which nodes are active is the caller's own claim, and it shapes this order, so the answer says how many are active.
   */
  filterNodes(a: { states?: NodeState[]; tag?: string; graph?: string; blocker_kind?: BlockerKind; optional?: boolean; page?: number }, pageSize = 20): unknown {
    const states = a.states?.length ? a.states : (["active", "pending"] as NodeState[]);
    const where: string[] = ["n.project_id = ?", `n.state IN (${states.map(() => "?").join(",")})`];
    const args: unknown[] = [this.projectId, ...states];
    if (a.tag !== undefined) { where.push("EXISTS (SELECT 1 FROM node_tag nt JOIN system_tag t ON t.id = nt.system_tag_id WHERE nt.node_id = n.id AND t.name = ?)"); args.push(a.tag); }
    if (a.graph !== undefined) { where.push("g.uuid = ?"); args.push(a.graph); }
    if (a.blocker_kind !== undefined) { where.push("EXISTS (SELECT 1 FROM blocker b WHERE b.node_id = n.id AND b.closed_at IS NULL AND b.kind = ?)"); args.push(a.blocker_kind); }
    if (a.optional !== undefined) where.push(`${a.optional ? "" : "NOT "}EXISTS (SELECT 1 FROM v_optional_queue q WHERE q.node_id = n.id)`);
    const page = Math.max(1, a.page ?? 1);
    const rows = this.db.prepare(
      `SELECT n.uuid AS id, n.key AS name, n.title AS title, n.state AS state, g.uuid AS graph, g.key AS graph_name,
         (SELECT group_concat(t.name, ',') FROM node_tag nt JOIN system_tag t ON t.id = nt.system_tag_id WHERE nt.node_id = n.id) AS tags,
         (SELECT b.kind FROM blocker b WHERE b.node_id = n.id AND b.closed_at IS NULL ORDER BY b.id LIMIT 1) AS blocker,
         EXISTS (SELECT 1 FROM v_optional_queue q WHERE q.node_id = n.id) AS optional,
         (SELECT COUNT(*) FROM checklist_item c WHERE c.node_id = n.id AND COALESCE((SELECT done FROM v_checklist_status v WHERE v.checklist_item_id = c.id), 0) <> 1) AS open_tasks,
         NOT EXISTS (SELECT 1 FROM work_edge e JOIN work_node u ON u.id = e.from_node_id WHERE e.to_node_id = n.id AND u.state <> 'done') AS ready
       FROM work_node n JOIN work_graph g ON g.id = n.graph_id
       WHERE ${where.join(" AND ")}
       ORDER BY CASE n.state WHEN 'active' THEN 0 WHEN 'pending' THEN 1 WHEN 'blocked' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END,
                ready DESC, optional ASC, n.id
       LIMIT ? OFFSET ?`,
    ).all(...args, pageSize + 1, (page - 1) * pageSize) as { id: string; name: string; title: string; state: string; graph: string; graph_name: string; tags: string | null; blocker: string | null; optional: number; open_tasks: number; ready: number }[];
    const activeTotal = (this.db.prepare("SELECT COUNT(*) AS n FROM work_node WHERE project_id = ? AND state = 'active'").get(this.projectId) as { n: number }).n;
    return {
      page, active_total: activeTotal,
      ...(activeTotal > 3 ? { note: `${activeTotal} nodes are active. Active nodes are listed first, so too many of them dilute the order: set only the nodes being worked on right now to active and the rest to pending.` } : {}),
      results: rows.slice(0, pageSize).map((r) => ({ id: r.id, name: r.name, title: r.title, state: r.state, graph: r.graph, graph_name: r.graph_name, tags: r.tags ? r.tags.split(",") : [], blocker: r.blocker, optional: r.optional === 1, open_tasks: r.open_tasks, ready: r.ready === 1 })),
      has_more: rows.length > pageSize,
    };
  }

  /** What the human still has to answer, and what they have answered: each question with the options they chose. */
  humanDecisions(): unknown {
    const qs = this.db.prepare("SELECT od.id AS rid, od.uuid AS id, od.key AS name, od.question, od.created_at, r.id AS reply_id, r.other_text, r.created_at AS answered_at FROM open_decision od LEFT JOIN decision_reply r ON r.open_decision_id = od.id WHERE od.project_id = ? AND (od.responder = 'human' OR r.id IS NOT NULL) ORDER BY od.id DESC LIMIT 101").all(this.projectId) as { rid: number; id: string; name: string; question: string; created_at: string; reply_id: number | null; other_text: string | null; answered_at: string | null }[];
    const opts = (rid: number) => (this.db.prepare("SELECT label FROM open_decision_option WHERE open_decision_id = ? ORDER BY ordinal").all(rid) as { label: string }[]).map((o) => o.label);
    const chosen = (reply: number) => (this.db.prepare("SELECT o.label FROM decision_reply_option ro JOIN open_decision_option o ON o.id = ro.option_id WHERE ro.reply_id = ?").all(reply) as { label: string }[]).map((o) => o.label);
    const more = qs.length > 100;
    qs.length = Math.min(qs.length, 100);
    const open = qs.filter((q) => q.reply_id === null).map((q) => ({ id: q.id, name: q.name, question: q.question, options: opts(q.rid), asked_at: q.created_at }));   // questions addressed to the Creator are in get_agent_open_questions
    const settled = qs.filter((q) => q.reply_id !== null).map((q) => ({ id: q.id, name: q.name, question: q.question, chosen: chosen(q.reply_id!), other: q.other_text, answered_at: q.answered_at }));
    return { open, settled, has_more: more };
  }
}

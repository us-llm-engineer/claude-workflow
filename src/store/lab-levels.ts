// The three-level harness, store side: Graph-nodes, Variants, loops with descriptions, Reading references, the build-plan flag and the report the page shows.
import type { Store } from "./store.js";
import { UserError } from "../util/errors.js";
import { ADDRESS_HELP, budgetOf, checkAddress, depthOf, graphViolations, loadGraph, readCommand, readingsRule, refuseAsUser, scopeOf, type ScopeKind } from "../lab/three-level.js";
import { assertConfirmed, assertHumanExtraction } from "./qr-confirm.js";
import { isDecisionNode } from "./decision-node.js";
import { ensureVersion } from "./graph-versions.js";
import { recordAttempt, holderOf, recomputeReadings } from "./reading-attempts.js";
import { assertOneTask, readableByToken, revokeWhenAllRead } from "./node-reads.js";


export class LabLevels {
  constructor(private readonly s: Store) {}
  private get db() { return this.s.db; }
  private get pid() { return this.s.projectId; }

  private graph(key: string): { id: number } {
    const r = this.db.prepare("SELECT id FROM work_graph WHERE project_id = ? AND key = ?").get(this.pid, key) as { id: number } | undefined;
    if (!r) throw new UserError(`graph "${key}" not found`);
    return r;
  }
  private node(key: string): { id: number; graph_id: number; graph: string } {
    const r = this.db.prepare("SELECT n.id, n.graph_id, g.key AS graph FROM work_node n JOIN work_graph g ON g.id = n.graph_id WHERE n.project_id = ? AND n.key = ?").get(this.pid, key) as { id: number; graph_id: number; graph: string } | undefined;
    if (!r) throw new UserError(`node "${key}" not found`);
    return r;
  }

  /** Flag an ordinary graph as a Build plan graph that follows the three-level rules. */
  setBuildPlan(graphKey: string, budget: number): void {
    if (![1, 2, 4].includes(budget)) throw new UserError("the Research Budget is one, two or four loops");
    const g = this.graph(graphKey);
    if (this.db.prepare("SELECT 1 FROM lab_graph WHERE graph_id = ?").get(g.id)) throw new UserError(`graph "${graphKey}" is already an Original-idea, Idea-implementation or Experiment graph`);
    refuseAsUser(() => this.db.prepare("INSERT INTO lab_build_plan (graph_id, project_id, loop_budget) VALUES (?, ?, ?) ON CONFLICT(graph_id) DO UPDATE SET loop_budget = excluded.loop_budget").run(g.id, this.pid, budget));   // a graph that breaks the layer rules cannot become a Build plan (migration 075)
  }

  setLoopBudget(graphKey: string, budget: number): void {
    if (![1, 2, 4].includes(budget)) throw new UserError("the loop budget is one, two or four loops");
    const g = this.graph(graphKey);
    const depth = depthOf(loadGraph(this.db, g.id, 1)), lc = this.s.loopLayerCap(), need = Math.max(1, Math.ceil(depth / lc));   // loops are derived from layers: the graph needs as many loops as its depth fills
    if (budget < need) throw new UserError(`the graph has ${depth} layers, which fill ${need} loop${need === 1 ? "" : "s"} of ${lc} layers; the budget cannot drop below ${need}`);
    if (this.db.prepare("UPDATE lab_graph SET loop_budget = ? WHERE graph_id = ?").run(budget, g.id).changes) return;
    if (this.db.prepare("UPDATE lab_build_plan SET loop_budget = ? WHERE graph_id = ?").run(budget, g.id).changes) return;
    this.db.prepare("INSERT INTO lab_graph_budget (graph_id, project_id, loop_budget) VALUES (?, ?, ?) ON CONFLICT(graph_id) DO UPDATE SET loop_budget = excluded.loop_budget").run(g.id, this.pid, budget);
  }

  /** Creating an atomic task: its Reading references, all or nothing. a task MAY be born with none (an extraction needs an owner task first, so
   *  requiring references at birth would be circular), but a task with no Reading reference of its own is never accepted as done, in any graph (gateTick). */
  createTask(nodeKey: string, key: string, title: string, references: { address: string; title: string }[] | undefined, by: string): { id: number; reopened: boolean; readings: number[] } {
    this.node(nodeKey);   // the node must exist
    const seen = new Set<string>(); for (const r of references ?? []) { if (seen.has(r.address)) throw new UserError(`references names ${r.address} twice`); seen.add(r.address); }
    return this.db.transaction(() => {
      const t = this.s.upsertChecklistItemFull(nodeKey, key, title);
      return { ...t, readings: (references ?? []).map((r) => this.addReading(nodeKey, key, r.address, r.title, by)) };
    })();
  }

  addReading(nodeKey: string, itemKey: string, address: string, title: string, by: string, fillsGap?: number): number {
    const n = this.node(nodeKey);
    const item = this.db.prepare("SELECT id FROM checklist_item WHERE node_id = ? AND key = ?").get(n.id, itemKey) as { id: number } | undefined;
    if (!item) throw new UserError(`node "${nodeKey}" has no atomic task "${itemKey}": a Reading reference belongs to an atomic task (upsert_checklist_item first)`);
    checkAddress(this.db, this.pid, address);
    assertConfirmed(address);   // an address qr does not know is never committed as a Reading reference
    if (isDecisionNode(this.s, n.id)) assertHumanExtraction(address);   // a Decision node shows only the human's own words
    assertOneTask(this.s, address, item.id);   // strict projects: one reference, one task
    const gap = fillsGap === undefined ? undefined : this.db.prepare("SELECT id, closed_at FROM lab_reading_gap WHERE id = ? AND checklist_item_id = ?").get(fillsGap, item.id) as { id: number; closed_at: string | null } | undefined;
    if (fillsGap !== undefined && !gap) throw new UserError(`task "${itemKey}" of node "${nodeKey}" has no gap ${fillsGap}`);
    if (gap?.closed_at) throw new UserError(`gap ${fillsGap} is already filled`);
    const old = this.db.prepare("SELECT id FROM lab_reading WHERE checklist_item_id = ? AND address = ?").get(item.id, address) as { id: number } | undefined;
    const id = old ? old.id : Number(this.db.prepare("INSERT INTO lab_reading (project_id, checklist_item_id, node_id, address, title, added_by) VALUES (?, ?, ?, ?, ?, ?)").run(this.pid, item.id, n.id, address, title, by).lastInsertRowid);
    if (gap) this.db.prepare("UPDATE lab_reading_gap SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), filled_by_reading_id = ? WHERE id = ?").run(id, gap.id);
    return id;
  }

  /** A gap in the Reading references of a task (shown in red): what is still missing. It is not a reference: it is never read or ticked, blocks nothing and counts toward nothing. */
  addGap(nodeKey: string, itemKey: string, title: string, by: string): number {
    const n = this.node(nodeKey);
    const item = this.db.prepare("SELECT id FROM checklist_item WHERE node_id = ? AND key = ?").get(n.id, itemKey) as { id: number } | undefined;
    if (!item) throw new UserError(`node "${nodeKey}" has no atomic task "${itemKey}": a gap belongs to an atomic task (upsert_checklist_item first)`);
    const open = this.db.prepare("SELECT id FROM lab_reading_gap WHERE checklist_item_id = ? AND title = ? AND closed_at IS NULL").get(item.id, title) as { id: number } | undefined;
    if (open) return open.id;
    return Number(this.db.prepare("INSERT INTO lab_reading_gap (project_id, checklist_item_id, node_id, title, added_by) VALUES (?, ?, ?, ?, ?)").run(this.pid, item.id, n.id, title, by).lastInsertRowid);
  }

  /** The agent says it read a reference. The answer reminds it to re-read through qr before working on the item. */
  /** `readers`: the names the caller's reads are recorded under (its session id, else its label). a tick without a real read is wrong. A quick-read reference is
   *  ticked only when the page holds a live read of it by the caller (reading_attempt, written by the read event; a compaction makes it obsolete). Address kinds that send no read
   *  event (url:, node:, idea:, stack:) cannot be checked this way and are ticked on the caller's word, as before. */
  tickReading(id: number, by: string, readers: string[] = [by]): { id: number; address: string; reminder: string } {
    const r = this.db.prepare("SELECT r.id, r.address FROM lab_reading r WHERE r.project_id = ? AND r.id = ?").get(this.pid, id) as { id: number; address: string } | undefined;
    if (!r) throw new UserError(`Reading reference ${id} not found`);
    assertConfirmed(r.address);   // a reference whose extraction qr no longer knows cannot be ticked
    const again = `Before you work on this item, read it again: ${readCommand(r.address)}. A passage that moved or changed fails loudly there.`;
    if (r.address.startsWith("qr:")) {
      const names = [...new Set(readers.filter(Boolean))];
      const read = names.length > 0 && !!this.db.prepare(`SELECT 1 FROM reading_attempt WHERE reading_id = ? AND state = 'read' AND reader IN (${names.map(() => "?").join(",")})`).get(id, ...names);
      if (!read) throw new UserError(`Refused: you have not read this Reading reference, so it cannot be ticked. Nothing was changed. What to do: ${readCommand(r.address)} (the quick-read \`read\` tool; \`verify\` does not count). The read itself marks it read. A read from before the reference was added, or from before your last compaction, does not count.`);
      const node = (this.db.prepare("SELECT node_id FROM lab_reading WHERE id = ?").get(id) as { node_id: number }).node_id;
      const holder = holderOf(this.db, this.pid, node);
      if (holder !== null && !names.includes(holder)) { recomputeReadings(this.db, this.pid, [id]); return { ...r, reminder: `Your read is recorded. This task is held by another session, so the reference counts as read for it only once that session reads it. ${again}` }; }
    }
    this.db.prepare("UPDATE lab_reading SET read_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), read_by = ? WHERE id = ?").run(by, id);
    return { ...r, reminder: again };
  }

  /** quick-read says an exact read happened. Marks every still-unread Reading reference with this address as read by `by`; returns how many. */
  markReadByAddress(address: string, by: string): number {
    // a read is an attempt of THE READER; the reference counts as read only for its task's current holder (reading-attempts.ts).
    // the plan (strict projects only): a read counts only through a live fetch_node_details token, for completable tasks; the token expires once all are read.
    const only = readableByToken(this.s, address, by);
    const n = recordAttempt(this.db, this.pid, address, by, only ?? undefined);
    if (only) revokeWhenAllRead(this.s, only, by);
    return n;
  }

  /** The Reading references of a Work item, grouped under the atomic task that owns each. A task with none shows an empty list; a node with no task shows no task. */
  listReadings(nodeKey: string): { task: string; title: string; readings: { id: number; address: string; title: string; read: boolean; read_again: string }[]; gaps: { id: number; title: string }[] }[] {
    const n = this.node(nodeKey);
    const tasks = this.db.prepare("SELECT id, key, title, uuid FROM checklist_item WHERE node_id = ? ORDER BY id").all(n.id) as { id: number; key: string; title: string; uuid: string }[];
    return tasks.map((t) => ({
      task: t.uuid, title: t.title,
      readings: (this.db.prepare("SELECT id, address, title, read_at FROM lab_reading WHERE checklist_item_id = ? ORDER BY id").all(t.id) as { id: number; address: string; title: string; read_at: string | null }[])
        .map((r) => ({ id: r.id, address: r.address, title: r.title, read: r.read_at !== null, read_again: readCommand(r.address) })),
      gaps: this.db.prepare("SELECT id, title FROM lab_reading_gap WHERE checklist_item_id = ? AND closed_at IS NULL ORDER BY id").all(t.id) as { id: number; title: string }[],
    }));
  }

  /** What the page shows about a graph: its kind, loops with their descriptions, the rule violations as they stand, and the Reading references count. */
  report(graphKey: string): unknown {
    const g = this.graph(graphKey), sc = scopeOf(this.db, g.id);
    if (!sc) return { graph: graphKey, three_level: null, loop_budget: budgetOf(this.db, g.id), loops: this.db.prepare("SELECT loop, description FROM lab_loop WHERE graph_id = ? ORDER BY loop").all(g.id), violations: graphViolations(this.db, g.id).map((v) => ({ rule: v.rule, message: v.message })) };
    return {
      graph: graphKey, three_level: sc.kind, loop_budget: sc.budget,
      loops: this.db.prepare("SELECT loop, description FROM lab_loop WHERE graph_id = ? ORDER BY loop").all(g.id),
      violations: graphViolations(this.db, g.id).map((v) => ({ rule: v.rule, message: v.message })),
      readings: readingsRule(this.db, g.id), address_help: ADDRESS_HELP,
    };
  }
}

// The Decision node.
// A Decision node is a Work node marked in decision_node. Its Reading references can only be extractions of human-prompt or human-interview sources, so what it shows in the Web UI is the human's own words.
import { UserError } from "../util/errors.js";
import { assertHumanExtraction } from "./qr-confirm.js";
import type { Store } from "./store.js";

export function isDecisionNode(s: Store, nodeId: number): boolean {
  return !!s.db.prepare("SELECT 1 FROM decision_node WHERE node_id = ?").get(nodeId);
}

/** Mark a node as a Decision node. Every Reading reference it already has must be a human extraction; the node keeps being marked once. */
export function markDecisionNode(s: Store, nodeKey: string, by: string): void {
  const n = s.db.prepare("SELECT id FROM work_node WHERE project_id = ? AND key = ?").get(s.projectId, nodeKey) as { id: number } | undefined;
  if (!n) throw new UserError(`Work node "${nodeKey}" not found`);
  for (const r of s.db.prepare("SELECT address FROM lab_reading WHERE node_id = ?").all(n.id) as { address: string }[]) assertHumanExtraction(r.address);
  s.db.prepare("INSERT OR IGNORE INTO decision_node (node_id, project_id, marked_by) VALUES (?, ?, ?)").run(n.id, s.projectId, by.slice(0, 120));
}

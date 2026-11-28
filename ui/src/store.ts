// Page state and the shapes of the JSON from src/store/read.ts and src/http/app.ts.
import { api } from "./dom.js";

export interface PlanItem { id: number; key: string; title: string; weight: number; percent: number; graphs: string[] }
export interface Graph { id: number; key: string; title: string; description: string; rank: number | null; percent: number; soon_percent?: number; node_count: number; lab_kind?: "original_idea" | "idea_implementation" | "experiment" | null; three_level?: "idea_implementation" | "experiment" | "build_plan" | null; loop_budget?: number | null; loops?: { loop: number; description: string }[]; rules?: { rule: string; message: string; nodes: string[] }[]; readings?: { have: number; items: number } }
export interface AttemptNote { body: string; at: string }
export interface WorkNode {
  id: number; key: string; title: string; description: string; state: string; graph: string; recovery: number; lab_node_kind?: "experiment" | "other" | null; ref_count?: number; image_count?: number; conclusion?: "warning" | "suspicious" | "verified" | null; sub_count?: number;
  loop?: number; embeds?: string | null; variant?: { node: string; invariant: string } | null; sub_graphs?: string[];
  percent: number; items: number; done_items: number; soon?: string | null; tags: string[]; last_activity: string;
  latest_attempt: { number: number; total: number; entries: AttemptNote[] } | null;
  red: { reason: string; kind?: string }[]; marks: { decision: string; state: string }[];
  /**: the open fault of a strict node, a commit rewrote more than 65% of an earlier Green diff. */
  /**: undecided Definition events on the node; every path below it is blocked until they are decided. */
  reflections_pending?: number;
  fault?: { share_pct: number; green_sha: string; commit_sha: string; green_node: string; opened_at: string } | null;
  deadline: { kind: string; due_at: string; set_at: string } | null;
}
export interface OpenDecision {
  id: number; key: string; question: string; multi_select: number; allow_other: number; recommended_option_id: number | null;
  /** Who responds (read-only on the page), who asked, and the optional gap this question is about. */
  responder?: "human" | "creator"; asked_by?: "creator" | "worker" | "peer";
  research_at?: string | null; gap_kind?: "reading" | "test_report" | null; gap_note?: string; gap_node?: string | null; gap_node_title?: string | null; gap_graph?: string | null;
  options: { id: number; ordinal: number; label: string; description: string }[];
}
export interface Decision { id: number; key: string; text: string; why: string; state: string; scope: string[]; last_comment: string | null }
export interface Conclusion {
  id: number; node: string; node_title: string; graph: string; text: string; confidence: "warning" | "suspicious" | "verified"; created_at: string; created_by: string;
  readings: { address: string; title: string }[]; retries: number; retries_needed: number; given_up: { reason: string; at: string; by: string } | null;
  history: { id: number; node: string; node_title: string; confidence: "warning" | "suspicious" | "verified"; created_at: string; current: boolean }[];
}
export interface ReadTouch { at: string; peer: string | null; verb: string; ok: boolean }
export interface Reading { id: number; address: string; title: string; read: number | boolean; trace?: ReadTouch[] }
export interface ReadingGap { id: number; title: string }
export interface Step { node: string; key: string; title: string; done: number; evidence: number; readings?: Reading[]; gaps?: ReadingGap[] }
export interface Note {
  id: number; kind: string; message: string; created_at: string; is_new: boolean;
  node_id: number | null; decision_id: number | null; open_decision_id: number | null;
}

/** A tab on the right edge of the diagram: a saved set of work graphs. No graphs = every graph. */
export interface Sheet { key: string; title: string; ordinal: number; percent: number; soon_percent?: number; graphs: string[] }

export interface Overview {
  channel: { bound: boolean; waiting: number; problem: string | null };
  decisionLinks: { src: string; dst: string }[];
  /** Recovery pointers: a recovery node (src key) points into a build-plan node (dst key). */
  targets: { src: string; dst: string }[];
  /** Links between whole graphs: an edge between two graph boxes. */
  graphLinks: { src: string; dst: string; note: string }[];
  ideaDrafts?: string[];
  peers?: { graph: string; peer: string; status: string }[];
  edgeReports?: { src: string; dst: string; text: string; pass: boolean }[];
  /** Recovery progress, kept apart from the build percent. */
  recovery: { nodes: number; percent: number };
  id: string;
  title: string;
  build: number;
  build_soon?: number;
  plan: PlanItem[];
  sheets: Sheet[];
  graphs: Graph[];
  nodes: WorkNode[];
  edges: { src: string; dst: string; reason?: string | null }[];
  tags: { id: number; name: string; kind: string }[];
  openDecisions: OpenDecision[];
  /** Questions the Creator answered itself (newest first); the human may hand one over to change the answer. */
  /** Variant conclusions that are not verified (warning, suspicious), newest first; the unverified history stays even after a later verified one. */
  conclusions?: Conclusion[];
  creatorAnswered?: { key: string; question: string; chosen: string[]; other_text: string | null; created_at: string }[];
  decisions: Decision[];
  steps: Step[];
  notifications: Note[];
  changedSinceVisit: number;
  presence: { role: string; label: string; last_seen_at: string }[];
  pendingHumanActions: number;
}

export interface ChecklistItem {
  id: number; key: string; title: string; done: number;
  evidence: { id: number; kind: string; pointer: string; result: string; note: string; created_at: string }[];
}
export interface NodeDetail {
  id: number; key: string; title: string; description: string; state: string; graph: string;
  percent: number; items: number; done_items: number; soon?: string | null;
  attempts: { number: number; created_at: string; entries: AttemptNote[] }[];
  checklist: ChecklistItem[];
  comments: { id: number; author: string; body: string; created_at: string }[];
  deadlines: { id: number; kind: string; due_at: string; set_at: string; author: string; reason: string }[];
  blockers: { id: number; kind: string; reason: string; closed_at: string | null }[];
}
export interface DecisionThread {
  events: { kind: string; author: string; comment: string; created_at: string }[];
  comments: { author: string; body: string; created_at: string }[];
}

export const state = {
  slug: "",
  data: null as Overview | null,
  light: null as { keys: Set<string>; label: string } | null,
  filter: { tag: "", state: "" },
  selectedGraph: null as string | null,
  tab: "graphs" as "graphs" | "chains",
  selectedChain: null as string | null,
  /** The selected sheet's key; null = the first sheet (or every graph when the project has no sheets). */
  sheet: null as string | null,
  showAllDiscarded: false,
};

const listeners: ((d: Overview) => void)[] = [];
export function onData(fn: (d: Overview) => void): void {
  listeners.push(fn);
}

// Redraw from the data already loaded, after the user navigates or changes a filter.
export function rerender(): void {
  if (state.data) for (const fn of listeners) fn(state.data);
}

export async function reload(): Promise<void> {
  if (!state.slug) return;
  const d = await api<Overview>(projectApi("/overview"));
  state.data = d;
  for (const fn of listeners) fn(d);
}

export const projectApi = (suffix: string): string => `/api/projects/${state.slug}${suffix}`;
export const when = (iso: string): string => `${iso.replace("T", " ").slice(0, 16)}Z`;
export const nodeTitle = (key: string): string => state.data?.nodes.find((n) => n.key === key)?.title ?? key;

/** The sheet the page shows: the selected one if it still exists, else the first. Undefined when the project has no sheets. */
export function currentSheet(d: Overview): Sheet | undefined {
  const sheets = d.sheets ?? [];
  return sheets.find((x) => x.key === state.sheet) ?? sheets[0];
}

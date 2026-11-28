// The pop-up views. Each one covers a single topic, so the text can be large.
import { api, bar, el, pill, snack, type Child } from "./dom.js";
import { backPopup, closePopup, openPopup, pushPopup, swapPopup } from "./popup.js";
import { lightUp, selectOnCanvas } from "./canvas.js";
import { listFilter } from "./filter.js";
import { goTo } from "./find.js";
import { nodeReadings } from "./readings.js";
import { selectGraph } from "./panel.js";
import { nodeTitle, projectApi, reload, rerender, state, when, type ChecklistItem, type Decision, type DecisionThread, type NodeDetail, type Note, type OpenDecision, type Overview, type WorkNode } from "./store.js";

const data = (): Overview => state.data as Overview;
const fail = (e: unknown): void => snack((e as Error).message, { error: true });
const empty = (text: string): HTMLElement => el("div", { class: "empty" }, text);
const page = (...children: Child[]): HTMLElement => el("div", {}, ...children);

function row(onclick: () => void, title: string, ...rest: Child[]): HTMLElement {
  return el("button", { class: "row", type: "button", onclick }, el("div", { class: "row-title" }, title), ...rest);
}

function textField(label: string, multiline = false): { box: HTMLElement; input: HTMLInputElement | HTMLTextAreaElement } {
  const input = multiline ? el("textarea", { "aria-label": label }) : el("input", { type: "text", "aria-label": label });
  return { box: el("div", { class: "field" }, el("label", {}, label), input), input };
}

// ---------- node ----------

export async function showNode(id: number): Promise<void> {
  selectOnCanvas(id);
  await openPopup(nodeView(id)).catch(fail);
}

// The Original-idea fields and cited references of one node; quiet when the project has none.
async function labOfNode(key: string): Promise<{ idea: { what: string; why: string; motivation: string } | null; refs: { link: string; title: string; traces: string[] }[]; subs: { graph: string; title: string }[] }> {
  try {
    const r = await api<{ references: { link: string; title: string; traces: string[]; cited_by: { node: string }[] }[]; ideas: { node: string; what: string; why: string; motivation: string }[]; cites: { node: string; graph: string; title: string }[] }>(projectApi("/references"));
    return { idea: r.ideas.find((i) => i.node === key) ?? null, refs: r.references.filter((x) => x.cited_by.some((c) => c.node === key)), subs: r.cites.filter((c) => c.node === key).map((c) => ({ graph: c.graph, title: c.title })) };
  } catch { return { idea: null, refs: [], subs: [] }; }
}

interface ThenNow { edge: string; report: string; now: { run: number; green: boolean }; then: { run: number; green: boolean } | null; changed: { field: string; then: unknown; now: unknown }[] }
interface VerifiedDiffData { ok: boolean; problems: string[]; pairs: ThenNow[] }
const short = (v: unknown): string => { const s = typeof v === "string" ? v : JSON.stringify(v); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
/** What a Verified conclusion on a Variant would rest on: every report of the sub-graph the Variant claims on, the newest run next to the one before it (then and now), and whatever blocks Verified. Quiet when the Variant's sub-graph has no Experiment reports. */
async function thenAndNow(d: Overview, n: { variant?: { node: string } | null } | undefined): Promise<HTMLElement | null> {
  if (!n?.variant) return null;
  const graph = d.nodes.find((x) => x.key === n.variant!.node)?.embeds;
  if (!graph) return null;
  try {
    const r = await api<VerifiedDiffData>(projectApi(`/lab/graphs/${graph}/verified-diff`));
    const run = (x: { run: number; green: boolean } | null): HTMLElement => x ? el("span", { class: `tn ${x.green ? "tn-ok" : "tn-bad"}` }, `run ${x.run} ${x.green ? "green" : "RED"}`) : el("span", { class: "meta" }, "no earlier run");
    return el("div", { class: "box then-now" }, el("h3", {}, `Then and now: the reports of ${graph}`),
      el("div", { class: r.ok ? "tn-banner ok" : "redbox" }, r.ok ? "Every non-corrupted run is green: a Verified conclusion is allowed." : `A Verified conclusion is refused:\n- ${r.problems.join("\n- ")}`),
      ...r.pairs.map((p) => el("div", { class: "tn-row" }, el("b", {}, `${p.report} on ${p.edge}`), el("div", { class: "tn-cols" }, el("span", { class: "meta" }, "then "), run(p.then), el("span", { class: "meta" }, " now "), run(p.now)),
        p.changed.length ? el("div", { class: "meta" }, p.changed.map((c) => `${c.field}: ${short(c.then)} to ${short(c.now)}`).join("; ")) : null)));
  } catch { return null; }
}

function nodeView(id: number) {
  return {
    live: true,
    render: async () => {
      const n = await api<NodeDetail>(projectApi(`/nodes/${id}`));
      const summary = data().nodes.find((x) => x.id === id);
      const open = n.blockers.filter((b) => !b.closed_at);
      const decisions = data().decisions.filter((d) => d.scope.includes(n.key));
      const due = n.deadlines[0];
      const lab = await labOfNode(n.key);
      const thenNow = await thenAndNow(data(), summary);
      return page(
        el("h2", {}, n.title),
        el("div", { class: "line" }, pill(n.state), el("span", { class: "meta" }, graphLabel(n.graph)), el("span", { class: "meta" }, `${n.percent}%: ${n.done_items} of ${n.items} steps are done`)),
        ...(n.soon ? [el("div", { class: "line" }, el("span", { class: "soon-tag" }, "Soon completion: "), el("span", { class: "meta" }, n.soon))] : []),
        bar(n.percent),
        n.description ? el("p", {}, n.description) : null,
        lab.idea ? el("div", { class: "box" }, el("h3", {}, "The idea"), el("p", {}, el("strong", {}, "What: "), lab.idea.what), el("p", {}, el("strong", {}, "Why: "), lab.idea.why), el("p", {}, el("strong", {}, "Motivation: "), lab.idea.motivation)) : null,
        lab.refs.length ? el("div", { class: "box" }, el("h3", {}, `References (${lab.refs.length})`), ...lab.refs.map((r) => el("p", {}, el("a", { href: r.link, target: "_blank", rel: "noopener noreferrer" }, r.title), r.traces.length ? ` · ${r.traces.length} quoted passage${r.traces.length === 1 ? "" : "s"}` : ""))) : null,
        lab.subs.length ? el("div", { class: "box" }, el("h3", {}, `Cited sub-graphs (${lab.subs.length})`), ...lab.subs.map((x) => el("button", { type: "button", onclick: () => { closePopup(); selectGraph(x.graph); } }, `Open ${x.title} on the canvas`))) : null,
        thenNow,
        ...open.map((b) => el("div", { class: "redbox" }, `Blocked (${b.kind}): ${b.reason}`)),
        ...(summary?.marks ?? []).map((m) => el("div", { class: "redbox" }, `Decision ${m.decision} is ${m.state}, so this work holds.`)),
        nodeReadings((data().steps ?? []).filter((s) => s.node === n.key)),
        el("h3", {}, "Steps"),
        ...(n.checklist.length ? n.checklist.map((it) => itemRow(n, it)) : [empty("No steps yet.")]),
        decisions.length ? el("h3", {}, "Decisions behind this") : null,
        ...decisions.map((d) => decisionRow(d)),
        el("div", { class: "actions" },
          ...controlButtons(n, open.length),
          n.state !== "done" ? el("button", { type: "button", onclick: () => void completeFaster({ node: n.key }) }, "Complete faster") : null,
          el("button", { type: "button", onclick: () => void pushPopup(attemptsView(id)) }, `Attempts (${n.attempts.length})`),
          el("button", { type: "button", onclick: () => void pushPopup(commentsView(id, n.key)) }, `Comments (${n.comments.length})`),
          el("button", { type: "button", onclick: () => void pushPopup(deadlineView(id, n.key)) }, due ? `Deadline: ${when(due.due_at)}` : "Set deadline"),
        ),
      );
    },
  };
}

function graphLabel(key: string): string {
  const g = data().graphs.find((x) => x.key === key);
  if (!g) return key;
  return g.rank === null ? g.title : `${g.title}, link order ${g.rank}`;
}

// Reminds Claude Code through the same inbox as every other human action.
export async function completeFaster(target: { graph?: string; node?: string }): Promise<void> {
  try {
    const res = await api<{ already: boolean }>(projectApi("/complete-faster"), { method: "POST", body: target });
    snack(res.already ? "Already reminded; Claude Code has not read it yet" : "Reminder sent to Claude Code");
    await reload();
  } catch (e) { fail(e); }
}

type NodeAction = "pause" | "resume" | "block" | "unblock";

const CONTROL: Record<NodeAction, { button: string; title: string; prompt: string; required: boolean; done: string; warn?: boolean }> = {
  pause: { button: "Pause", title: "Pause this work", prompt: "Why pause it? (optional)", required: false, done: "Paused; the agent has been told" },
  resume: { button: "Resume", title: "Resume this work", prompt: "Anything the agent should know? (optional)", required: false, done: "Resumed; the agent has been told" },
  block: { button: "Block", title: "Block this work", prompt: "What is blocking it?", required: true, done: "Blocked; the agent has been told", warn: true },
  unblock: { button: "Unblock", title: "Unblock this work", prompt: "Why is it clear now? (optional)", required: false, done: "Unblocked; the agent has been told" },
};

function controlButtons(n: NodeDetail, openBlockers: number): HTMLElement[] {
  if (!data().graphs.find((g) => g.key === n.graph)?.lab_kind) return [];   // Build plan graphs are edited by agents only
  const actions: NodeAction[] = [];
  if (n.state === "pending" || n.state === "active") actions.push("pause", "block");
  if (n.state === "paused") actions.push("resume");
  if (n.state === "blocked" || openBlockers > 0) actions.push("unblock");
  return actions.map((a) => el("button", { class: CONTROL[a].warn ? "warn-action" : "", type: "button", onclick: () => void pushPopup(controlView(n.key, n.title, a)) }, CONTROL[a].button));
}

function controlView(key: string, title: string, action: NodeAction) {
  const c = CONTROL[action];
  return {
    narrow: true,
    render: () => {
      const field = textField(c.prompt, true);
      window.setTimeout(() => field.input.focus(), 0);
      return page(
        el("h2", {}, c.title),
        el("div", { class: "meta" }, title),
        field.box,
        el("button", { class: "primary", type: "button", onclick: async () => {
          if (c.required && !field.input.value.trim()) { snack("Say what is blocking it", { error: true }); return; }
          try {
            await api(projectApi(`/nodes/${key}/control`), { method: "POST", body: { action, comment: field.input.value } });
            snack(c.done);
            await reload();
            backPopup();
          } catch (e) { fail(e); }
        } }, c.button),
      );
    },
  };
}

function itemRow(_n: NodeDetail, it: ChecklistItem): HTMLElement {
  return el("div", { class: "block" }, `${it.done ? "\u2713" : "\u25cb"}  ${it.title}`, el("div", { class: "meta" }, it.done ? "Done" : "Not done yet"));
}

// Every attempt on a node, newest first. Live, so a new note shows up while it is open.
function attemptsView(id: number) {
  return {
    live: true,
    render: async () => {
      const n = await api<NodeDetail>(projectApi(`/nodes/${id}`));
      return page(
        el("h2", {}, "Attempts"),
        el("div", { class: "meta" }, n.title),
        ...(n.attempts.length
          ? n.attempts.map((a) => el("div", { class: "block" },
              el("div", { class: "row-title" }, `Attempt ${a.number}`),
              ...a.entries.map((e) => el("div", { class: "attempt-note" }, el("span", { class: "meta" }, `${when(e.at)}  `), e.body)),
            ))
          : [empty("No attempts logged yet.")]),
      );
    },
  };
}

export function showAttempts(id: number): void {
  void openPopup(attemptsView(id)).catch(fail);
}

function commentsView(id: number, key: string) {
  return {
    narrow: true,
    render: async () => {
      const n = await api<NodeDetail>(projectApi(`/nodes/${id}`));
      const field = textField("Your comment for the agent", true);
      return page(
        el("h2", {}, "Comments"),
        el("div", { class: "meta" }, n.title),
        ...(n.comments.length
          ? n.comments.map((c) => el("div", { class: "block" }, el("div", { class: "meta" }, `${c.author} · ${when(c.created_at)}`), c.body))
          : [empty("No comments yet.")]),
        field.box,
        el("button", { class: "primary", type: "button", onclick: async () => {
          if (!field.input.value.trim()) return;
          try {
            await api(projectApi("/comments"), { method: "POST", body: { node: key, body: field.input.value } });
            snack("Comment sent to the agent");
            backPopup();
          } catch (e) { fail(e); }
        } }, "Send comment"),
      );
    },
  };
}

function deadlineView(id: number, key: string) {
  return {
    narrow: true,
    render: async () => {
      const n = await api<NodeDetail>(projectApi(`/nodes/${id}`));
      const whenBox = el("input", { type: "datetime-local", "aria-label": "Due at, UTC" });
      const every = el("input", { type: "number", min: "1", "aria-label": "Minutes from now" });
      const reason = textField("Why this deadline");
      return page(
        el("h2", {}, "Deadline"),
        el("div", { class: "meta" }, n.title),
        ...n.deadlines.map((d) => el("div", { class: "block" }, `Due ${when(d.due_at)}`, el("div", { class: "meta" }, `${d.kind}, set by ${d.author}. ${d.reason}`))),
        el("div", { class: "field" }, el("label", {}, "Due at (UTC)"), whenBox),
        el("div", { class: "field" }, el("label", {}, "Or minutes from now"), every),
        reason.box,
        el("button", { class: "primary", type: "button", onclick: async () => {
          try {
            const body: Record<string, unknown> = { node: key, reason: reason.input.value };
            if (every.value) body.interval_minutes = Number(every.value);
            else if (whenBox.value) body.due_at = new Date(`${whenBox.value}Z`).toISOString();
            else throw new Error("Give a time or a number of minutes");
            await api(projectApi("/deadlines"), { method: "POST", body });
            snack("Deadline set");
            await reload();
            backPopup();
          } catch (e) { fail(e); }
        } }, "Set deadline"),
      );
    },
  };
}

// ---------- Interviews: the human-interview traces ----------
interface InterviewData { count: number; sources: { name: string; address: string; extractions: { ref: string; text: string; comments: string }[] }[] }
let interviews: InterviewData | null = null;
async function loadInterviews(): Promise<InterviewData | null> {
  try { interviews = await api(projectApi("/interviews")) as InterviewData; } catch { /* the corner keeps its last answer */ }
  return interviews;
}
/** The number the corner shows: how many human-interview extractions the system holds (null until the server answered). */
export async function interviewCount(): Promise<number | null> { return (await loadInterviews())?.count ?? null; }

export function showInterviews(): void { void openPopup({ narrow: false, render: interviewsPage }).catch(fail); }

function interviewsPage(): HTMLElement {
  const d = interviews;
  return page(el("h2", {}, "Interviews"), el("div", { class: "meta" }, "Your own answers, word for word: each trace is an extraction of a human-interview source, read through quick-read."),
    ...(d && d.sources.length ? d.sources.map((s) => el("div", { class: "row" },
      el("div", { class: "row-title" }, s.name), el("div", { class: "meta" }, `transcript ${s.address}`),
      ...(s.extractions.length ? s.extractions.map((x) => el("blockquote", { class: "interview-trace", "data-hr-type": "row", "data-hr-kind": "interview", "data-hr-key": x.ref, "data-hr-label": x.ref },
        el("div", { class: "interview-text" }, x.text), el("div", { class: "meta" }, x.ref), ...(x.comments ? [el("div", { class: "meta" }, x.comments)] : []))) : [empty("No extraction of this interview yet.")]))) : [empty("No human-interview source is registered yet.")]));
}

// ---------- questions from the agent ----------

export function showWaiting(start = 0): void {
  const list = data().openDecisions;
  if (list.length === 0 && (data().creatorAnswered ?? []).length > 0) { void openPopup({ narrow: true, render: creatorAnsweredPage }); return; }
  if (list.length === 0) { snack("Nothing is waiting for you"); return; }
  void openPopup(questionView(Math.min(start, list.length - 1)));
}

export function showQuestionById(id: number): void {
  const index = data().openDecisions.findIndex((q) => q.id === id);
  if (index < 0) snack("That question has already been answered");
  else showWaiting(index);
}

const ASKED_BY: Record<string, string> = { creator: "the Creator", worker: "a Worker session", peer: "a research peer peer" };

/** The Who responds / Asked by / Gap block, the same on every question. "Who responds" is a label, not a control. */
function questionHeader(q: OpenDecision): HTMLElement[] {
  const toCreator = q.responder === "creator";
  const out: HTMLElement[] = [el("div", { class: "who-responds" }, el("b", {}, "Who responds: "), toCreator ? "Creator" : "Human", el("span", { class: "meta" }, ` · asked by ${ASKED_BY[q.asked_by ?? "creator"]}`))];
  if (q.gap_kind) {
    out.push(el("div", { class: "gap-ref" }, el("b", {}, "Gap: "), q.gap_kind === "reading" ? "Reading references" : "Test report",
      q.gap_node_title ? ` of "${q.gap_node_title}"` : "", q.gap_note ? ` (${q.gap_note})` : "",
      q.gap_node && q.gap_graph ? el("button", { type: "button", class: "link", onclick: () => goTo({ graph: q.gap_graph!, node: q.gap_node! }, q.gap_node_title ?? "") }, "Show the gap") : null));
  }
  return out;
}

/** Posts the action; true when the server accepted it (a failure shows as an error snack-bar and returns false). */
async function questionAction(key: string, action: "hand-over" | "switch-to-research" | "switch-to-claude", done: string): Promise<boolean> {
  try { await api(projectApi(`/open-decisions/${key}/${action}`), { method: "POST", body: {} }); snack(done); await reload(); return true; } catch (e) { fail(e); return false; }
}

/** "Switch to Research" is a toggle: pressing it sends the research prompt and the button reads "Switch to Claude"; pressing that sends the agent back to the work. The state is the server's (research_at), so it survives a reload. */
function researchButton(q: OpenDecision): HTMLElement {
  let researching = Boolean(q.research_at);
  const label = (): string => (researching ? "Switch to Claude" : "Switch to Research");
  const b = el("button", { type: "button", class: researching ? "researching" : "" }, label());
  b.addEventListener("click", async () => {
    b.disabled = true;
    const goingToClaude = researching;
    const ok = await questionAction(q.key, goingToClaude ? "switch-to-claude" : "switch-to-research",
      goingToClaude ? "Sent to the agent: Research is over, back to Claude" : "Sent to the agent: Needs Research. Mode switched to Research");
    if (ok) researching = !goingToClaude;
    b.textContent = label(); b.classList.toggle("researching", researching); b.disabled = false;
  });
  return b;
}

/** Questions the Creator answered itself: the human may hand one over to change the answer. */
function creatorAnsweredPage(): HTMLElement {
  const list = data().creatorAnswered ?? [];
  return page(el("h2", {}, "Answered by the Creator"), el("div", { class: "meta" }, "Hand one over to ask it again for you; the Creator's answer stays in the history."),
    ...(list.length ? list.map((q) => el("div", { class: "row" }, el("div", {}, q.question), el("div", { class: "meta" }, `Creator answered: ${q.chosen.length ? q.chosen.join(", ") : q.other_text ?? ""}`),
      el("button", { type: "button", onclick: async () => { await questionAction(q.key, "hand-over", "Handed over: it is now your question"); closePopup(); showWaiting(); } }, "Hand over to human"))) : [empty("Nothing answered by the Creator.")]));
}

// The value of the "Write my own answer" option. It is never sent as an option label; its text goes in the other field.
const OWN_ANSWER = "__own__";

function questionView(index: number) {
  return { narrow: true, render: () => questionPage(index) };
}

function questionPage(index: number): HTMLElement {
  const list = data().openDecisions;
  const q = list[index] as OpenDecision;
  const inputs: HTMLInputElement[] = [];
  const other = textField("Or write your own answer");
  const comment = textField("Comment (optional)");
  // "Write my own answer" is a numbered option like the others: picking it focuses the text box, and typing in the box picks it.
  const ownInput = el("input", { type: q.multi_select ? "checkbox" : "radio", name: `q-${q.id}`, value: OWN_ANSWER });
  const send = async () => {
    const own = q.allow_other && ownInput.checked;
    const ownText = other.input.value.trim();
    if (own && ownText === "") { fail(new Error("Write your own answer, or pick one of the options")); return; }
    const options = inputs.filter((i) => i.checked && i !== ownInput).map((i) => i.value);
    try {
      await api(projectApi(`/open-decisions/${q.key}/reply`), {
        method: "POST",
        body: { options, other: own ? ownText : undefined, comment: comment.input.value },
      });
      snack("Answer sent to the agent");
      await reload();
      if (data().openDecisions.length === 0) closePopup();
      else await swapPopup(questionView(Math.min(index, data().openDecisions.length - 1)));
    } catch (e) { fail(e); }
  };
  const options = q.options.map((o) => {
    const input = el("input", { type: q.multi_select ? "checkbox" : "radio", name: `q-${q.id}`, value: o.label });
    inputs.push(input);
    return el("label", { class: "opt" }, input, el("span", {},
      el("span", { class: "opt-label" }, el("span", { class: "opt-num" }, `${o.ordinal}.`), o.label),
      o.id === q.recommended_option_id ? el("span", { class: "opt-rec" }, "Recommended") : null,
      o.description ? el("div", { class: "meta" }, o.description) : null,
    ));
  });
  if (q.allow_other) {
    inputs.push(ownInput);
    const ownNum = q.options.length + 1;
    options.push(el("label", { class: "opt" }, ownInput, el("span", {},
      el("span", { class: "opt-label" }, el("span", { class: "opt-num" }, `${ownNum}.`), "Write my own answer"),
    )));
    // Typing selects the own answer; for a single-choice question the other options are unticked.
    other.input.addEventListener("input", () => {
      ownInput.checked = other.input.value.trim() !== "" || ownInput.checked;
      if (!q.multi_select && ownInput.checked) inputs.forEach((i) => { if (i !== ownInput) i.checked = false; });
    });
    other.input.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") { e.preventDefault(); void send(); } });
    ownInput.addEventListener("change", () => { if (ownInput.checked) other.input.focus(); });
  }
  const toCreator = q.responder === "creator";
  if (toCreator) inputs.forEach((i) => { i.disabled = true; });
  const root = page(
    el("div", { class: "meta" }, `Question ${index + 1} of ${list.length} · ${q.multi_select ? "pick any" : "pick one"} · press a number to choose, Enter to send`),
    ...questionHeader(q),
    el("div", { class: "question" }, q.question),
    ...(toCreator ? [el("div", { class: "meta" }, "This question is addressed to the Creator. Press Hand over to human to answer it yourself; until then agents may answer it.")] : []),
    ...options,
    q.allow_other ? other.box : null,
    comment.box,
    el("div", { class: "actions" },
      toCreator ? null : el("button", { class: "primary", type: "button", onclick: send }, "Send answer"),
      toCreator ? el("button", { class: "primary", type: "button", onclick: async () => { await questionAction(q.key, "hand-over", "Handed over: it is now your question"); await swapPopup(questionView(Math.min(index, Math.max(0, data().openDecisions.length - 1)))); } }, "Hand over to human") : null,
      researchButton(q),
      list.length > 1 ? el("button", { type: "button", onclick: () => void swapPopup(questionView((index + 1) % list.length)) }, "Next question") : null,
    ),
  );
  root.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if (target.matches("input[type=text], textarea") || target.tagName === "BUTTON") return;
    const pick = inputs[Number(e.key) - 1];
    if (pick === ownInput) { ownInput.checked = true; other.input.focus(); }
    else if (pick) { pick.checked = q.multi_select ? !pick.checked : true; pick.focus(); }
    else if (e.key === "Enter") { e.preventDefault(); void send(); }
  });
  // Focus starts on the options, so the number keys work straight away.
  window.setTimeout(() => inputs[0]?.focus(), 0);
  return root;
}

// ---------- decisions ----------

function decisionRow(d: Decision): HTMLElement {
  return row(() => void pushPopup(decisionView(d.key)), d.text,
    el("div", { class: "line" }, pill(d.state), el("span", { class: "meta" }, `${d.scope.length} work item${d.scope.length === 1 ? "" : "s"}`)),
  );
}

export function showDecisionById(id: number): void {
  const d = data().decisions.find((x) => x.id === id);
  if (d) void openPopup(decisionView(d.key));
}

function decisionView(key: string) {
  return { render: () => decisionPage(key) };
}

function linkedDecisions(d: Decision, heading: string, other: (l: Overview["decisionLinks"][number]) => string | null): HTMLElement[] {
  const rows = data().decisionLinks.flatMap((l) => {
    const key = other(l);
    const found = key ? data().decisions.find((x) => x.key === key) : undefined;
    return found && found.key !== d.key ? [decisionRow(found)] : [];
  });
  return rows.length ? [el("h3", {}, heading), ...rows] : [];
}

async function decisionPage(key: string): Promise<HTMLElement> {
  const d = data().decisions.find((x) => x.key === key);
  if (!d) return empty("This decision no longer exists.");
  const thread = await api<DecisionThread>(projectApi(`/decisions/${key}`));
  const entries = [
    ...thread.events.map((e) => ({ at: e.created_at, who: e.author, head: e.kind, text: e.comment })),
    ...thread.comments.map((c) => ({ at: c.created_at, who: c.author, head: "comment", text: c.body })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const field = textField("Your comment for the agent", true);
  const act = (kind: "pause" | "resume" | "reject") => async () => {
    try {
      await api(projectApi(`/decisions/${key}/${kind}`), { method: "POST", body: { comment: field.input.value } });
      snack(`Decision ${kind === "pause" ? "paused" : kind === "resume" ? "resumed" : "rejected"}; the agent has been told`);
      await reload();
      await swapPopup(decisionView(key));
    } catch (e) { fail(e); }
  };
  return page(
    el("h2", {}, d.text),
    el("div", { class: "line" }, pill(d.state)),
    el("h3", {}, "Why"),
    el("p", {}, d.why),
    el("h3", {}, "Work it affects"),
    ...(d.scope.length ? d.scope.map((k) => {
      const n = data().nodes.find((x) => x.key === k);
      return row(() => n && void showNode(n.id), nodeTitle(k));
    }) : [empty("No work items.")]),
    d.scope.length ? el("button", { type: "button", onclick: () => lightUp([...d.scope, `decision:${d.key}`], `Affected by: ${d.text}`) }, "Show on canvas") : null,
    ...linkedDecisions(d, "Implies", (l) => (l.src === d.key ? l.dst : null)),
    ...linkedDecisions(d, "Implied by", (l) => (l.dst === d.key ? l.src : null)),
    el("h3", {}, "History"),
    ...entries.map((x) => el("div", { class: "block" }, el("div", { class: "meta" }, `${x.who} · ${x.head} · ${when(x.at)}`), x.text || null)),
    field.box,
    el("div", { class: "actions" },
      el("button", { type: "button", onclick: async () => {
        if (!field.input.value.trim()) return;
        try {
          await api(projectApi("/comments"), { method: "POST", body: { decision: key, body: field.input.value } });
          snack("Comment sent to the agent");
          await swapPopup(decisionView(key));
        } catch (e) { fail(e); }
      } }, "Send comment"),
      d.state === "active" ? el("button", { type: "button", onclick: act("pause") }, "Pause") : null,
      d.state === "paused" ? el("button", { type: "button", onclick: act("resume") }, "Resume") : null,
      d.state === "active" || d.state === "paused" ? el("button", { class: "warn-action", type: "button", onclick: act("reject") }, "Reject") : null,
      el("button", { class: "warn-action", type: "button", onclick: async () => {
        if (!confirm("Delete this decision with its comments and history? This cannot be undone.")) return;
        try { await api(projectApi(`/decisions/${key}/delete`), { method: "POST", body: {} }); snack("Decision deleted"); closePopup(); await reload(); } catch (e) { fail(e); }
      } }, "Delete"),
    ),
  );
}

// ---------- plan ----------

export function showPlan(): void {
  void openPopup({
    live: true,
    render: () => {
      const d = data();
      return page(
        el("h2", {}, `Build plan: ${d.build}%`),
        bar(d.build),
        el("p", { class: "meta" }, `Recovery progress (out-of-plan work, kept apart from the build plan): ${d.recovery.percent}% over ${d.recovery.nodes} recovery node${d.recovery.nodes === 1 ? "" : "s"}.`),
        ...(d.plan.length ? d.plan.map((p) => row(
          () => { listFilter.plan = p.key; state.selectedGraph = null; closePopup(); rerender(); },
          `${p.title}: ${p.percent}%`,
          bar(p.percent),
          el("div", { class: "meta" }, `Weight ${p.weight}. Click to list its ${p.graphs.length} work graph${p.graphs.length === 1 ? "" : "s"}.`),
        )) : [empty("No plan items yet.")]),
      );
    },
  });
}

// ---------- research ----------

// ---------- stuck ----------

export function showStuck(): void {
  void openPopup({
    live: true,
    render: () => {
      const stuck = data().nodes.filter(isStuck);
      return page(
        el("h2", {}, "Stuck and blocked"),
        ...(stuck.length ? stuck.map((n) => row(() => void showNode(n.id), n.title, el("div", { class: "redbox" }, n.red.map((r) => r.reason).join("; ")))) : [empty("Nothing is stuck.")]),
        stuck.length ? el("div", { class: "actions" }, el("button", { type: "button", onclick: () => lightUp(stuck.map((n) => n.key), "Stuck and blocked") }, "Show on canvas")) : null,
      );
    },
  });
}

export const isStuck = (n: WorkNode): boolean => n.red.length > 0;

// ---------- activity ----------

export function openNote(n: Note): void {
  if (n.open_decision_id) showQuestionById(n.open_decision_id);
  else if (n.decision_id) showDecisionById(n.decision_id);
  else if (n.node_id) void showNode(n.node_id);
}

export const noteHasTarget = (n: Note): boolean => Boolean(n.open_decision_id || n.decision_id || n.node_id);

function agentStatus(d: Overview): string {
  const agent = d.presence.filter((p) => p.role === "agent").sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))[0];
  const unread = d.pendingHumanActions > 0 ? ` ${d.pendingHumanActions} of your actions not yet read by the agent.` : "";
  const channel = d.channel.waiting > 0 ? ` ${d.channel.waiting} waiting to be sent${d.channel.problem ? `: ${d.channel.problem}` : ""}.` : d.channel.bound ? " Channel connected." : " No agent session bound yet.";
  return (agent ? `Agent ${agent.label} last seen ${when(agent.last_seen_at)}.${unread}` : `Agent not seen yet.${unread}`) + channel;
}

const DECISION_KINDS = new Set(["decision_made", "decision_changed", "decision_paused", "decision_resumed", "decision_rejected", "open_decision", "human_reply"]);

export function showActivity(): void {
  const picked = new Set<number>();
  void openPopup({
    live: true,
    render: () => {
      const notes = data().notifications.slice(0, 200);
      for (const id of [...picked]) if (!notes.some((n) => n.id === id)) picked.delete(id);
      const logs = notes.filter((n) => !DECISION_KINDS.has(n.kind)).length;
      const del = el("button", { type: "button", class: "warn-action", disabled: picked.size === 0, onclick: async () => {
        try {
          const r = await api<{ deleted: number }>(projectApi("/notifications/delete"), { method: "POST", body: { ids: [...picked] } });
          picked.clear();
          snack(`Deleted ${r.deleted}`);
          await reload();
        } catch (e) { fail(e); }
      } }, picked.size ? `Delete selected (${picked.size})` : "Delete selected");
      return page(
        el("h2", {}, "Activity"),
        el("div", { class: "meta" }, agentStatus(data())),
        el("div", { class: "actions" },
          data().changedSinceVisit > 0 ? el("button", { type: "button", onclick: async () => {
            try {
              await api(projectApi("/visit"), { method: "POST" });
              await reload();
            } catch (e) { fail(e); }
          } }, `Mark ${data().changedSinceVisit} as seen`) : null,
          el("button", { type: "button", disabled: logs === 0, onclick: async () => {
            try {
              const r = await api<{ deleted: number }>(projectApi("/notifications/clear-non-decision"), { method: "POST" });
              picked.clear();
              snack(`Cleared ${r.deleted} non-decision logs`);
              await reload();
            } catch (e) { fail(e); }
          } }, "Clear non-decision logs"),
          del,
        ),
        ...(notes.length ? notes.map((n) => {
          const box = el("input", { type: "checkbox", "aria-label": "Select this log", onclick: (e: Event) => e.stopPropagation(),
            onchange: (e: Event) => {
              if ((e.target as HTMLInputElement).checked) picked.add(n.id); else picked.delete(n.id);
              del.textContent = picked.size ? `Delete selected (${picked.size})` : "Delete selected";
              (del as HTMLButtonElement).disabled = picked.size === 0;
            } }) as HTMLInputElement;
          box.checked = picked.has(n.id);
          return el("div", { class: "note-line" }, box,
            el("button", { class: n.is_new ? "row new" : "row", type: "button", disabled: !noteHasTarget(n), onclick: () => openNote(n) },
              el("div", {}, n.message),
              el("div", { class: "meta" }, `${when(n.created_at)} \u00b7 ${n.kind.replaceAll("_", " ")}${DECISION_KINDS.has(n.kind) ? " \u00b7 decision" : ""}`),
            ));
        }) : [empty("Nothing has happened yet.")]),
      );
    },
  });
}

// ---------- find and filter ----------


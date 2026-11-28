// Piece 4 on the page: the mode chip in the top bar (the human switches the project between Build-plan craft, Research and Execution; Build-plan craft HALTS everything) and the system log,
// the sixth corner button. Both read the back-end; neither decides anything itself.
import { api, el, snack } from "./dom.js";
import { openPopup, refreshPopup } from "./popup.js";
import { projectApi, state, when } from "./store.js";

interface ModeData { mode: string; label: string; changed_at: string | null; changed_by: string | null; modes: { mode: string; label: string }[]; allowed_classes: string[] }
interface Queue { open: { id: number; node: string; title: string; graph: string; session: string; since: string; state: string; open_tasks: number; idle_alerted: boolean }[]; slots_free: number; wait_s: number; candidates: { node: string; title: string; graph: string }[]; parallel_max: number; spacing_s: number; grants: { session: string; granted: string[]; waiting: { permission: string; relay_id: string; requested_at: string }[] }[] }
interface LogRow { id: number; at: string; kind: string; actor: string; subject: string; detail: string }
interface LogData { rows: LogRow[]; total: number }

const ABOUT: Record<string, string> = {
  build_plan: "Build-plan craft: the human crafts the plan. EVERYTHING IS HALTED: running test reports are paused (not destroyed), agents go idle, nothing may start. The human alone enters this mode.",
  research: "Research: only reading, research and page notes are allowed. Starting reports, delegating and changing the plan's structure are refused with the reason.",
  execution: "Execution: the Creator delegates and the peers run reports. Research tools with a budget are locked. (A project that never chose a mode is in Execution.)",
};

export async function refreshModeChip(): Promise<void> {
  const chip = document.getElementById("btn-mode"); if (!chip || !state.slug) return;
  try {
    const d = await api<ModeData>(projectApi("/mode"));
    chip.textContent = `Mode: ${d.label}`; chip.className = `mode-chip m-${d.mode}`; chip.title = ABOUT[d.mode] ?? "";
  } catch { /* the chip keeps its last text */ }
}

export function showMode(): void {
  void openPopup({ live: true, render: async () => {
    const d = await api<ModeData>(projectApi("/mode"));
    const reason = el("input", { type: "text", placeholder: "Why (optional; the Creator is told)", "aria-label": "Reason" }) as HTMLInputElement;
    const pick = (m: string): void => {
      if (m === d.mode) return;
      if (m === "build_plan" && !window.confirm("Switch to Build-plan craft? This HALTS everything: running reports are paused and every agent is told to go idle.")) return;
      void api(projectApi("/mode"), { method: "POST", body: { mode: m, reason: reason.value } })
        .then((r) => { snack(`Mode: ${d.modes.find((x) => x.mode === m)?.label}`); void refreshModeChip(); })
        .catch((e: Error) => snack(e.message, { error: true }));
    };
    const q = await api<Queue>(projectApi("/execution")).catch(() => null);
    return el("div", {}, el("h2", {}, "Project mode"),
      el("div", { class: "meta" }, d.changed_at ? `Last switched ${when(d.changed_at)} by the ${d.changed_by}` : "No mode chosen yet: the project behaves as Execution."),
      ...d.modes.map((m) => el("div", { class: `mode-card m-${m.mode}${m.mode === d.mode ? " current" : ""}` },
        el("div", { class: "mode-head" }, el("b", {}, m.label), m.mode === d.mode ? el("span", { class: "mode-now" }, "CURRENT") : el("button", { type: "button", class: m.mode === "build_plan" ? "danger" : "", onclick: () => pick(m.mode) }, m.mode === "build_plan" ? "Halt and switch" : "Switch to this")),
        el("div", { class: "meta" }, ABOUT[m.mode] ?? ""))),
      reason, q ? queueBlock(q) : null);
  } }).catch((e: Error) => snack(e.message, { error: true }));
}

/** Execution orchestration (Piece 7): who holds which Work node, how many may still start, what is next. The Creator delegates; the human only watches. */
function queueBlock(q: Queue): HTMLElement {
  return el("div", { class: "queue" }, el("h3", {}, "Work queue"),
    el("div", { class: "meta" }, `${q.open.length} of ${q.parallel_max} parallel Work nodes delegated. Delegations are ${q.spacing_s} seconds apart${q.wait_s ? `; the next may start in ${q.wait_s} s` : "; the next may start now"}. Only independent nodes run together.`),
    ...(q.open.length ? q.open.map((o) => el("div", { class: "queue-item" }, el("b", {}, o.node), ` ${o.title}`, el("span", { class: "meta" }, ` · graph ${o.graph} · session ${o.session.slice(0, 8)} · since ${when(o.since)} · ${o.open_tasks} task${o.open_tasks === 1 ? "" : "s"} not ticked`), o.idle_alerted ? el("span", { class: "queue-chip" }, "WENT IDLE: the Creator was told") : null)) : [el("div", { class: "empty" }, "Nothing is delegated.")]),
    el("div", { class: "meta" }, q.candidates.length ? "Next, in order (the Linked Graphs chain, then graph and node order):" : "No Work node is ready to delegate."),
    ...q.candidates.slice(0, 8).map((c, i) => el("div", { class: "queue-next" }, `${i + 1}. `, el("b", {}, c.node), ` ${c.title}`, el("span", { class: "meta" }, ` · graph ${c.graph}`))),
    // Worker permissions: one tool class at a time, granted and revoked only by the human in the desktop app; the Creator only asks (allow_worker).
    q.grants.length
      ? el("div", { class: "meta" }, `Worker permissions (granted in the desktop app): ${q.grants.map((g) => `${g.session.slice(0, 8)} ${g.granted.length ? g.granted.join(" + ") : "none yet"}${g.waiting.length ? ` (waiting for you in the desktop app: ${g.waiting.map((w) => w.permission).join(", ")})` : ""}`).join("; ")}. Every other Worker only codes.`)
      : el("div", { class: "meta" }, "Worker sessions only code. The Creator may ask for one permission (a tool class) of a Worker with allow_worker; you grant or revoke it in the desktop app's Worker permissions tab."));
}

const KIND: Record<string, string> = { mode_switch: "Mode switch", halt: "HALT", resume: "Resume", refusal: "Refused", hook: "Hook", alert: "Alert", note: "Note" };
export function showSystemLog(): void {
  let kind = "";
  void openPopup({ live: true, render: async () => {
    const d = await api<LogData>(projectApi(`/system-log?limit=100${kind ? `&kind=${kind}` : ""}`));
    const filter = el("select", { "aria-label": "Kind" }, el("option", { value: "" }, "All kinds"), ...Object.entries(KIND).map(([k, v]) => el("option", { value: k, selected: k === kind }, v))) as HTMLSelectElement;
    filter.addEventListener("change", () => { kind = filter.value; void refreshPopup(); });   // the drop-down re-reads the log with the chosen kind
    return el("div", {}, el("h2", {}, "System log"),
      el("div", { class: "meta" }, `Orchestration events, newest first: mode switches, halts, refusals and hook decisions. Append-only. ${d.total} entr${d.total === 1 ? "y" : "ies"}${kind ? ` of this kind` : ""}.`),
      filter,
      ...(d.rows.length ? d.rows.map((r) => el("div", { class: `syslog k-${r.kind}` },
        el("div", { class: "syslog-head" }, el("span", { class: "syslog-kind" }, KIND[r.kind] ?? r.kind), el("b", {}, r.subject), el("span", { class: "meta" }, `${when(r.at)} · ${r.actor}`)),
        r.detail ? el("div", { class: "meta" }, r.detail) : null)) : [el("div", { class: "empty" }, "Nothing logged yet.")]));
  } }).catch((e: Error) => snack(e.message, { error: true }));
}

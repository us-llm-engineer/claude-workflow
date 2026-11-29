// Piece 4 on the page: the mode chip in the top bar (the human switches the project between Build-plan craft, Research and Execution; Build-plan craft HALTS everything) and the system log,
// the sixth corner button. Both read the back-end; neither decides anything itself.
import { api, el, snack } from "./dom.js";
import { openPopup, refreshPopup } from "./popup.js";
import { projectApi, state, when } from "./store.js";

interface ModeData { mode: string; label: string; changed_at: string | null; changed_by: string | null; modes: { mode: string; label: string }[]; allowed_classes: string[] }
interface LogRow { id: number; at: string; kind: string; actor: string; subject: string; detail: string }
interface LogData { rows: LogRow[]; total: number }

const ABOUT: Record<string, string> = {
  build_plan: "Build-plan craft: the human crafts the plan. EVERYTHING IS HALTED: running test reports are paused (not destroyed), agents go idle, nothing may start. The human alone enters this mode.",
  research: "Research: only reading and page notes are allowed. Changing the plan's structure is refused with the reason.",
  execution: "Execution: the agent builds against the plan; every tool of the plan is open. (A project that never chose a mode is in Execution.)",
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
    return el("div", {}, el("h2", {}, "Project mode"),
      el("div", { class: "meta" }, d.changed_at ? `Last switched ${when(d.changed_at)} by the ${d.changed_by}` : "No mode chosen yet: the project behaves as Execution."),
      ...d.modes.map((m) => el("div", { class: `mode-card m-${m.mode}${m.mode === d.mode ? " current" : ""}` },
        el("div", { class: "mode-head" }, el("b", {}, m.label), m.mode === d.mode ? el("span", { class: "mode-now" }, "CURRENT") : el("button", { type: "button", class: m.mode === "build_plan" ? "danger" : "", onclick: () => pick(m.mode) }, m.mode === "build_plan" ? "Halt and switch" : "Switch to this")),
        el("div", { class: "meta" }, ABOUT[m.mode] ?? ""))),
      reason);
  } }).catch((e: Error) => snack(e.message, { error: true }));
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

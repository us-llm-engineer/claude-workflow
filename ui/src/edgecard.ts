// The Edge hover card";
//; strict projects only). Hovering an Edge for a moment opens a small card: the gates with their state, the Optimization switch (the human
// ticks it here, nowhere else), the carried context, whether the Edge is open and why not, the rules on it, the benchmarks and the latest report.
import { api, el, snack } from "./dom.js";
import { openPopup, swapPopup } from "./popup.js";
import { projectApi, state, when, type NodeDetail } from "./store.js";
import { hoverEnabled } from "./loopbox.js";
import { hideMini, miniHold, miniLeave, showMini, type MiniLine } from "./minicard.js";

interface Attempt { id: number; commit: string; split: string; outcome: string; exit_code: number | null; at: string; files: string[]; output: string }
interface RuleConfig { tool: string; title: string; kind: string; language: string; rule_type: string; levels: string[]; command: string[]; non_zero: string; timeout_s: number; cloud_offload: boolean; enabled: boolean; review_state: string }
interface GateRow { rule: string; phase: string; tasks: string[]; state: "passed" | "failed" | "never" | null; config?: RuleConfig | null; attempts?: Attempt[] }
interface EdgeInfo {
  strict: boolean; from: string; to: string; optimization_report: boolean; carried_context: string; gates: GateRow[];
  open?: boolean; why?: string[]; rules?: { tool: string; rule_type: string; levels: string[]; cloud_offload: boolean }[];
  benchmarks?: { name: string; unit: string; expected: number; comparator: string; tolerance: number }[];
  report?: { commit: string; passed: boolean; at: string; results: { name: string; value: number | null; unit: string; passed: boolean; note: string }[] } | null;
}
const STATE: Record<string, string> = { passed: "pill pill-done", failed: "pill pill-blocked", never: "pill pill-pending" };

function view(graph: string, from: string, to: string): { render: () => Promise<HTMLElement> } {
  return {
    render: async () => {
      const q = new URLSearchParams({ graph, from, to }).toString();
      const e = await api<EdgeInfo>(projectApi(`/edge-schema?${q}`));
      const toggle = el("button", { type: "button", class: e.optimization_report ? "primary" : "", "aria-pressed": String(e.optimization_report),
        onclick: async () => { try { await api(projectApi("/edge-schema/optimization"), { method: "POST", body: { graph, from, to, on: !e.optimization_report } }); void swapPopup(view(graph, from, to)); } catch (x) { snack((x as Error).message, { error: true }); } } },
        e.optimization_report ? "Optimization report: on" : "Optimization report: off");
      return el("div", { class: "edge-card" },
        el("h2", {}, `${from} → ${to}`),
        e.strict ? el("p", { class: e.open ? "edge-open" : "edge-closed" }, e.open ? "Open: the next node may start." : `Closed: ${(e.why ?? []).join("; ")}`) : el("p", { class: "muted" }, "This project is not strict: the Edge has no Rule configuration gates."),
        el("h3", {}, "Gates"),
        ...(e.gates.length ? e.gates.map((g) => el("div", { class: "edge-row" }, el("strong", {}, g.rule), el("span", { class: "muted" }, ` ${g.phase} · tasks ${g.tasks.join(", ") || "none"} `), g.state ? el("span", { class: STATE[g.state] ?? "pill" }, g.state) : null)) : [el("p", { class: "muted" }, "No gate on this Edge.")]),
        e.strict ? el("div", { class: "edge-row" }, toggle) : null,
        e.carried_context ? el("div", {}, el("h3", {}, "Carried context"), el("p", { class: "edge-context" }, e.carried_context)) : null,
        e.rules?.length ? el("div", {}, el("h3", {}, "Rules on this Edge"), ...e.rules.map((r) => el("div", { class: "edge-row" }, el("strong", {}, r.tool), el("span", { class: "muted" }, ` ${r.rule_type} · ${r.levels.join(", ")}${r.cloud_offload ? " · cloud offload" : ""}`)))) : null,
        e.benchmarks?.length ? el("div", {}, el("h3", {}, "Benchmarks"), ...e.benchmarks.map((b) => el("div", { class: "edge-row" }, el("strong", {}, b.name), el("span", { class: "muted" }, ` ${b.comparator} ${b.expected}${b.unit}${b.tolerance ? ` ± ${b.tolerance}` : ""}`)))) : null,
        e.report ? el("div", {}, el("h3", {}, `Latest report: ${e.report.passed ? "passed" : "failed"} (${e.report.commit})`), ...e.report.results.map((r) => el("div", { class: "edge-row" }, el("span", { class: r.passed ? "pill pill-done" : "pill pill-blocked" }, r.passed ? "pass" : "fail"), el("span", {}, ` ${r.name}: ${r.note}`)))) : null);
    },
  };
}

// ---- the mini card: hover shows a minimal card; each line's "more >>" opens a side card on CLICK; "More >>" opens the large pop-up above ----
const short = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}\u2026` : t);
const fact = (k: string, v: string | HTMLElement): HTMLElement => el("div", { class: "mini-fact" }, el("span", { class: "mini-fk" }, k), el("span", { class: "mini-fv" }, v));
const outcomePill = (o: string): HTMLElement => el("span", { class: `mini-pill ${o === "passed" ? "ok" : o === "failed" ? "bad" : "idle"}` }, o);

function gateLine(e: EdgeInfo): MiniLine {
  const g = e.gates, passed = g.filter((x) => x.state === "passed").length, failed = g.filter((x) => x.state === "failed").length;
  const dots = el("span", { class: "mini-dots" }, ...g.slice(0, 14).map((x) => el("i", { class: `mdot ${x.state ?? "none"}`, title: `${x.rule}: ${x.state ?? "no run"}` })), g.length > 14 ? el("em", {}, `+${g.length - 14}`) : null);
  return { key: "gates", label: "Gates", sideTitle: `Gates on ${e.from} \u2192 ${e.to}`,
    visual: el("span", { class: "mini-v" }, dots, el("span", { class: "mini-note" }, g.length ? `${passed} of ${g.length} pass${failed ? `, ${failed} fail` : ""}` : "none")),
    side: g.length ? () => el("div", { class: "mini-stack" }, ...g.map((x) => {
      const c = x.config;
      return el("div", { class: "mini-block" },
        el("div", { class: "mini-block-head" }, el("strong", {}, x.rule), x.state ? outcomePill(x.state) : el("span", { class: "mini-pill idle" }, "not a post-live gate")),
        fact("Phase", x.phase), fact("Tasks", x.tasks.join(", ") || "none"),
        c ? el("div", { class: "mini-cfg" }, el("div", { class: "mini-cfg-t" }, "Configuration"),
          fact("Rule", `${c.title} (${c.kind}, ${c.language})`), fact("Type", `${c.rule_type} \u00b7 ${c.levels.join(", ") || "no level"}`), fact("Command", el("code", {}, c.command.join(" "))),
          fact("Non-zero exit", c.non_zero), fact("Timeout", `${c.timeout_s} s`), fact("Cloud offload", c.cloud_offload ? "yes" : "no"), fact("Review", `${c.review_state}${c.enabled ? "" : " \u00b7 disabled"}`))
          : el("p", { class: "muted" }, "This gate names a rule that has no configuration yet."));
    })) : undefined };
}

function attemptLine(e: EdgeInfo): MiniLine {
  const all = e.gates.flatMap((x) => (x.attempts ?? []).map((a) => ({ ...a, rule: x.rule }))).sort((a, b) => b.id - a.id);
  const last = all[0], spark = el("span", { class: "mini-spark" }, ...all.slice(0, 16).reverse().map((a) => el("i", { class: `mbar ${a.outcome}`, title: `${a.rule} \u00b7 ${a.outcome} \u00b7 ${when(a.at)}` })));
  return { key: "attempts", label: "Attempts", sideTitle: `Gate attempts (${all.length})`,
    visual: el("span", { class: "mini-v" }, spark, el("span", { class: "mini-note" }, last ? `${last.outcome}, ${all.length} run${all.length === 1 ? "" : "s"}` : "no runs yet")),
    side: all.length ? () => el("div", { class: "mini-stack" }, ...all.map((a) => el("details", { class: "mini-attempt" },
      el("summary", {}, outcomePill(a.outcome), el("strong", {}, ` ${a.rule}`), el("span", { class: "muted" }, ` ${when(a.at)} \u00b7 ${a.commit.slice(0, 7)}${a.split ? ` \u00b7 ${a.split}` : ""}`)),
      fact("Exit code", a.exit_code === null ? "none" : String(a.exit_code)), fact("Files", a.files.length ? a.files.join(", ") : "none"),
      a.output ? el("pre", { class: "mini-out" }, a.output) : el("p", { class: "muted" }, "No output kept.")))) : undefined };
}

function contextLine(e: EdgeInfo): MiniLine {
  return { key: "context", label: "Carries", sideTitle: "Carried context",
    visual: el("span", { class: "mini-v" }, e.carried_context ? el("span", { class: "mini-chip" }, short(e.carried_context.replace(/\s+/g, " "), 64)) : el("span", { class: "mini-note" }, "nothing")),
    side: e.carried_context ? () => el("p", { class: "mini-context" }, e.carried_context) : undefined };
}

function endsLine(graph: string, e: EdgeInfo): MiniLine {
  const node = (k: string) => state.data?.nodes.find((n) => n.key === k && n.graph === graph);
  const ring = (k: string): HTMLElement => { const n = node(k), r = el("span", { class: "mini-ring", title: n ? `${n.title}: ${n.done_items} of ${n.items} tasks` : k }, el("b", {}, n ? `${Math.round(n.percent)}%` : "?")); r.style.setProperty("--p", `${Math.round(n?.percent ?? 0)}`); return r; };
  const half = async (k: string): Promise<HTMLElement> => {
    const n = node(k); if (!n) return el("div", { class: "mini-block" }, el("strong", {}, k), el("p", { class: "muted" }, "This node is not in the current view."));
    const d = await api<NodeDetail>(projectApi(`/nodes/${n.id}`));
    const s = el("span", { class: "mini-state" }, n.state); s.style.setProperty("--nc", `var(--${n.state in { pending: 1, active: 1, blocked: 1, paused: 1, done: 1, rejected: 1, superseded: 1 } ? n.state : "pending"})`);
    return el("div", { class: "mini-block" }, el("div", { class: "mini-block-head" }, el("strong", {}, n.title), s),
      fact("Tasks", `${n.done_items} of ${n.items} done`), fact("Last activity", n.last_activity ? when(n.last_activity) : "none yet"), n.ref_count !== undefined ? fact("Readings", String(n.ref_count)) : null,
      ...d.checklist.map((c) => el("div", { class: "mini-task" }, el("i", { class: c.done ? "mdot passed" : "mdot none" }), el("span", {}, c.title))));
  };
  return { key: "ends", label: "Ends", sideTitle: `${e.from} \u2192 ${e.to}`,
    visual: el("span", { class: "mini-v" }, ring(e.from), el("span", { class: "mini-arrow" }, "\u2192"), ring(e.to)),
    side: async () => el("div", { class: "mini-stack" }, await half(e.from), await half(e.to)) };
}

let want = "", timer = 0;
/** Called by the canvas: pointer on an Edge between two work nodes of one graph. After a short rest the mini card opens near the pointer; the large pop-up is its "More >>". */
export function edgeHover(graph: string, from: string, to: string, at: { x: number; y: number }): void {
  if (!hoverEnabled()) return;
  const key = `${graph}|${from}|${to}`; miniHold();
  if (want === key) return;
  want = key; window.clearTimeout(timer);
  timer = window.setTimeout(async () => {
    try {
      const q = new URLSearchParams({ graph, from, to }).toString(), e = await api<EdgeInfo>(projectApi(`/edge-schema?${q}`));
      if (want !== key) return;
      const lines: MiniLine[] = [...(e.strict ? [gateLine(e), attemptLine(e)] : []), contextLine(e), endsLine(graph, e)];
      showMini({ title: `${from} \u2192 ${to}`, at, lines, badge: e.strict ? { text: e.open ? "Open" : "Closed", kind: e.open ? "ok" : "bad" } : { text: "Not strict", kind: "idle" },
        more: () => void openPopup({ narrow: true, ...view(graph, from, to) }).catch((x: Error) => snack(x.message, { error: true })) });
    } catch (x) { snack((x as Error).message, { error: true }); }
  }, 350);
}
export function edgeLeave(): void { window.clearTimeout(timer); want = ""; miniLeave(); }
export function edgeCardClose(): void { window.clearTimeout(timer); want = ""; hideMini(); }

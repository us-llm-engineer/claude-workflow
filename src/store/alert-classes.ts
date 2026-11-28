// The alert classes: every alert the back-end sends through the development channel is either
//  * deterministic: the back-end acts on its own, the Creator needs no judgment (idle on an incomplete assignment, an inform that something changed), or
//  * judgment: the Creator thinks and decides with a tool (REPORT_STALLED -> halt_report, a question addressed to the Creator, a human instruction to switch to Research).
// A new alert kind must be classified here; the drift test fails until it is. The class decides who handles the alert, not how loud it is.
export type AlertClass = "deterministic" | "judgment";
export const ALERT_CLASS: Record<string, AlertClass> = {
  cs_budget_set: "deterministic",            // the human filled in the research peer budget: inform, Execution may start
  mode_switched: "deterministic",            // the human changed the mode: inform
  research_budget_answer: "deterministic",   // the human answered a research request: inform, open_research_budget again
  research_route_override: "deterministic",  // the human overrode a route: inform
  drive_first: "deterministic",              // the back-end pushes a due obligation step to an idle Creator (timer, not the Stop hook)
  drive_reminder: "deterministic",
  drive_escalate: "deterministic",
  work_order_undeliverable: "judgment",  // a work order dead-lettered: its delegation was released; the Creator picks another way
  worker_stopped: "judgment",               // a Worker session hit its strike limit and was stopped: the Creator picks another session for the released Work
  worker_idle: "deterministic",              // a Worker went idle with its order unfinished: the back-end re-nudges and refills, no Creator judgment
  work_order: "deterministic",               // a Work order pushed to the Worker that holds it: the back-end sends it, no judgment
  creator_question: "judgment",              // a question addressed to the Creator: it must think and answer
  switch_research: "judgment",               // the human asked for research on a question: the Creator decides what to research
  test_report_corrupted: "judgment",         // a test report's evidence was deleted as corrupted: the Creator decides to re-run, discard or accept
  switch_claude: "judgment",                 // research on that question is over: the Creator decides how to carry on
};
export const alertClass = (kind: string): AlertClass | null => ALERT_CLASS[kind] ?? null;

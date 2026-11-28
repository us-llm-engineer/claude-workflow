// the plan features act only in a strict project: Code Diff, the Rule-configuration gates, the edge schema, fetch_node_details with its
// token and the reference-kinds rule. A project that is not strict (demo-platform) keeps its normal behaviour; the features are shown in strict-build-plan.
import { UserError } from "../util/errors.js";
import type { Store } from "./store.js";

export function strictOnly(s: Store, what: string): void {
  if (!s.strictEdges()) throw new UserError(`${what} works only in a strict project such as strict-build-plan; this project keeps its normal behaviour and nothing was changed. What to do: use it in strict-build-plan, or ask the human to make this project strict.`);
}

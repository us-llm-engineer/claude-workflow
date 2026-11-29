// More fictional demo graphs for the "Crust & Co." project: small straight chains next to large branching ones, so the page shows
// loops (a loop is a band of four layers; a graph twelve layers deep has three), fan-out, merges and every node state.
import type { Store } from "../store/store.js";
import { ensureLoopRows, depthOf, loadGraph } from "../lab/three-level.js";
import { LabLevels } from "../store/lab-levels.js";

type State = "done" | "active" | "pending" | "blocked";
/** [key, title, parents (nodes of earlier layers), state, tag?] */
type N = [string, string, string[], State, string?];
interface Spec { key: string; title: string; about: string; budget: 1 | 2 | 4; layers: N[][] }

const SIMPLE: Spec[] = [
  { key: "loyalty", title: "Loyalty points", about: "Customers earn a point per pizza and spend them on the next order.", budget: 1, layers: [
    [["earn-points", "Earn points on delivery", [], "done", "storefront"]],
    [["redeem-points", "Redeem points at checkout", ["earn-points"], "active", "storefront"]],
    [["expire-points", "Expire old points", ["redeem-points"], "pending", "storefront"]],
  ] },
  { key: "receipts", title: "Receipts", about: "A receipt is made, sent and kept for the tax office.", budget: 1, layers: [
    [["render-receipt", "Render the receipt", [], "done", "storefront"]],
    [["email-receipt", "Email the receipt", ["render-receipt"], "done", "storefront"]],
    [["archive-receipt", "Archive for seven years", ["email-receipt"], "blocked", "fictional-client"]],
  ] },
];

const COMPLEX: Spec[] = [
  { key: "kitchen-ops", title: "Kitchen automation", about: "From an order ticket to a forecast-driven kitchen: stations, ovens, stock and a live dashboard (twelve layers, three loops).", budget: 4, layers: [
    [["ticket-model", "Order ticket model", [], "done", "storefront"]],
    [["station-routing", "Route tickets to stations", ["ticket-model"], "done", "storefront"],
     ["allergen-flags", "Allergen flags on tickets", ["ticket-model"], "done", "storefront"],
     ["inventory-hooks", "Inventory hooks", ["ticket-model"], "done", "storefront"]],
    [["oven-queue", "Oven queue", ["station-routing"], "done", "courier-app"],
     ["prep-board", "Prep board", ["station-routing", "allergen-flags"], "done", "storefront"],
     ["stock-decrement", "Decrement stock per pizza", ["inventory-hooks"], "done", "storefront"]],
    [["oven-timing", "Oven timing rules", ["oven-queue"], "done", "courier-app"],
     ["topping-assembly", "Topping assembly steps", ["prep-board"], "active", "storefront"],
     ["low-stock-alert", "Low-stock alert", ["stock-decrement"], "done", "storefront"],
     ["allergen-labels", "Print allergen labels", ["prep-board"], "active", "storefront"]],
    [["bake-profiles", "Bake profiles per size", ["oven-timing", "oven-queue"], "active", "courier-app"],
     ["photo-check", "Photo quality check", ["topping-assembly", "allergen-labels", "allergen-flags"], "pending", "storefront"],
     ["supplier-reorder", "Supplier reorder", ["low-stock-alert", "inventory-hooks"], "pending", "fictional-client"]],
    [["pickup-shelf", "Pickup shelf slots", ["bake-profiles", "photo-check"], "pending", "courier-app"],
     ["waste-tracking", "Waste tracking", ["photo-check", "supplier-reorder", "stock-decrement"], "pending", "storefront"]],
    [["courier-handoff", "Courier handoff", ["pickup-shelf"], "pending", "courier-app"],
     ["waste-report", "Daily waste report", ["waste-tracking"], "pending", "storefront"],
     ["price-compare", "Supplier price comparison", ["waste-tracking"], "blocked", "fictional-client"]],
    [["handoff-scan", "Scan at handoff", ["courier-handoff"], "pending", "courier-app"],
     ["menu-cost", "Menu cost model", ["waste-report", "price-compare"], "pending", "fictional-client"]],
    [["late-recovery", "Late order recovery", ["handoff-scan"], "pending", "courier-app"],
     ["price-hints", "Menu price suggestions", ["menu-cost"], "pending", "fictional-client"]],
    [["peak-forecast", "Peak hour forecast", ["late-recovery", "price-hints"], "pending", "storefront"],
     ["rota-hints", "Staff rota hints", ["price-hints"], "pending", "storefront"]],
    [["autoscale-stations", "Scale stations with the forecast", ["peak-forecast", "rota-hints"], "pending", "storefront"]],
    [["kitchen-dashboard", "Kitchen dashboard", ["autoscale-stations"], "pending", "storefront"]],
  ] },
  { key: "checkout-rebuild", title: "Checkout rebuild", about: "A new checkout with a cart, three payment paths that merge, promo codes and fraud checks (eight layers, two loops).", budget: 2, layers: [
    [["cart-model", "Cart model", [], "done", "storefront"]],
    [["cart-api", "Cart API", ["cart-model"], "done", "storefront"],
     ["price-engine", "Price engine", ["cart-model"], "done", "storefront"]],
    [["address-form", "Address and zone form", ["cart-api"], "done", "storefront"],
     ["promo-rules", "Promo code rules", ["price-engine"], "active", "storefront"],
     ["tax-rules", "Tax and tip rules", ["price-engine"], "done", "fictional-client"]],
    [["pay-card", "Pay by card", ["address-form", "tax-rules"], "active", "storefront"],
     ["pay-cash", "Pay cash on delivery", ["address-form", "tax-rules"], "done", "courier-app"],
     ["pay-wallet", "Pay by wallet", ["address-form", "tax-rules"], "blocked", "storefront"],
     ["promo-stacking", "Promo stacking limits", ["promo-rules"], "pending", "storefront"]],
    [["fraud-check", "Fraud check", ["pay-card", "pay-wallet"], "pending", "storefront"],
     ["cash-limit", "Cash order limit", ["pay-cash"], "pending", "courier-app"]],
    [["order-confirm", "Order confirmation", ["fraud-check", "cash-limit", "promo-stacking"], "pending", "storefront"]],
    [["confirm-sms", "Confirmation SMS", ["order-confirm"], "pending", "storefront"],
     ["kitchen-ticket", "Send ticket to the kitchen", ["order-confirm"], "pending", "storefront"]],
    [["checkout-metrics", "Checkout funnel metrics", ["confirm-sms", "kitchen-ticket"], "pending", "storefront"]],
  ] },
  { key: "promo-engine", title: "Promotions engine", about: "Campaigns, audiences and a send schedule, with a review step before anything goes out (five layers, two loops).", budget: 2, layers: [
    [["campaign-model", "Campaign model", [], "done", "storefront"]],
    [["audience-rules", "Audience rules", ["campaign-model"], "done", "storefront"],
     ["discount-rules", "Discount rules", ["campaign-model"], "active", "storefront"]],
    [["send-schedule", "Send schedule", ["audience-rules"], "active", "storefront"],
     ["budget-cap", "Campaign budget cap", ["discount-rules"], "pending", "fictional-client"]],
    [["review-step", "Human review step", ["send-schedule", "budget-cap"], "pending", "storefront"]],
    [["campaign-report", "Campaign report", ["review-step"], "pending", "storefront"]],
  ] },
];

export function seedDemoGraphs(s: Store): string[] {
  const keys: string[] = [];
  s.allowNewLoops = true;   // an edge may open loop 2 or 3 here; the loop rows are written below
  for (const spec of [...SIMPLE, ...COMPLEX]) {
    const nodes = spec.layers.flat();
    const layerOf = new Map<string, number>(); spec.layers.forEach((l, i) => l.forEach(([k]) => layerOf.set(k, i)));
    s.upsertGraph(spec.key, spec.title, spec.about);
    new LabLevels(s).setLoopBudget(spec.key, spec.budget);   // a graph may be 4 x budget layers deep
    // every node arrives together with its edges; a wire that skips layers says why (it may leave one loop for a later one)
    for (const [key, title, parents, , tag] of nodes) {
      s.upsertNode({ graphKey: spec.key, key, title, tags: tag ? [tag] : [] });
      for (const p of parents) s.addEdge(spec.key, p, key, layerOf.get(key)! - layerOf.get(p)! > 1 ? "needed earlier than next step" : undefined);
    }
    s.db.prepare("UPDATE work_graph SET layered = 1 WHERE id = ?").run(s.graphId(spec.key));   // the database proves it is connected and three levels deep
    for (const [key, title, , state, tag] of nodes) {
      s.upsertNode({ graphKey: spec.key, key, title, tags: tag ? [tag] : [] });
      if (state === "done" || state === "active") {
        // progress counts passing evidence on the node's tasks; an active node must have a task before it can be set active
        s.upsertChecklistItem(key, "built", `${title}: built`);
        s.upsertChecklistItem(key, "tested", `${title}: tests pass`);
        s.addEvidence({ nodeKey: key, itemKey: "built", kind: "ci_job", pointer: `ci-${spec.key}-${key} (demo)`, result: "pass", note: "" });
        if (state === "done") s.addEvidence({ nodeKey: key, itemKey: "tested", kind: "test", pointer: `test_${key.replace(/-/g, "_")}`, result: "pass", note: "" });
        else s.upsertNode({ graphKey: spec.key, key, title, state: "active", tags: tag ? [tag] : [] });
      } else if (state === "blocked") {
        s.upsertNode({ graphKey: spec.key, key, title, state: "blocked", tags: tag ? [tag] : [] });
        s.openBlocker({ nodeKey: key, kind: "human", reason: "Waiting for the client to confirm this (demo)." });
      }
    }
    const gid = s.graphId(spec.key);
    s.deriveLoops(gid);
    ensureLoopRows(s.db, s.projectId, gid, depthOf(loadGraph(s.db, gid, 4)));
    keys.push(spec.key);
  }
  s.allowNewLoops = false;
  return keys;
}

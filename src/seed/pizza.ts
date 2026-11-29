// Demo seed: a FICTIONAL pizza delivery app ("Crust & Co."). It uses every feature once so the page has something to show.
// Usage: node dist/seed/pizza.js [folder]   (default: data/demo-pizza under this server; registry in data/registry.json)
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ProjectHub } from "../project.js";
import { Registry } from "../registry.js";
import { DEFAULT_REGISTRY, SERVER_ROOT, MIGRATIONS_DIR } from "../paths.js";
import { seedDemoGraphs } from "./demo-graphs.js";

const SLUG = "pizza-delivery";
const folder = path.resolve(process.argv[2] ?? path.join(SERVER_ROOT, "data", "demo-pizza"));
const registryFile = process.env.CW_REGISTRY ?? DEFAULT_REGISTRY;

function makeAppRepo(dir: string): { first: string; second: string } {
  const repo = path.join(dir, "crust-app");
  fs.mkdirSync(path.join(repo, "src", "dispatch"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src", "orders"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=demo", "-c", "user.email=demo@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "src", "orders", "intake.ts"), "export function acceptOrder(o: Order) {\n  return validate(o);\n}\n");
  fs.writeFileSync(path.join(repo, "src", "dispatch", "assign.ts"),
    "export function assignCourier(order: Order, couriers: Courier[]) {\n  const nearest = couriers[0];\n  return nearest;\n}\n");
  fs.writeFileSync(path.join(repo, ".env.local"), "PAYMENT_KEY=fictional-not-real\n");
  git("add", ".");
  git("commit", "-q", "-m", "Accept orders and assign a courier (first cut)");
  const first = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "src", "dispatch", "assign.ts"),
    "export function assignCourier(order: Order, couriers: Courier[]) {\n  const ranked = [...couriers].sort((a, b) => distance(a, order) - distance(b, order));\n  return ranked[0];\n}\n");
  git("commit", "-qam", "Assign the nearest courier by distance");
  const second = git("rev-parse", "HEAD");
  return { first, second };
}

async function main(): Promise<void> {
  if (fs.existsSync(path.join(folder, "project.db"))) {
    console.log(`demo already exists at ${folder}; delete that folder to reseed.`);
    return;
  }
  const registry = new Registry(registryFile);
  
  fs.mkdirSync(folder, { recursive: true });
  const commits = makeAppRepo(folder);

  const hub = new ProjectHub(registry, MIGRATIONS_DIR);
  const { store, db } = hub.register({ name: "Crust & Co. delivery (fictional demo)", dir: folder, allowNoCreator: true });
  const s = store;

  // Tags for filtering
  s.upsertTag("storefront", "subsystem");
  s.upsertTag("courier-app", "subsystem");
  s.upsertTag("fictional-client", "client");

  // Repo and work graphs
  await s.registerRepo("crust-app", path.join(folder, "crust-app"));
  s.upsertGraph("order-intake", "Order intake", "A customer's order enters the system and is checked against the menu.");
  s.upsertGraph("dispatch", "Courier dispatch", "Each checked order gets a courier, and nearby drops share one trip.");
  s.upsertGraph("tracking", "Live tracking", "The customer sees where the pizza is until it arrives.");
  s.upsertGraph("billing", "Payment and billing", "The order is paid for and the payment is recorded.");

  // Work nodes
  s.upsertNode({ graphKey: "order-intake", key: "accept-order", title: "Accept orders", description: "The storefront posts a pizza order; the intake checks it and stores it.", state: "pending", tags: ["storefront"] });
  s.upsertNode({ graphKey: "order-intake", key: "menu-check", title: "Check menu and sizes", description: "Reject orders with unknown toppings before dispatch.", state: "pending", tags: ["storefront"] });
  s.upsertNode({ graphKey: "dispatch", key: "assign-courier", title: "Assign the nearest courier", description: "Pick the courier closest to the kitchen, not the first one free.", state: "active", tags: ["courier-app"] });
  s.upsertNode({ graphKey: "dispatch", key: "route-batch", title: "Batch nearby drops", description: "Group drops that share a street into one route.", state: "pending", tags: ["courier-app"] });
  s.upsertNode({ graphKey: "tracking", key: "status-push", title: "Push status to the customer", description: "Send 'out for delivery' and 'arrived' messages.", state: "pending", tags: ["storefront"] });
  s.upsertNode({ graphKey: "billing", key: "payment-webhook", title: "Take payment on order", description: "Listen to the payment provider's webhook and mark the order paid.", state: "blocked", tags: ["storefront"] });
  s.addEdge("order-intake", "accept-order", "menu-check");
  s.addEdge("dispatch", "assign-courier", "route-batch");

  // Checklists and evidence
  s.upsertChecklistItem("accept-order", "unit-tests", "Intake tests pass");
  s.upsertChecklistItem("accept-order", "order-stored", "Order stored and visible to the kitchen");
  s.addEvidence({ nodeKey: "accept-order", itemKey: "unit-tests", kind: "ci_job", pointer: "ci-job-1041 (demo)", result: "pass", note: "all 34 intake tests green" });
  s.addEvidence({ nodeKey: "accept-order", itemKey: "order-stored", kind: "commit", pointer: commits.first, result: "pass", note: "first cut of intake" });
  s.upsertChecklistItem("assign-courier", "distance-rule", "Nearest courier chosen");
  s.upsertChecklistItem("assign-courier", "tests", "Dispatch tests pass");
  s.addEvidence({ nodeKey: "assign-courier", itemKey: "tests", kind: "test", pointer: "test_assign_nearest", result: "fail", note: "one case still picks the first courier" });
  s.upsertChecklistItem("menu-check", "menu-tests", "Menu checks pass");
  s.addEvidence({ nodeKey: "menu-check", itemKey: "menu-tests", kind: "ci_job", pointer: "ci-job-1040 (demo)", result: "pass", note: "" });
  s.upsertChecklistItem("payment-webhook", "sandbox", "Payment sandbox connected");

  s.addEvidence({ nodeKey: "assign-courier", itemKey: "distance-rule", kind: "commit", pointer: commits.second, result: "pass", note: "distance ranking merged" });


  // Decisions made by the agent, each with a scope
  s.makeDecision({ key: "distance-dispatch", text: "Dispatch by distance, not by who is free first", why: "Shorter drives mean fewer late pizzas; it is simple to explain to couriers.", nodeKeys: ["assign-courier", "route-batch"] });
  s.makeDecision({ key: "zone-pricing", text: "Price delivery by zone", why: "Customers understand zones; it avoids per-order maths at checkout.", nodeKeys: ["payment-webhook"] });
  s.comment({ decisionKey: "zone-pricing", body: "Fictional note: zones may change after the pilot.", author: "agent" });

  // Blockers: one human, one node-to-node
  s.openBlocker({ nodeKey: "payment-webhook", kind: "human", reason: "Waiting for the sandbox payment key from the client." });
  s.openBlocker({ nodeKey: "status-push", kind: "node", reason: "Needs the order to be stored first.", blockingNodeKey: "accept-order" });

  // Open decisions: short questions for the human (limit five)
  s.openDecision({ key: "sms-provider", question: "Which SMS provider should send delivery updates?", options: [
    { label: "Provider A", description: "cheapest per message" },
    { label: "Provider B", description: "fastest delivery receipts" },
    { label: "Provider C", description: "already used by the client's other app" },
  ], multiSelect: false, allowOther: true, recommendedLabel: "Provider B" });
  s.openDecision({ key: "payment-methods", question: "Which payment methods do we accept at launch?", options: [
    { label: "Card", description: "" },
    { label: "Cash on delivery", description: "couriers carry change" },
    { label: "Wallet", description: "" },
  ], multiSelect: true, allowOther: false });

  // Deadlines: one interval (counted from now) and one point in time
  s.setDeadline({ nodeKey: "assign-courier", intervalMinutes: 240, reason: "Ready for the Friday pilot", author: "agent" });
  s.setDeadline({ nodeKey: "payment-webhook", dueAt: new Date(Date.now() + 3 * 24 * 3600_000).toISOString(), reason: "Client launch date (demo)", author: "agent" });


  // Small chains and large branching graphs with loops
  const more = seedDemoGraphs(s);

  // Plan items and their graphs
  s.upsertPlanItem({ key: "take-orders", title: "Take orders", weight: 20, ordinal: 0, graphKeys: ["order-intake", "checkout-rebuild"] });
  s.upsertPlanItem({ key: "deliver", title: "Deliver pizzas", weight: 40, ordinal: 1, graphKeys: ["dispatch", "tracking", "kitchen-ops"] });
  s.upsertPlanItem({ key: "get-paid", title: "Get paid", weight: 25, ordinal: 2, graphKeys: ["billing", "loyalty", "receipts", "promo-engine"] });
  s.upsertPlanItem({ key: "launch-pilot", title: "Launch the pilot", weight: 15, ordinal: 3, graphKeys: ["order-intake", "dispatch", "tracking", "billing", ...more] });

  s.logAttempt({ nodeKey: "assign-courier", text: "Picked the first free courier; drives were too long." });
  s.logAttempt({ nodeKey: "assign-courier", text: "Ranked couriers by straight-line distance; late pizzas fell in the test run." });
  s.makeDecision({ key: "batch-nearby", text: "Group nearby drops into one trip", why: "Distance-based dispatch makes close drops easy to spot.", nodeKeys: ["route-batch"] });
  s.linkDecisions({ fromKey: "distance-dispatch", toKey: "batch-nearby" });

  // A human pauses the zone-pricing decision, so the UI shows a paused mark and the inbox has a line for the agent.
  s.decisionAction({ key: "zone-pricing", kind: "pause", comment: "Hold until finance reviews the zone map (demo)." });
  // A human answers the SMS question, so an answered question and a reply line exist.
  s.replyOpenDecision({ key: "sms-provider", optionLabels: ["Provider B"], comment: "Receipts matter most for the pilot (demo)." });

  s.heartbeat("agent", "demo-seed");
  db.close();
  hub.close();
  console.log(`seeded fictional demo "${SLUG}" at ${folder}`);
  console.log(`registry: ${registryFile}`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});

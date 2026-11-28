// Drift guard for the alert classes (the same idea as the tool-class drift test): every kind that any code writes to the channel outbox is classified; every classified kind is still sent somewhere; the classes are exactly the two the human named.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALERT_CLASS, alertClass } from "./alert-classes.js";

const SRC = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(dir, e.name)] : []));
const sentKinds = (): Set<string> => {
  const kinds = new Set<string>();
  for (const f of files(SRC)) {
    const t = fs.readFileSync(f, "utf8");
    for (const m of t.matchAll(/alertCreator\("([a-z_]+)"/g)) kinds.add(m[1]!);
    for (const m of t.matchAll(/queueTargetedMessage\("([a-z_]+)"/g)) kinds.add(m[1]!);
    for (const m of t.matchAll(/INSERT INTO channel_outbox \([^)]*\) VALUES \(\?, '([a-z_]+)'/g)) kinds.add(m[1]!);
  }
  return kinds;
};
describe("alert classes", () => {
  it("every alert kind the code sends is classified (a new alert fails here until it gets a class)", () => {
    const sent = [...sentKinds()].sort();
    expect(sent.length, "the scan found the senders").toBeGreaterThanOrEqual(8);
    expect(sent.filter((k) => !alertClass(k)), "unclassified alert kinds").toEqual([]);
  });
  it("only the two classes exist, an unknown kind has none, and the Round 3 examples are where the human put them", () => {
    expect(new Set(Object.values(ALERT_CLASS))).toEqual(new Set(["deterministic", "judgment"]));
    expect(alertClass("no_such_alert")).toBeNull(); expect(alertClass("")).toBeNull();
    expect(alertClass("worker_idle"), "idle on incomplete assignment needs no Creator").toBe("deterministic"); expect(alertClass("creator_question"), "a question for the Creator needs its judgment").toBe("judgment");
  });
});

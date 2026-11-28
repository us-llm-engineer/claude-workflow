// A read that is dropped must say so: readVerdicts answers, for every Reading reference at an address, whether a read by this session counts and why not.
// Slim: the three reasons, the case where it counts, the short-UUID match, and agreement with readableByToken (the verdict never promises what the real read refuses).
import { afterEach, describe, expect, it } from "vitest";
import { freshProject, type Fixture } from "../test-helpers.js";
import { LabLevels } from "./lab-levels.js";
import { fetchNodeDetails } from "./node-details.js";
import { readVerdictLines, readVerdicts, readableByToken, TOKEN_TTL_S } from "./node-reads.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());
const A = "creator-session-0001", FREE = "qr:doc-a~11111111-aaaa-bbbb-cccc-000000000001", GATED = "qr:doc-b~22222222-aaaa-bbbb-cccc-000000000002";

/** up -> down; down has a gated task and a free one, one reference each. */
function build(strict: boolean) {
  fx = freshProject(strict ? "verdict-strict" : "verdict-plain", { strict });
  const s = fx.store, db = fx.db;
  db.prepare("INSERT INTO agent_session (project_id, session_id) VALUES (?, ?)").run(s.projectId, A);
  s.upsertGraph("g", "G");
  for (const k of ["up", "down"]) s.upsertNode({ graphKey: "g", key: k, title: k });
  for (const k of ["gated", "free"]) db.prepare("INSERT INTO checklist_item (project_id, node_id, key, title) SELECT project_id, id, ?, ? FROM work_node WHERE key = 'down'").run(k, k);
  s.addEdge("g", "up", "down", undefined, [{ rule: "parses clean", tasks: ["gated"] }]);
  const ins = db.prepare("INSERT INTO lab_reading (project_id, checklist_item_id, node_id, address, title, added_by) SELECT c.project_id, c.id, c.node_id, ?, 't', 'agent' FROM checklist_item c WHERE c.key = ?");
  ins.run(FREE, "free"); ins.run(GATED, "gated");
}

describe("what a read does to a Reading reference", () => {
  it("no live token: not counted, and the reason names the node, fetch_node_details and the token life", () => {
    build(true);
    const [v] = readVerdicts(fx.store, FREE, A);
    expect(v).toMatchObject({ counts: false, node: "down", task: "free" });
    expect(v!.why).toMatch(/no live token.*"down".*fetch_node_details.*150 seconds/); expect(TOKEN_TTL_S).toBe(150);
    expect(readVerdictLines([v!]).join("\n")).toMatch(/NOT COUNTED for reference \d+ \(task "free"\)/);
  });

  it("with a live token it counts; the other session's token does not help; the gated task is not completable even with a token", () => {
    build(true);
    fetchNodeDetails(fx.store, "down", A);
    expect(readVerdicts(fx.store, FREE, A)[0]).toMatchObject({ counts: true, why: null });
    expect(readVerdicts(fx.store, FREE, "other-session-9999")[0]!.counts).toBe(false);
    const g = readVerdicts(fx.store, GATED, A)[0]!;
    expect(g.counts).toBe(false); expect(g.why).toMatch(/"gated" is not completable yet/);
    const lines = readVerdictLines(readVerdicts(fx.store, FREE, A)); expect(lines.join("\n")).toMatch(/This read counts for 1 Reading reference \(task free\)/);
  });

  it("the verdict agrees with the real read: counts exactly when readableByToken lets it count", () => {
    build(true);
    const agree = () => { for (const a of [FREE, GATED]) expect(readVerdicts(fx.store, a, A).filter((x) => x.counts).map((x) => x.id), a).toEqual(readableByToken(fx.store, a, A)); };
    agree(); fetchNodeDetails(fx.store, "down", A); agree();
    new LabLevels(fx.store).markReadByAddress(FREE, A); agree();
  });

  it("a cut-short UUID matches; an address nobody holds says nothing; a project that is not strict counts every read", () => {
    build(true);
    expect(readVerdicts(fx.store, "qr:doc-a~11111111", A)).toHaveLength(1);
    expect(readVerdicts(fx.store, "qr:doc-z~99999999", A)).toEqual([]); expect(readVerdictLines([])).toEqual([]);
    fx.cleanup(); build(false);
    expect(readVerdicts(fx.store, FREE, A)[0]!.counts).toBe(true); expect(readVerdicts(fx.store, GATED, A)[0]!.counts).toBe(true);
  });
});

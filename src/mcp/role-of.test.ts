// Who is calling: the role check fails CLOSED. A call whose session cannot be found is a Worker's when a Creator is registered.
import { describe, expect, it } from "vitest";
import { roleOf } from "./kit.js";

const creator = { session_id: "creator-session-1" };
const never = () => false;
describe("roleOf", () => {
  it("the Creator is known by its session id alone", () => expect(roleOf(creator, "creator-session-1", never)).toBe("creator"));
  it("a session that is neither the Creator nor a peer is a Worker", () => expect(roleOf(creator, "some-other-session", never)).toBe("worker"));
  it("a peer session is a peer", () => expect(roleOf(creator, "peer-session-1", (x) => x === "peer-session-1")).toBe("peer"));
  it("a call with no session id is a Worker when a Creator is registered (fail closed)", () => expect(roleOf(creator, null, never)).toBe("worker"));
  it("a peer check is never asked for a missing session", () => { let asked = false; roleOf(creator, null, () => { asked = true; return true; }); expect(asked).toBe(false); });
  it("an older project with no registered Creator treats every caller as the Creator", () => {
    expect(roleOf(undefined, null, never)).toBe("creator");
    expect(roleOf(null, "anyone", never)).toBe("creator");
  });
});

import { describe, it, expect } from "vitest";
import { readState, sizeOf } from "./imagerefs-model.js";

describe("readState", () => {
  it("says not read yet with no readers", () => { expect(readState([])).toBe("not read yet"); });
  it("counts each kind of attempt", () => {
    expect(readState([{ reader: "a", state: "read" }, { reader: "b", state: "read" }])).toBe("read by 2 sessions");
    expect(readState([{ reader: "a", state: "read" }, { reader: "b", state: "copied" }, { reader: "c", state: "obsolete" }])).toBe("read by 1 session; copied by 1, waiting for its Read; 1 read again needed after a compaction");
  });
});
describe("sizeOf", () => { it("uses B, KB and MB", () => { expect(sizeOf(900)).toBe("900 B"); expect(sizeOf(2048)).toBe("2.0 KB"); expect(sizeOf(3 * 1048576)).toBe("3.0 MB"); }); });

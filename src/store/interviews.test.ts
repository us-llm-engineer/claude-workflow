// The Interviews corner reads the human's answers back: the output of a read is split into the passage and its comments.
import { describe, expect, it } from "vitest";
import { parseRead } from "./interviews.js";

describe("parseRead", () => {
  it("returns the passage without the header line, and the comments block apart", () => {
    const out = "# s1~aaaa-bbbb (30 chars)\nOne per fetch, 2.5 minutes.\n\n--- comments (not part of the reference; written by agents, a research tool or the human) ---\n[agent 2026-11-23] Your own words.\n";
    expect(parseRead(out)).toEqual({ text: "One per fetch, 2.5 minutes.", comments: "[agent 2026-11-23] Your own words." });
  });
  it("a passage with no comments has none, and nothing printed gives an empty passage", () => {
    expect(parseRead("# s~u (5 chars)\nhello\n")).toEqual({ text: "hello", comments: "" });
    expect(parseRead("")).toEqual({ text: "", comments: "" });
  });
});

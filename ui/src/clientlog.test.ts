// Which page errors are the browser's own notices (logged quietly) and which are faults of the page's code (shown with their log id). log mwwaoiml-e62a8a.
import { describe, expect, it } from "vitest";
import { browserNotice } from "./clientlog.js";

describe("browserNotice", () => {
  it("a ResizeObserver loop warning (no Error object, line 0, col 0) is a browser notice", () => {
    expect(browserNotice(false, 0, 0)).toBe(true);
    expect(browserNotice(false, undefined, undefined)).toBe(true);
  });
  it("a fault of the page's code is never a notice: it has an Error object or a script position", () => {
    expect(browserNotice(true, 0, 0)).toBe(false);
    expect(browserNotice(false, 12, 0)).toBe(false);
    expect(browserNotice(false, 0, 7)).toBe(false);
    expect(browserNotice(true, 40, 3)).toBe(false);
  });
});

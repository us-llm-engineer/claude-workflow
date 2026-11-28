// Source-wiring guards for Ctrl+H: every hover effect of a Work node or Work graph asks the switch, and the key is bound once.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
const src = (f: string): string => readFileSync(new URL(f, import.meta.url), "utf8");
describe("the hover switch reaches every hover effect", () => {
  it("the node hover card, the graph hover options, the zoomed-out card pop-up and its tip all check hoverEnabled", () => {
    expect(src("canvas.ts")).toMatch(/core\.on\("mouseover", "node", \(ev\) => \{\s*if \(!hoverEnabled\(\)\) return;/);
    const g = src("graph-rects.ts"); expect(g).toMatch(/if \(sm && hoverEnabled\(\)\) showCard/); expect(g).toMatch(/if \(hoverEnabled\(\)\) showTip/);
  });
  it("turning hover off closes what is already open (card, options, pop-up)", () => {
    expect(src("canvas.ts")).toMatch(/onHoverChange\(\(on\) => \{ if \(!on\)/); expect(src("graph-rects.ts")).toMatch(/onHoverChange\(\(on\) => \{ if \(!on\) hideNow\(\); \}\)/);
  });
  it("Ctrl+H is bound once in main.ts, prevents the browser's History page, and the CSS hides the pop-ups under body.no-hover", () => {
    const m = src("main.ts"); expect(m.match(/isHoverKey\(e\)/g)).toHaveLength(1); expect(m).toMatch(/isHoverKey\(e\)\) \{ e\.preventDefault\(\); setHover/);
    const css = src("style.css"); for (const id of ["#hovercard", "#graph-rect-card", "#gr-tip", "#audit-tools"]) expect(css, id).toMatch(new RegExp(`body\\.no-hover[^{]*${id}`));
  });
  it("the loop box is restyled and rescaled: tinted fill, label pill, strokeLoops on zoom and after every render", () => {
    const c = src("canvas.ts"); expect(c).toMatch(/node\.loop-1[^}]*background-opacity": 0\.09/); expect(c).toMatch(/keepGraphsApart\(c\);/); expect(c).toMatch(/const ROWS_MAX = 3;/); expect(c).toMatch(/loopLabel\(\{ loop: l/); expect(c).toMatch(/text-background-opacity/); expect(c).toMatch(/cy\.on\("zoom", \(\) => \{ strokeLoops\(cy!\)/); expect(c).toMatch(/drawGraphRects\(c, onGraphTap\); strokeLoops\(c\);/);
    expect(c).toMatch(/climbLabel\(e\.reason\)/); expect(c).not.toMatch(/NO REASON GIVEN/);
  });
  it("the canvas uses the depth rule, the overlap pass, the quiet wires and the key; edges carry their keys", () => {
    const c = src("canvas.ts"); expect(c).toMatch(/tidyGraphs\(c, d\);\s*keepGraphsApart\(c\);/); expect(c).toMatch(/if \(state\.data\) \{ tidyGraphs\(cy, state\.data\); keepGraphsApart\(cy\); \}/);
    expect(c).toMatch(/selector: "edge\.quiet", style: \{ opacity: 0, events: "no" \}/); expect(c).toMatch(/srcKey: e\.src, dstKey: e\.dst/); expect(c).toMatch(/refreshWires\(\);/);
    const m = src("main.ts"); expect(m.match(/isWiringKey\(e\)/g)).toHaveLength(1); expect(m).toMatch(/isWiringKey\(e\)\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); setWiringHover/); expect(m).toMatch(/\}, true\);/);   // on the window, capture phase
  });
  it("saved drags are versioned with the layout, so an old arrangement cannot scramble the new layout", () => {
    const c = src("canvas.ts"); expect(c).toMatch(/LAYOUT_VERSION = "v3"/); expect(c).toMatch(/cw-graph-moves-\$\{LAYOUT_VERSION\}/); expect(c).toMatch(/cw-node-moves-\$\{LAYOUT_VERSION\}/); expect(c).not.toMatch(/`cw-(graph|node)-moves:\$/);
  });
  it("fades ease in and out; the orange climb is thin and always routed around nodes in its own lane; quiet wires fade, they do not vanish", () => {
    const c = src("canvas.ts");
    expect(c).toMatch(/selector: "node, edge", style: \{ "transition-property": "opacity", "transition-duration": 320/); expect(c).toMatch(/selector: "edge\.quiet", style: \{ opacity: 0, events: "no" \}/); expect(c).not.toMatch(/edge\.quiet", style: \{ display/);
    expect(c).toMatch(/selector: "node\.hfade", style: \{ opacity: 0\.16 \}/); expect(c).toMatch(/near !== null && !near\.has/);
    const climb = c.split("\n").find((l) => l.includes('selector: "edge.climb"'))!; expect(climb).toMatch(/width: 4,/); expect(climb).toMatch(/"line-outline-width": 2/); expect(climb).toMatch(/"font-size": 18/);
    expect(c.split("\n").find((l) => l.includes('selector: "edge.glink"'))!).toMatch(/width: 5,/);
    expect(c).toMatch(/if \(e\.hasClass\("climb"\)\) \{[^}]*routeOrthogonal\(obs, sb, tb, lane\)/s); expect(c).toMatch(/laneOfClimbs\(c\.edges\("\.climb"\)/);
  });
  it("the Ctrl+L effect waits 1 second of hover, and leaving cancels it", () => {
    const c = src("canvas.ts"); expect(c).toMatch(/window\.setTimeout\(\(\) => \{ wireHoverKey = k; refreshWires\(\); \}, WIRE_HOVER_MS\)/); expect(c).toMatch(/core\.on\("mouseout", "node", \(\) => \{ window\.clearTimeout\(wireHoverTimer\)/);
  });
  it("only the wirings (loop climbs) are ever hidden: the quiet class is set on .climb edges and nowhere else", () => {
    const c = src("canvas.ts"); expect(c).toMatch(/e\.toggleClass\("quiet", e\.hasClass\("climb"\) && !wireShown\(/); expect((c.match(/toggleClass\("quiet"/g) ?? []).length).toBe(1);
  });
  it("a node that carries a loop climb wears a ring: dashed = sends, dotted = receives, double = both; the legend shows the three", () => {
    const c = src("canvas.ts");
    for (const [cls, style] of [["wire-out", "dashed"], ["wire-in", "dotted"], ["wire-both", "double"]] as const) expect(c).toMatch(new RegExp(`selector: "node\\.${cls}", style: \\{[^}]*"outline-style": "${style}"`));
    expect(c).toMatch(/core\.edges\("\.climb"\)\.forEach\(\(e\) => \{ sends\.add\(String\(e\.data\("srcKey"\)\)\); gets\.add/);
    expect(c).toMatch(/n\.toggleClass\("wire-out", o && !i\); n\.toggleClass\("wire-in", i && !o\); n\.toggleClass\("wire-both", o && i\)/);
    const l = src("legend.ts"); for (const k of ["lg-ring-out", "lg-ring-in", "lg-ring-both"]) expect(l).toContain(k);
    const css = src("style.css"); for (const k of ["lg-ring-out", "lg-ring-in", "lg-ring-both"]) expect(css).toContain(k);
  });
  it("the in-working node's wirings are routed around boxes; the hover view's wirings are drawn plain; no mode shows all wirings", () => {
    const c = src("canvas.ts");
    expect(c).toMatch(/if \(e\.hasClass\("climb"\) && !inWork\(e\)\) return;/); expect(c).toMatch(/laneOfClimbs\(c\.edges\("\.climb"\)\.toArray\(\)\.filter\(\(e\) => inWork\(e\)\)/);
    expect(c).toMatch(/if \(cy && recent !== routedFor\) routeWires\(cy\)/);   // a new in-working node is re-routed
    expect(c).not.toMatch(/wiresAll|setWiresAll/); expect(src("wiring.ts")).not.toMatch(/cw-wire-mode|showAll|wiresAll/); expect(src("main.ts")).not.toMatch(/wiresAll/);
  });
});

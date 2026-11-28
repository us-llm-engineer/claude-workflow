// allow_worker, permission by permission: the request text the human reads in the desktop app, and the view of what each Worker holds.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freshProject, workerPermissionFixture, type Fixture } from "../test-helpers.js";
import { WORKER_PERMISSIONS, grantedPermissions, permissionsView, requestWorkerPermission, toolsOf, workerHasPermission } from "./worker-permissions.js";
import { TOOL_CLASS } from "./modes.js";

let fx: Fixture, perm: Awaited<ReturnType<typeof workerPermissionFixture>>, dir: string;
const S = "worker-session-0001";
beforeEach(async () => { fx = freshProject("wperm"); perm = await workerPermissionFixture(); dir = fs.mkdtempSync(path.join(os.tmpdir(), "wperm-")); });
afterEach(() => { perm.restore(); fx.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); delete process.env.CW_CLAUDE_MANAGE; });
const relay = (body: string) => { const f = path.join(dir, "cm"); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`); fs.chmodSync(f, 0o755); process.env.CW_CLAUDE_MANAGE = f; };

describe("permissions are tool classes", () => {
  it("every permission opens at least one tool, and every page tool a Worker could be refused belongs to exactly one permission", () => {
    for (const c of WORKER_PERMISSIONS) expect(toolsOf(c).length, c).toBeGreaterThan(0);
    const classes = new Set(Object.values(TOOL_CLASS));
    for (const c of classes) if (!["read", "mode", "peer"].includes(c)) expect(WORKER_PERMISSIONS as readonly string[], `class ${c} has no permission`).toContain(c);
  });
  it("an unknown class, a bad session id, a path-like session or a missing folder grant nothing", () => {
    perm.grant(fx.store.uuid, S, "note");
    expect(workerHasPermission(fx.store.uuid, S, "read")).toBe(false);
    expect(workerHasPermission(fx.store.uuid, "../etc", "note")).toBe(false);
    expect(workerHasPermission(fx.store.uuid, S, "note")).toBe(true);
    expect(grantedPermissions(fx.store.uuid)).toEqual({ [S]: ["note"] });
    fs.rmSync(perm.dir, { recursive: true, force: true });
    expect(workerHasPermission(fx.store.uuid, S, "note")).toBe(false); expect(grantedPermissions(fx.store.uuid)).toEqual({});
  });
});

describe("requestWorkerPermission", () => {
  it("a waiting request older than the Relay's queue time is not listed and may be asked again", () => {
    relay("echo '✓ queued 101010-beef: x'");
    requestWorkerPermission(fx.store, "my-proj", S, "plan", "the Worker splits its own graph into nodes", "c");
    fx.db.prepare("UPDATE worker_permission_request SET requested_at = '2026-01-01T00:00:00Z'").run();
    expect(permissionsView(fx.store)[0]!.waiting).toEqual([]);
    expect(() => requestWorkerPermission(fx.store, "my-proj", S, "plan", "the Worker splits its own graph into nodes", "c")).not.toThrow();
  });
  it("refuses a bad class, a short reason, an already granted permission and a Relay refusal, and records the refusal", () => {
    relay("echo 'refused: nope' >&2; exit 1");
    expect(() => requestWorkerPermission(fx.store, "p", S, "read", "x".repeat(20), "c")).toThrow(/one tool class/);
    expect(() => requestWorkerPermission(fx.store, "p", S, "note", "short", "c")).toThrow(/at least 15/);
    perm.grant(fx.store.uuid, S, "note");
    expect(() => requestWorkerPermission(fx.store, "p", S, "note", "x".repeat(20), "c")).toThrow(/already holds/);
    expect(() => requestWorkerPermission(fx.store, "p", S, "plan", "the Worker plans its node", "c")).toThrow(/did not take the request: refused: nope/);
    expect(fx.db.prepare("SELECT outcome, detail FROM worker_permission_request").all()).toEqual([{ outcome: "refused", detail: "refused: nope" }]);
    relay("echo 'something else'");
    expect(() => requestWorkerPermission(fx.store, "p", S, "plan", "the Worker plans its node", "c")).toThrow(/without queueing/);
  });
});

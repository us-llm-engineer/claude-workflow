// HTTP app for the local UI. Three guards run on every request:
//   1. Host must be 127.0.0.1:<port> or localhost:<port>, or a per-project browser host <alias>.localhost:<port> of a registered project (read-only, that project only; ). Anything else is refused (DNS rebinding).
//   2. State-changing requests must carry an Origin equal to the same origin as Host (CSRF).
//   3. Responses carry a strict content-security policy. Database text is rendered as text by the UI.
import { readTranscript, chatToCreator } from "../store/creator-transcript.js";
import { ALLOWED, MODES, MODE_LABEL, TOOL_CLASS, getMode, listSystemLog, logSystem, switchMode, type Mode } from "../store/modes.js";
import { diffSpecs, ensureVersion, listVersions, versionSpec } from "../store/graph-versions.js";
import { busFor } from "./change-bus.js";
import { readTraces } from "../store/traces.js";
import { stuckOnIdle } from "../store/trace-writer.js";
import { idleReminder, listGrants, nextWork, peerSearchGate, peerSearchRecord, peerSearches } from "../store/execution.js";
import { kindOf } from "../store/comm.js";
import { holdProblems, holdTasks, releaseHolds } from "../store/task-hold.js";
import { LabLevels } from "../store/lab-levels.js";
import { readVerdictLines, readVerdicts } from "../store/node-reads.js";
import { listInterviews } from "../store/interviews.js";
import { addSystem } from "../store/qr-systems.js";
import { claimEpoch, leaseRenew } from "../store/lease.js";
import { adoptCreator, creatorView, runningSessions, type SessionLister } from "../store/creator-adopt.js";
import { BYPASS_PHRASE, captureTerminal, creatorStatus, realRun as realCreatorRun, setIntervention, startCreator, stopCreator, type Run as CreatorRun } from "../store/creator-session.js";
import { findAll } from "../store/find.js";
import { HumanReferenceStore, type EditReference, type NewReference } from "../store/human-refs.js";
import { WebPictureStore } from "../store/web-pictures.js";
import { bytesAt, picturesOf, PICTURE_KINDS } from "../store/source-pictures.js";
import { sourceOf } from "../store/qr-confirm.js";
import { ensureByHumanSystem, registerSnapshot } from "../store/human-refs-qr.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { logError } from "../errlog.js";
import { brief, logEvent, newId } from "../obs/eventlog.js";
const SLOW_READ_MS = 1500;   // a read slower than this is logged even when it went well
const CLIENT_LOG_PER_MIN = 120;   // the most Web UI error lines taken a minute
import { z } from "zod";
import type { ProjectHub } from "../project.js";
import { decisionThread, nodeDetail, overview, readInbox, inboxPath } from "../store/read.js";
import { UserError } from "../util/errors.js";
import { UUID } from "../registry.js";
import { liveAgents, liveSessions } from "../sessions.js";
import { sharedSearch } from "../search/shared.js";
import { markObsolete } from "../store/reading-attempts.js";
import { PictureDue } from "../store/picture-due.js";
import type { IndexDoc } from "../search/service.js";
import type { Store } from "../store/store.js";
import { projectOfAuthority, projectOfCreator, projectOfPeer, projectOfSession, type Routed } from "../store/observe-route.js";
import type { ProjectEntry } from "../registry.js";
import { canonicalName } from "../store/comm.js";
import { hookBundle } from "../store/hooks-install.js";
import { listStops, liftStop } from "../store/worker-strikes.js";
import { SERVER_ROOT, STACKS_ROOT, UI_DIST } from "../paths.js";
import { readSection, warmSections } from "../store/qrref.js";

export interface AppOptions {
  port: number;
  hub: ProjectHub;
  uiDist?: string;
  /** Replaces the tmux runner of the headless Creator (tests); the real one runs tmux. */
  creatorRun?: CreatorRun;
  /** The running Claude Code sessions (tests inject a list; the real one reads ~/.claude/sessions). */
  sessions?: SessionLister;
  /** Where the Creator's hook files live (undefined: this server's folder; null: install no hooks, for tests). */
  hooksRoot?: string | null;
  /** The page token (tests fix it); by default a random one per server start. */
  pageToken?: string;
  /** Human-only write routes need the page token. main.ts turns it on; route tests leave it off. */
  guardHumanRoutes?: boolean;
}

/** The write routes that machines call: the hooks of the agents, the quick-read script, the session-host daemon, the CI collector and the lab scheduler. They hold no page token (they are not the page) and are attributed by session instead.
 *  Every other state-changing route belongs to the page: with guardHumanRoutes the page token is required (a hook that starts calling a new route must be listed here, and a test names the list). */
export const MACHINE_ROUTE = /^\/api\/projects\/[^/?]+\/(?:observe\/|cicd\/observe(?:\?|$)|hook(?:\?|$)|lease(?:\?|$)|idle(?:\?|$)|peer-search(?:\?|$)|research-gate(?:\?|$)|read-reset(?:\?|$)|reflections\/remind(?:\?|$)|subscribe-refs(?:\?|$)|lab\/(?:frame-state|attempt|peer-alerts\/delivered)(?:\?|$)|commit-approvals\/[^/?]+\/decide(?:\?|$))/;

/** True when the Cookie header carries the page token (compared in constant time). */
export function pageTokenOk(cookie: string | undefined, token: string): boolean {
  const got = /(?:^|;\s*)cw_page=([0-9a-f]+)/.exec(String(cookie ?? ""))?.[1] ?? "";
  return got.length === token.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(token));
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function allowedHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`];
}

/** The project a per-project browser host names: `<alias>.localhost:<port>` where the alias is a registered project. The browser tool is granted ONE project, so that host is the grant:
 *  the allowlist names `<alias>.localhost`, and the server serves only that project on it. Chrome resolves *.localhost to loopback itself. */
export function scopedProject(host: string, port: number, projects: { alias: string; id: string }[]): { alias: string; id: string } | null {
  const m = new RegExp(`^([a-z0-9]+(?:-[a-z0-9]+)*)\\.localhost:${port}$`).exec(host);
  return (m && projects.find((p) => p.alias === m[1])) || null;
}
/** What a per-project host may do: READ AND WRITE, but only within its one project: the page and
 *  its files (read), the project list (read, cut down to this project on the way out), and every route of this one project (read and write; the origin check and the page token
 *  still apply to writes, so only the page served on this host can write). Creating or touching another project stays refused. */
export function scopedAllows(method: string, url: string, project: { alias: string; id: string }): boolean {
  const read = method === "GET" || method === "HEAD";
  if (!read && !isStateChanging(method)) return false;
  const path = url.split("?")[0]!;
  if (!path.startsWith("/api/")) return read;
  if (path === "/api/projects") return read;
  return [project.alias, project.id].some((n) => path === `/api/projects/${n}` || path.startsWith(`/api/projects/${n}/`));
}

export function isStateChanging(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

const slugSchema = z.string().max(64).regex(new RegExp(`${UUID.source}|^[a-z0-9]+([-_][a-z0-9]+)*$`));
const keySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

export function buildApp(opts: AppOptions): FastifyInstance {
  // forceCloseConnections: open live-update streams must not hold up shutdown.
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, trustProxy: false, forceCloseConnections: true });
  const hosts = allowedHosts(opts.port);

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const host = req.headers.host ?? "";
    let scope: { alias: string; id: string } | null = null;
    if (!hosts.includes(host)) {
      scope = scopedProject(host, opts.port, opts.hub.registry.list());
      if (!scope) {
        reply.code(403).send({ error: "host header refused: this server answers only on 127.0.0.1 or localhost (or <project>.localhost for a registered project)" });
        return reply;
      }
      if (!scopedAllows(req.method, req.url, scope)) {
        reply.code(403).send({ error: `this is the browser view of ${scope.alias}: only that project (its page, its list entry and its own routes)` });
        return reply;
      }
      (req as FastifyRequest & { cwScope?: string }).cwScope = scope.alias;
    }
    if (isStateChanging(req.method)) {
      const origin = req.headers.origin;
      if (origin !== `http://${host}`) {
        reply.code(403).send({ error: "origin refused: state-changing requests must come from this same origin" });
        return reply;
      }
      if (opts.guardHumanRoutes && req.url.startsWith("/api/") && !MACHINE_ROUTE.test(req.url) && !pageTokenOk(req.headers.cookie, pageToken)) {
        reply.code(403).send({ error: "this route belongs to the Web UI page (the page token is missing or wrong): an agent cannot call it. Ask the human to do it in the page." });
        return reply;
      }
    }
  });

  // The event log: every write from the page, every failed request and every slow one, with its route, status, time, project and (for a
  // failure) the scrubbed body. The page's own polling GETs that went well are not logged (they would bury the rest). A failed request answers with its log id in a header.
  app.addHook("onResponse", async (req, reply) => {
    try {
      // A machine route (the hooks' and qr's own posts, one per agent tool call) is logged only when it failed or was slow: logging each would bury everything else.
      const ms = reply.elapsedTime, status = reply.statusCode, write = isStateChanging(req.method) && !MACHINE_ROUTE.test(req.url);
      if (!write && status < 400 && ms < SLOW_READ_MS) return;
      const route = (req as FastifyRequest & { routeOptions?: { url?: string } }).routeOptions?.url ?? null;
      logEvent("http", { id: (req as FastifyRequest & { cwLogId?: string }).cwLogId, method: req.method, route, path: req.url.split("?")[0], status, ms: Math.round(ms),
        project: (req.params as { slug?: string } | undefined)?.slug ?? null, scope: (req as FastifyRequest & { cwScope?: string }).cwScope ?? null,
        ...(status >= 400 ? { body: brief(req.body ?? null, 2000), error: (req as FastifyRequest & { cwError?: string }).cwError ?? null } : {}), ...(ms >= SLOW_READ_MS ? { slow: true } : {}) });
    } catch { /* never fail a response for its log line */ }
  });

  // The page token: only the page writes human references. The HTML page carries a per-start token in an HttpOnly,
  // SameSite=Strict cookie the browser sends back on its own same-origin requests; an agent calling the API has no reason to hold it. (A process of the same
  // user could still fetch the page first: the hooks refuse agent commands that call these routes; this guard stops the ordinary path.)
  const pageToken = opts.pageToken ?? crypto.randomBytes(24).toString("hex");
  app.addHook("onSend", async (_req, reply, payload) => {
    // A per-project browser host sees the project list cut down to its own project.
    const scoped = (_req as FastifyRequest & { cwScope?: string }).cwScope;
    if (scoped && _req.url.split("?")[0] === "/api/projects" && typeof payload === "string") {
      try { const j = JSON.parse(payload) as { projects?: { alias?: string }[] }; if (Array.isArray(j.projects)) { j.projects = j.projects.filter((p) => p.alias === scoped); payload = JSON.stringify(j); } } catch { /* not the list: leave it */ }
    }
    // The token goes only to a real page load: a browser sends Sec-Fetch-Dest: document on a navigation, and a script cannot set a Sec-Fetch-* header from a page. (A process that forges the header can still ask for it: the hooks refuse agent commands that do.)
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/html") && _req.headers["sec-fetch-dest"] === "document") reply.header("set-cookie", `cw_page=${pageToken}; HttpOnly; SameSite=Strict; Path=/`);
    reply.header("content-security-policy", CSP);
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("cross-origin-opener-policy", "same-origin");
    if (_req.url.startsWith("/api/")) reply.header("cache-control", "no-store");
    return payload;
  });

  const uiDist = opts.uiDist ?? UI_DIST;
  if (fs.existsSync(uiDist)) {
    // wildcard (the default), NOT false: with false the files are listed once at start, so a rebuild with new hashed asset names left the running page without its CSS and scripts (live run 2, finding F6) until the next restart.
    app.register(fastifyStatic, { root: uiDist, prefix: "/", dotfiles: "deny" });
  } else {
    app.get("/", async (_req, reply) => reply.code(503).type("text/plain").send("UI is not built. Run: npm run build"));
  }

  const project = (slug: string) => {
    const s = slugSchema.safeParse(slug);
    if (!s.success) throw new UserError("bad project: use its alias");
    return opts.hub.open(s.data);
  };

  // The unknown-name guard. A hook command carries its project's alias; when no project of that name is
  // registered (a deleted project, or entries a test run left behind) none of its rules can apply, so the routes the hooks ask answer "allow". It is answered HERE so that every copy of a hook,
  // older ones included, is disarmed. Before this, the 400 read as "the back-end did not answer" and the lease gate refused every peer tool of those sessions for a day and a half.
  const warnedUnknown = new Set<string>();
  const unknownProject = <T extends object>(slug: string, route: string, answer: () => T): (T & { unknown_project: true }) | null => {
    if (!slugSchema.safeParse(slug).success || opts.hub.registry.list().some((p) => p.alias === slug || p.id === slug)) return null;
    if (!warnedUnknown.has(slug)) { warnedUnknown.add(slug); logEvent("server", { event: "hook-unknown-project", project: slug, route, note: "a hook names a project that is not registered: it is answered 'allow'. Remove its entries from the settings file that installed it" }); }
    return { ...answer(), unknown_project: true as const };
  };

  app.setErrorHandler((err, req, reply) => {
    // The event log's id for this failure goes back in a header (the body stays as it was), and the error text is kept for the onResponse line.
    const logId = newId(); (req as FastifyRequest & { cwLogId?: string; cwError?: string }).cwLogId = logId; (req as FastifyRequest & { cwError?: string }).cwError = String((err as Error).message).slice(0, 2000);
    reply.header("x-cw-log-id", logId);
    if (err instanceof UserError) return reply.code(400).send({ error: err.message });
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: "bad input: " + err.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ") });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ error: "request refused" });
    // Every 5xx is written to the replayable log with its request body (secrets redacted), so it can be re-run (scripts/replay-error.mjs).
    const id = logError({ route: req.url, method: req.method, error: (err as Error).message, stack: (err as Error).stack, body: req.body, project: (req.params as { slug?: string } | undefined)?.slug ?? null });
    logEvent("server", { event: "http-500", http_log_id: logId, errors_jsonl_id: id, route: req.url.split("?")[0], method: req.method, error: String((err as Error).message).slice(0, 2000), stack: String((err as Error).stack ?? "").slice(0, 4000) });
    return reply.code(500).send({ error: `internal error${id ? ` (error ${id})` : ""}; see data/errors.jsonl (log id: ${logId})` });
  });

  // ---------- The Web UI's own errors ----------
  // The page reports a script error, an unhandled rejection or a failed API call here; the line goes into the event log (kind ui) and the reply is its id, which the page shows
  // in its error snackbar. Only the page posts (the page token guard); at most CLIENT_LOG_PER_MIN lines a minute, so a broken loop cannot flood the log.
  const clientLog = z.object({
    kind: z.enum(["error", "rejection", "api", "console", "csp"]), message: z.string().max(2000), stack: z.string().max(6000).optional(), page: z.string().max(500).optional(),
    release: z.string().max(60).optional(), ua: z.string().max(300).optional(), context: z.record(z.string(), z.unknown()).optional(),
  });
  let clientWindow = { minute: 0, n: 0 };
  const takeClientLog = (slug: string | null, body: unknown): { id: string | null; dropped?: boolean } => {
    const b = clientLog.parse(body ?? {});
    const minute = Math.floor(Date.now() / 60_000);
    if (clientWindow.minute !== minute) clientWindow = { minute, n: 0 };
    if (++clientWindow.n > CLIENT_LOG_PER_MIN) return { id: null, dropped: true };
    const { kind: what, ...rest } = b;
    return { id: logEvent("ui", { project: slug, what, ...rest, context: rest.context ? brief(rest.context, 1000) : undefined }) };
  };
  app.post("/api/client-log", async (req) => takeClientLog(null, req.body));
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/client-log", async (req) => takeClientLog(req.params.slug, req.body));

  // ---------- Observation (Stacks) ----------
  const refSchema = z.object({ doc: z.string().min(1).max(300), uuid: z.string().min(8).max(64), box: z.number().int().min(1).max(20).optional(), box_desc: z.string().max(600).optional(), desrc: z.string().max(400).optional() });
  const nameSchema = z.string().min(1).max(200);

  // Stale-while-revalidate for the two heavy Stacks: the last result is returned at once, tagged with its age, and a refresh runs after the reply. The first ever request computes.
  const swr = new Map<string, { value: Record<string, unknown>; at: number; busy: boolean; failed: string | null }>();
  const SWR_REFRESH_MS = 5_000;
  const tagged = (e: { value: Record<string, unknown>; at: number; busy: boolean; failed: string | null }) => ({ ...e.value, _sync: { computed_at: new Date(e.at).toISOString(), age_s: Math.round((Date.now() - e.at) / 1000), refreshing: e.busy, error: e.failed } });
  async function cachedStack(key: string, compute: () => Promise<Record<string, unknown>> | Record<string, unknown>): Promise<Record<string, unknown>> {
    const hit = swr.get(key);
    if (hit) {
      if (!hit.busy && Date.now() - hit.at > SWR_REFRESH_MS) {
        hit.busy = true;
        setImmediate(() => { void (async () => { try { hit.value = await compute(); hit.at = Date.now(); hit.failed = null; } catch (e) { hit.failed = e instanceof Error ? e.message.slice(0, 200) : "refresh failed"; } hit.busy = false; })(); });
      }
      return tagged(hit);
    }
    const e = { value: await compute(), at: Date.now(), busy: false, failed: null as string | null };
    swr.set(key, e);
    return tagged(e);
  }

  // "auto": the session-host daemon and qr serve every project, so they name none; the project is found from the Creator or the coder.
  app.addHook("preHandler", async (req, reply) => {
    const params = req.params as { slug?: string } | undefined;
    const route = req.routeOptions?.url ?? "";
    if (!params?.slug || !route.includes("/observe/")) return;
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    // A subscription push: qr names the subscribed project and says `subscribed=1`. The project then takes the event only when it is its own,
    // by the same routing as "auto" but over THIS project alone; another project's coder, or a session that is no member, is skipped and nothing is written.
    const subscribed = q.subscribed === "1" && params.slug !== "auto";
    if (params.slug !== "auto" && !subscribed) return;
    const kind = route.split("/observe/")[1];
    const b = (req.body ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    const all = opts.hub.registry.list();
    const projects = subscribed ? all.filter((e) => e.alias === params.slug || e.id === params.slug) : all;
    if (subscribed && !projects.length) return reply.code(404).send({ error: `no registered project "${params.slug}"` });
    let routed: Routed;
    if ((kind === "unread" || kind === "delegation") && !str(q.peer)) return reply.code(400).send({ error: "peer is required" });
    const lastSendAt = (p: ProjectEntry, peer: string) => (project(p.alias).db.prepare("SELECT max(at) AS at FROM obs_send WHERE project_id = ? AND peer = ?").get(project(p.alias).store.projectId, peer) as { at: string | null }).at;
    if (kind === "send" || kind === "task-check") { routed = projectOfCreator(projects, str(b.delegator), str(b.delegator_id)); if (!routed.project) { const a = projectOfAuthority(projects, opts.hub.comm.load(), str(b.delegator), str(b.delegator_id), str(b.peer)); if (a.project) routed = a; } }
    else if (kind === "reply") { routed = projectOfCreator(projects, str(b.to), str(b.to_id)); if (!routed.project) { const a = projectOfPeer(projects, str(b.from), lastSendAt); if (a.project) routed = a; } }
    else if (kind === "undecided") routed = projectOfCreator(projects, q.delegator, q.delegator_id);
    else if (kind === "whoami") { const r = projectOfSession(projects, opts.hub.comm.load(), str(q.session_id), lastSendAt); routed = r.project ? { project: r.project } : { skipped: r.skipped }; }
    else if (kind === "read" && b.source === "local") {   // a local read is routed by its session id ONLY (a peer it names is ignored:
      const r = projectOfSession(projects, opts.hub.comm.load(), str(b.session_id), lastSendAt);
      const mine = projects.find((p) => p.creator?.session_id === str(b.session_id));   // the project's own Creator reads too: its reads close the Reading references of the tasks it holds (rs-creator-read-first)
      routed = r.project && r.delegated ? { project: r.project } : mine ? { project: mine } : { skipped: r.skipped ?? `no project has delegated to ${r.peer}` };
    }
    else if (kind === "read" || kind === "unread" || kind === "delegation") routed = projectOfPeer(projects, str(kind === "read" ? b.peer : q.peer), (p, peer) => (project(p.alias).db.prepare("SELECT max(at) AS at FROM obs_send WHERE project_id = ? AND peer = ?").get(project(p.alias).store.projectId, peer) as { at: string | null }).at);
    else routed = { skipped: `the route ${kind} needs a project` };
    if (!routed.project && kind === "read" && b.source === "local" && str(b.peer)) return reply.send({ skipped: routed.skipped, peer_ignored: true });   //ays so
    if (!routed.project) return reply.send(kind === "undecided" ? { peer: q.peer ?? null, undecided: [], skipped: routed.skipped } : kind === "unread" ? { peer: q.peer ?? null, unread: [], skipped: routed.skipped } : kind === "delegation" ? { peer: q.peer ?? null, open: null, skipped: routed.skipped } : kind === "whoami" ? { peer: null, skipped: routed.skipped } : { skipped: routed.skipped });
    params.slug = routed.project.alias;
  });

  /** The git gate's rule file carries each coder's unread readings: rewritten when they change, only for coders that have a registered branch. Never breaks the call. */
  // Which project does this session create? The daemon asks every project; the one whose Creator it is answers with its internal id, which the daemon puts on the message.
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/creator-of", async (req) => {
    const b = z.object({ session: z.string().min(8).max(80) }).parse(req.body);
    const creator = opts.hub.registry.creatorOf(req.params.slug);
    return creator?.session_id === b.session ? { creator: true, project_id: project(req.params.slug).store.uuid, project: req.params.slug } : { creator: false };
  });

  // Checked by the daemon BEFORE it delivers a message that hands over atomic tasks, so a refused hand-over is never half sent.
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/task-check", async (req) => {
    const b = z.object({ tasks: z.array(z.string().min(8).max(80)).min(1).max(40), delegator: z.string().optional(), delegator_id: z.string().optional() }).parse(req.body);   // the delegator routes the call to its project (slug "auto"), like send
    const problems = holdProblems(project(req.params.slug).store, b.tasks);
    return { ok: problems.length === 0, problems };
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/reply", async (req) => {
    const rangeSchema = z.tuple([z.number().int().min(1), z.number().int().min(1)]);
    const touchSchema = z.object({ file: z.string().min(1).max(1000), ranges: z.array(rangeSchema).max(2000).optional(), snippets: z.array(z.string().max(100000)).max(500).optional(), created: z.boolean().optional(), bash: z.boolean().optional() });
    const b = z.object({ from: nameSchema, to: nameSchema, to_id: z.string().max(80).optional(), closed: z.boolean().optional(), at: z.string().optional(), touches: z.object({ reads: z.array(touchSchema).max(5000), edits: z.array(touchSchema).max(5000), unseen: z.number().int().min(0).max(100000).optional() }).optional() }).parse(req.body);
    const store = project(req.params.slug).store;
    const closed = b.closed !== false;
    const recorded = store.obs.recordReply({ from: b.from, to: b.to, at: b.at, closed });
    if (recorded && closed) releaseHolds(store, b.from, "closed", b.at);
    if (recorded && closed) store.passes.close(b.from, "closed", b.at);   // the Receiver's closing message ends its pass
    if (!recorded) return { recorded, attempt: null };
    // A reply with closed=false stays inside the delegation: the Code attempt closes only with the Receiver's closing send_message.
    if (!closed) return { recorded, attempt: null, closed: false };
    // The reply closes the interval: touched lines against assigned lines, then the totals go to the Creator as an alert.
    const at = b.at ?? new Date().toISOString();
    const roots = (store.db.prepare("SELECT path FROM repo WHERE project_id = ?").all(store.projectId) as { path: string }[]).map((r) => r.path);
    const repoRows = store.db.prepare("SELECT path, head_ref AS ref FROM repo WHERE project_id = ?").all(store.projectId) as { path: string; ref: string | null }[];
    // A closing reply always closes the coder's open attempts/Attempt 15 stayed open after the coder reported). If the touches payload breaks the
    // close, the attempts still close, judged without touches, and the failure is logged, never silently dropped.
    let closedAll: ReturnType<typeof store.attempts.closeAll>;
    try { closedAll = store.attempts.closeAll(b.from, at, b.touches as never, roots, repoRows); }
    catch (e) {
      console.error(`observe/reply: closing ${b.from} with its touches failed (${(e as Error).message}); closing without touches`);
      logError({ route: "observe/reply", method: "POST", project: req.params.slug, error: `closing ${b.from} with its touches failed: ${(e as Error).message}`, stack: (e as Error).stack, body: { from: b.from, to: b.to, closed: b.closed, at, touches: b.touches } });
      closedAll = store.attempts.closeAll(b.from, at, undefined, roots, repoRows);
    }
    for (const closed of closedAll) { store.obs.fireAttempt(opts.hub.registry.creatorOf(req.params.slug)?.name ?? b.to, b.from, store.attempts.alertText(b.from, closed.summary, { roots, repos: store.db.prepare("SELECT path, head_ref AS ref FROM repo WHERE project_id = ?").all(store.projectId) as { path: string; ref: string | null }[] }), at, "attempt", store.attempts.alertSeverity(closed.id)); store.attempts.countAlert(closed.id, at); }
    store.obs.rereadCheck(b.from, at);   // new edits may mean a passage needs reading again
    return { recorded, attempt: closedAll.at(-1)?.summary ?? null, attempts: closedAll.map((c) => c.summary) };
  });
  // The send gate: a coder gets no new message while one of its closed Code attempts is neither verified nor replayed.
  app.get<{ Params: { slug: string }; Querystring: { peer?: string } }>("/api/projects/:slug/observe/undecided", async (req) => {
    const peer = nameSchema.parse(req.query.peer);
    const store = project(req.params.slug).store;
    store.attempts.healStale();
    return { peer, undecided: store.attempts.openDecisions(peer).map((o) => ({ read_attempt_id: o.read_attempt_id, attempt_no: o.attempt_no, severity: o.severity })) };
  });
  // The unread-reading gate: the daemon asks this before it delivers any message a cloud coder sends.
  app.get<{ Params: { slug: string }; Querystring: { peer?: string } }>("/api/projects/:slug/observe/unread", async (req) => {
    const peer = nameSchema.parse(req.query.peer);
    return { peer, unread: project(req.params.slug).store.obs.unreadAssignments(peer) };
  });
  // A work-hash is bound to its addresses: the cloud broker asks here whether DOC~UUID was assigned to the hash's peer (read or not) before it runs a read or verify.
  app.get<{ Params: { slug: string }; Querystring: { peer?: string; ref?: string } }>("/api/projects/:slug/observe/assigned", async (req) => {
    const peer = nameSchema.parse(req.query.peer), m = /^([^~\s]+)~([0-9a-fA-F-]{8,36})$/.exec(String(req.query.ref ?? ""));
    if (!m) return { peer, assigned: false, reason: "ref must be DOC~UUID" };
    return { peer, ref: req.query.ref, assigned: project(req.params.slug).store.obs.isAssigned(peer, m[1]!, m[2]!.toLowerCase()) };
  });
  // The open delegation of a coder: the daemon asks before it lets a Receiver's send_message through.
  app.get<{ Params: { slug: string }; Querystring: { peer?: string; delegator?: string } }>("/api/projects/:slug/observe/delegation", async (req) => {
    const peer = nameSchema.parse(req.query.peer);
    return { peer, open: project(req.params.slug).store.obs.openDelegation(peer, req.query.delegator ? nameSchema.parse(req.query.delegator) : undefined) };
  });
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/overview", async (req) => {
    const p = project(req.params.slug);
    const title = (p.db.prepare("SELECT title FROM project LIMIT 1").get() as { title: string }).title;
    p.store.heartbeat("ui", "browser");
    return { id: p.id, title, ...overview(p.db, p.store.projectId), edgeReports: [], ideaDrafts: [], peers: [] };
  });

  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/send", async (req) => {
    const b = z.object({ delegator: nameSchema, delegator_id: z.string().max(80).optional(), peer: nameSchema, refs: z.array(refSchema).max(100), at: z.string().optional(), requires_no_commits: z.boolean().optional(), tasks: z.array(z.string().min(8).max(80)).max(40).optional() }).parse(req.body);
    const store = project(req.params.slug).store;
    const result = store.obs.recordSend(b);
    // A delegation with references opens the Receiver's pass (extractions + their full original sources, 20 minutes). A Worker takes delegations from one Creator at a time: a second delegator is told, the send itself stands.
    const pass = b.refs.length ? store.passes.grant({ send_id: result.send_id, delegator: b.delegator, peer: b.peer, docs: b.refs.map((r) => r.doc), at: b.at }) : { granted: false };
    if (b.tasks?.length) holdTasks(store, b.peer, b.delegator, b.tasks, b.at);
    // Only the Creator's delegations are code attempts; a project with no named Creator tracks every delegation.
    const creator = opts.hub.registry.creatorOf(req.params.slug);
    if (!creator?.name || creator.name === b.delegator || (!!b.delegator_id && creator.session_id === b.delegator_id)) {
      store.attempts.open(result.send_id, b.delegator, b.peer, b.at ?? new Date().toISOString(), result);
    }
    return { ...result, pass };
  });
  app.post<{ Params: { slug: string }; Body: { session_id?: string; owners?: string[]; mode?: string; address?: string; title?: string } }>("/api/projects/:slug/observe/owners", async (req) => {
    const sid = String(req.body?.session_id ?? ""), owners = Array.isArray(req.body?.owners) ? req.body.owners.map(String) : [], mode = String(req.body?.mode ?? "check");
    if (!/^[A-Za-z0-9._-]{8,80}$/.test(sid) || !owners.length) return { ok: false, reason: "session_id and owners are required" };
    const st = project(req.params.slug).store;
    const rows = owners.map((u) => st.db.prepare("SELECT c.id, c.key AS item, n.key AS node FROM checklist_item c JOIN work_node n ON n.id = c.node_id WHERE c.project_id = ? AND c.uuid = ?").get(st.projectId, u) as { id: number; item: string; node: string } | undefined)
      .map((r, i) => (r ? { ...r, uuid: owners[i]! } : null)).filter((r): r is { id: number; item: string; node: string; uuid: string } => !!r);
    if (mode === "check") return { ok: true, found: rows.map((r) => r.uuid) };
    if (opts.hub.registry.creatorOf(req.params.slug)?.session_id !== sid) return { ok: false, reason: "only the Creator of the project gives an extraction its owners (it registers the extractions)" };
    const address = String(req.body?.address ?? ""); if (!/^qr:[^~\s]+~[0-9a-fA-F-]{8,36}$/.test(address)) return { ok: false, reason: "address is qr:DOC~UUID" };
    if (mode === "detach") { const del = st.db.prepare("DELETE FROM lab_reading WHERE project_id = ? AND checklist_item_id = ? AND address = ? AND read_at IS NULL"); let n = 0; st.db.transaction(() => { for (const r of rows) n += del.run(st.projectId, r.id, address).changes; })(); return { ok: true, detached: n }; }
    if (mode !== "attach") return { ok: false, reason: "mode is check, attach or detach" };
    const title = String(req.body?.title ?? "").trim().slice(0, 300) || address, L = new LabLevels(st);
    try { const ids = st.db.transaction(() => {
        return rows.map((r) => L.addReading(r.node, r.item, address, title, sid));
      })(); return { ok: true, attached: rows.map((r, i) => ({ task: r.uuid, reading: ids[i] })) }; }
    catch (e) { return { ok: false, reason: (e as Error).message }; }
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/pending-alerts", async (req) => {
    const creator = opts.hub.registry.creatorOf(req.params.slug);
    // Attempts nobody has decided on yet are reminded about (every 10 minutes), each reminder counts as an alert.
    const st = project(req.params.slug).store;
    const digest = st.obs.isHeld(creator?.name) ? null : st.attempts.reminderDigest(10 * 60_000);
    if (digest) {
      const at = new Date().toISOString();
      st.obs.fireAttempt(creator?.name ?? "creator", digest.peer, digest.text, at, "attempt_note");
      for (const id of digest.ids) st.attempts.countAlert(id, at);
    }
    // The Creator's alerts carry its exact session id, so they reach that session whatever it is called now.
    // A project delivers alerts only to its own Creator (late-code-review's review of 1824b07): a row that names any other session is HELD, never sent by name,
    // so demo or copied data can never reach a real session. The Creator is matched by role name (no "(N)" suffix), under its registry name or its live name.
    const mine = new Set<string>();
    if (creator?.name) mine.add(canonicalName(creator.name).toLowerCase());
    if (creator) mine.add("creator");   // the Laboratory addresses the Creator by its role: the lab tools run in another process and do not know the session name
    const live = creator ? (await liveAgents())?.find((a) => a.id === creator.session_id) : undefined;
    if (live) mine.add(canonicalName(live.name).toLowerCase());
    const deliverable = creator ? project(req.params.slug).store.obs.pendingAlerts().filter((m) => mine.has(canonicalName(m.delegator).toLowerCase())) : project(req.params.slug).store.obs.pendingAlerts();
    return { messages: deliverable.map((m) => (creator && mine.has(canonicalName(m.delegator).toLowerCase()) ? { ...m, session: creator.session_id } : m)) };
  });
  app.post<{ Params: { slug: string }; Body: { session?: string } }>("/api/projects/:slug/idle", async (req) => {
    const none = unknownProject(req.params.slug, "idle", () => ({ stuck: [], delegated: [] })); if (none) return none;
    const st = project(req.params.slug).store, session = String(req.body?.session ?? "").slice(0, 80);
    const stuck = stuckOnIdle(st, session), work = idleReminder(st, session);
    // One answer for the Stop hook: the stuck-trace reminder and the delegated-node reminder (which names every parallel item), blocked once by the hook.
    return { stuck: stuck.stuck, delegated: work?.items ?? [], reminder: [stuck.reminder, work?.text].filter(Boolean).join("\n\n") || undefined };
  });

  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/read", async (req) => {
    const b = z.object({ peer: nameSchema.nullish(), verb: nameSchema, doc: z.string().max(300).nullish(), uuid: z.string().max(64).nullish(), ok: z.boolean(), source: z.enum(["cloud", "local"]), at: z.string().optional(), session_id: z.string().max(100).nullish() }).parse(req.body);
    const pj = project(req.params.slug); const st = pj.store;
    // A local coder has no work-hash: qr names it by the Claude Code session id, and only a member of THIS project is attributed (a stranger is recorded for nobody).
    // Only a CLOUD read names its coder (the broker checked the work-hash). A LOCAL read is attributed by its session id alone: a peer it names is ignored, and says so
    //ss must not clear a cloud coder's unread list). Attribution against mistakes, not authentication.
    const peerIgnored = b.source === "local" && !!b.peer;
    if (b.source === "local") {
      b.peer = null;
      if (b.session_id) { const r = projectOfSession([opts.hub.registry.list().find((e) => e.alias === req.params.slug)!].filter(Boolean), opts.hub.comm.load(), b.session_id, () => null); b.peer = r.peer ?? null; }
    }
    const rr = st.obs.recordRead(b); if (b.peer) { st.passes.settle(b.peer, b.at); }   // the last extraction read AND every source loaded: the pass ends
    // An exact read (verb read, passed) ticks the Reading references that point at it: the event does it, not the agent's word. A verify never does.
    if (b.verb === "read" && b.ok && b.doc && b.uuid) new LabLevels(st).markReadByAddress(`qr:${b.doc}~${b.uuid}`, b.source === "local" && b.session_id ? b.session_id : (b.peer ?? `session ${(b.session_id ?? "unknown").slice(0, 8)}`));   // a local read is an attempt of its session
    // The first read of a source makes its pictures due. A local read of either kind (the quick-read MCP's read, or a plain read command the read gate
    // lets through) arrives here, so neither skips the pictures. Done after the answer: finding a prompt's pictures can take seconds and the read must not wait.
    if (b.verb === "read" && b.ok && b.doc && b.uuid && b.source === "local" && b.session_id) { const sid = b.session_id, ref = `${b.doc}~${b.uuid}`; const slug = req.params.slug; setImmediate(() => { try { notePictureRead(slug, sid, ref); } catch { /* the MCP's own call reports why */ } }); }
    return peerIgnored ? { ...rr, peer_ignored: true } : rr;
  });
  // What a read of DOC~UUID by this session does to this project's Reading references, and why not. Records nothing.
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/read-status", async (req) => {
    const b = z.object({ session_id: z.string().regex(/^[A-Za-z0-9._-]{8,80}$/), ref: z.string().min(3).max(300) }).parse(req.body);
    const m = /^([^~\s]+)~([0-9a-fA-F-]{8,36})$/.exec(b.ref);
    if (!m) return { ok: false, reason: "ref must be DOC~UUID" };
    const pj = project(req.params.slug), entry = opts.hub.registry.list().find((e) => e.alias === req.params.slug);
    const peer = entry ? projectOfSession([entry], opts.hub.comm.load(), b.session_id, () => null).peer : null;
    if (!peer) return { ok: false, reason: "not a member" };
    const reader = b.session_id, verdicts = readVerdicts(pj.store, `qr:${m[1]}~${m[2]!.toLowerCase()}`, reader);
    return { ok: true, verdicts, lines: readVerdictLines(verdicts) };
  });
  /** Records the read of `ref` by session `sid` with project `alias` unless the source was already read in this session (any project). Returns whether it was the first
   *  read and the pictures of the source still due for the session. */
  const notePictureRead = (alias: string, sid: string, ref: string): { first: boolean; pictures: ReturnType<PictureDue["due"]>; note?: string } => {
    const doc = ref.split("~")[0]!, stores = allPictureStores(), dueOf = () => stores.flatMap((Q) => Q.due(sid)).filter((d) => d.source_doc === doc);
    if (stores.some((Q) => Q.sourceRead(sid, doc))) return { first: false, pictures: dueOf() };
    const src = sourceOf(doc);
    if (!src) return { first: false, pictures: [], note: `no subscribed system names a source ${doc}` };   // a document that is not a registered source (a file, a code trace) has no pictures
    return new PictureDue(project(alias).store, webPicturesOf).noteSourceRead(sid, ref, src);
  };
  // A session's context was compacted: its read attempts become obsolete, so it must read again to be Read.
  app.post<{ Params: { slug: string }; Body: { session_id?: string } }>("/api/projects/:slug/observe/compacted", async (req) => {
    const sid = String(req.body?.session_id ?? "");
    if (!/^[A-Za-z0-9._-]{8,80}$/.test(sid)) throw new Error("session_id is required (8 to 80 characters)");
    const st = project(req.params.slug).store;
    return { session_id: sid, obsolete: markObsolete(st.db, st.projectId, sid), pictures_obsolete: allPictureStores().reduce((n, P) => n + P.markObsolete(sid), 0) };
  });
  /** The picture stores of every registered project (a project that cannot be opened is skipped, never fails the gate). */
  const allPictureStores = (): PictureDue[] => opts.hub.registry.list().flatMap((e) => { try { return [new PictureDue(project(e.alias).store, webPicturesOf)]; } catch { return []; } });
  /** The pictures the Creators chose for a web source, from every project (a source is not owned by one project). */
  const webPicturesOf = (doc: string) => opts.hub.registry.list().flatMap((e) => { try { return new WebPictureStore(project(e.alias).store).forSource(doc); } catch { return []; } });
  app.get<{ Params: { slug: string }; Querystring: { session_id?: string; peer?: string } }>("/api/projects/:slug/read-gate", async (req) => {
    const slug = req.params.slug, st = project(slug).store;
    let peer: string | null = req.query.peer ?? null;
    if (!peer && req.query.session_id) { const e = opts.hub.registry.list().find((x) => x.alias === slug); peer = projectOfSession(e ? [e] : [], opts.hub.comm.load(), req.query.session_id, () => null).peer ?? null; }
    // Image references: pictures this session copied and has not read; the hook lets only a Read of exactly those paths through.
    const sid = req.query.session_id;
    // Pictures a read named (migration 131) are a duty of the SESSION, recorded in whichever project it read for; the hook of a session asks ONE project (found
    // 2026-11-24: recorded in demo-platform, asked by strict-build-plan, so nothing blocked). Every project's pictures of this session count here.
    const pictureStores = sid ? allPictureStores() : [];
    const images_to_read = sid ? pictureStores.flatMap((P) => P.toRead(sid)) : [];
    // While any is due, only qr_media_source_copy passes.
    const pictures_due = sid ? pictureStores.flatMap((P) => P.due(sid).map((d) => ({ id: d.id, ref: d.ref, source: d.source_doc, label: d.label }))) : [];
    if (!peer) return { peer: null, unread: [], images_to_read, pictures_due };
    // Second stage (plan decision 6): once the extractions are read, the full original sources on the pass must be loaded before any other tool is allowed.
    return { peer, unread: st.obs.unreadAssignments(peer).map((r) => ({ doc: r.doc, uuid: r.uuid, at: r.at })), sources: st.passes.sourcesToLoad(peer), expired: !!st.passes.expiredBlock(peer), images_to_read, pictures_due };
  });
  // fetch_original_source_content asks here whether the peer may load a source (an open, unexpired pass that lists it). The peer is named by its session (a member of THIS project) or by name for a cloud peer.
  app.post<{ Params: { slug: string }; Body: { session_id?: string; peer?: string; source?: string } }>("/api/projects/:slug/observe/source-fetch", async (req) => {
    const slug = req.params.slug, st = project(slug).store, source = String(req.body?.source ?? "");
    if (!source) return { ok: false, reason: "source: the DOC of the extraction whose original you want" };
    let peer: string | null = req.body?.peer ?? null;
    if (!peer && req.body?.session_id) { const e = opts.hub.registry.list().find((x) => x.alias === slug); peer = projectOfSession(e ? [e] : [], opts.hub.comm.load(), req.body.session_id, () => null).peer ?? null; }
    if (!peer) return { ok: false, reason: "this session is not a member of the project, so it holds no pass" };
    const r = st.passes.fetch(peer, source); 
    return r;
  });
  // The sweep (manual, event-driven: the daemon's own tick calls it): every pass past its 20-minute clock is closed 'expired'; the caller sends each peer the closing message and blocks it until its next delegation.
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/pass-sweep", async (req) => {
    const st = project(req.params.slug).store, due = st.passes.expireDue();
    return { expired: due.map((p) => ({ peer: p.peer, delegator: p.delegator, send_id: p.send_id, granted_at: p.granted_at, expires_at: p.expires_at })) };
  });
  // subscribe(project) of session-host: the same subscription add_system_of_refs writes, asked over HTTP by the wrapper. Idempotent (a second call is created:false); an unknown project is refused with the known aliases.
  app.post<{ Params: { slug: string }; Body: { file_path_to_qr_refs?: string } }>("/api/projects/:slug/subscribe-refs", async (req, reply) => {
    const slug = req.params.slug, list = opts.hub.registry.list(), e = list.find((x) => x.alias === slug);
    if (!e) return reply.code(404).send({ error: `no registered project "${slug}"; known projects: ${list.map((x) => x.alias).join(", ") || "none"}` });
    const folder = req.body?.file_path_to_qr_refs; if (typeof folder !== "string" || !folder) return reply.code(400).send({ error: "file_path_to_qr_refs: the absolute path of the quick-read folder" });
    try { const r = addSystem({ alias: e.alias, id: e.id }, folder); return { project: e.alias, system: r.qr_dir, subscription: r.file, created: r.created }; }
    catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  // A peer was compacted (compact_after_usage_limit, or any compaction): its reads reset to unread. The caller names the peer, or a session that is a member of this project.
  app.post<{ Params: { slug: string }; Body: { peer?: string; session_id?: string } }>("/api/projects/:slug/read-reset", async (req) => {
    const slug = req.params.slug, st = project(slug).store;
    let peer: string | null = req.body?.peer ?? null;
    if (!peer && req.body?.session_id) { const e = opts.hub.registry.list().find((x) => x.alias === slug); peer = projectOfSession(e ? [e] : [], opts.hub.comm.load(), req.body.session_id, () => null).peer ?? null; }
    if (!peer) return { peer: null, reset: 0 };
    const reset = st.obs.resetReads(peer);
    const sid = req.body?.session_id; const obsolete = sid && /^[A-Za-z0-9._-]{8,80}$/.test(sid) ? markObsolete(st.db, st.projectId, sid) : 0;   // the session's Reading-reference attempts go obsolete too (rs-read-state reset-on-compaction)
    return { peer, reset, obsolete };
  });
  // Who a Claude Code session is (qr whoami): the member's name and project, or the reason it is nobody's.
  app.get<{ Params: { slug: string }; Querystring: { session_id?: string } }>("/api/projects/:slug/observe/whoami", async (req) => {
    const slug = req.params.slug, e = opts.hub.registry.list().find((x) => x.alias === slug);
    const r = projectOfSession(e ? [e] : [], opts.hub.comm.load(), req.query.session_id, () => null);
    return r.peer ? { peer: r.peer, project: slug } : { peer: null, skipped: r.skipped ?? "this session is not a member of any project" };
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/sweep", async (req) => {
    const b = z.object({ active: z.array(nameSchema).max(200), at: z.string().optional(), idle: z.array(z.object({ peer: nameSchema, since: z.string().max(40) })).max(200).optional() }).parse(req.body);
    const pj = project(req.params.slug);
    // The daemon calls this every 20 s with the live sessions: migrated (legacy) members get their session id and location here.
    opts.hub.syncComm(pj.id);
    const ag = await liveAgents();
    if (ag && opts.hub.comm.enabled(pj.id)) opts.hub.comm.fillIds(pj.id, ag);
    return { reminders: pj.store.obs.sweep(b.active, b.at, b.idle ?? []) };
  });
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/lab/peer-alerts", async (req) => {
    const st = project(req.params.slug).store;
    const sessions = new Map((st.db.prepare("SELECT peer, session_id FROM lab_assignment WHERE project_id = ?").all(st.projectId) as { peer: string; session_id: string | null }[]).map((r) => [r.peer, r.session_id]));
    return { alerts: st.obs.undeliveredPeerAlerts().map((a) => ({ ...a, session_id: sessions.get(a.peer) ?? null })) };
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/lab/peer-alerts/delivered", async (req) => {
    const b = z.object({ ids: z.array(z.number().int().positive()).max(200) }).parse(req.body);
    project(req.params.slug).store.obs.markPeerAlertsDelivered(b.ids, new Date().toISOString());
    return { ok: true };
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/alerts-delivered", async (req) => {
    const b = z.object({ ids: z.array(z.number().int().positive()).max(1000) }).parse(req.body);
    project(req.params.slug).store.obs.markAlertsDelivered(b.ids);
    return { ok: true };
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/work-hash", async (req) => {
    const b = z.object({ peer: nameSchema, masked: z.string().max(60).regex(/\u2026/, "only a masked work-hash may reach this database") }).parse(req.body);
    project(req.params.slug).store.obs.notifyWorkHash(b.peer, b.masked);
    return { ok: true };
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/coder-cap", async (req) => {
    const b = z.object({ peer: nameSchema.optional(), min_minutes: z.number().positive(), max_minutes: z.number().positive() }).parse(req.body);
    return project(req.params.slug).store.obs.defineCoderCap(b.min_minutes * 60, b.max_minutes * 60, b.peer);
  });

  app.post<{ Params: { slug: string; id: string } }>("/api/projects/:slug/code-attempts/:id/deal", async (req) => {
    const b = z.object({ action: z.enum(["reject", "replay", "requeue"]) }).parse(req.body);
    const st = project(req.params.slug).store, id = Number(req.params.id);
    const result = st.attempts.dealWithMismatch(id, b.action, [], { reason: "Decided by the human in the Web UI.", brief_change: "none" }, { actor: "human" }) as { result: string; verdict: string };
    // The Creator hears about a decision the human made in the page (over the same alert channel), so it never works from a stale picture.
    const row = st.attempts.get(id);
    if (row && !result.result.startsWith("nothing") && !result.result.startsWith("already")) {
      const creator = opts.hub.registry.creatorOf(req.params.slug);
      st.obs.fireAttempt(creator?.name ?? "creator", row.summary.peer, `The human pressed ${b.action === "reject" ? "Reject" : b.action === "requeue" ? "Re-queue" : "Replay"} in the Web UI on read_attempt_id ${id} (${row.summary.peer}): ${result.result}.`, new Date().toISOString(), "attempt_note");
    }
    // Wakes the session-host daemon, which watches this file, so the Creator's alert and a replay go out at once.
    try { fs.writeFileSync(process.env.CGCP_WAKE_FILE ?? path.join(os.homedir(), ".claude/mcp-servers/session-host/run/wake-alerts"), String(Date.now())); } catch { /* the daemon's own fallback tick still delivers */ }
    return result;
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/pending-replays", async (req) => ({ replays: project(req.params.slug).store.attempts.pendingReplays() }));
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/observe/replay-sent", async (req) => {
    const b = z.object({ id: z.number().int().min(1) }).parse(req.body);
    project(req.params.slug).store.attempts.replaySent(b.id);
    return { ok: true };
  });
  // Read-only: the decision queue (for the session-start hook after a compaction, and the Web UI).
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/code-attempts/open-decisions", async (req) => {
    const st = project(req.params.slug).store, open = st.attempts.openDecisions(), workflow = st.obs.openAlerts();
    return { count: open.length + workflow.length, open_alerts: open, workflow_alerts: workflow, reading_state: st.obs.readingState(), holds: st.obs.openHolds() };
  });
  app.get<{ Params: { slug: string }; Querystring: { peer?: string } }>("/api/projects/:slug/code-attempts", async (req) => {
    const p = project(req.params.slug);
    return { creator: opts.hub.registry.creatorOf(req.params.slug) ?? null, holds: p.store.obs.openHolds(), ...(p.store.attempts.list(req.query.peer || undefined) as object) };
  });

  app.get("/api/projects", async () => ({
    projects: opts.hub.registry.list().map((p) => ({ p, s: opts.hub.open(p.id).store })).map((x) => ({ id: x.p.id, dir: x.p.dir, title: x.s.title(), alias: x.s.alias() })),
  }));

  app.get<{ Params: { slug: string; id: string } }>("/api/projects/:slug/nodes/:id", async (req) => {
    const p = project(req.params.slug);
    const id = z.coerce.number().int().positive().safeParse(req.params.id);
    if (!id.success) throw new UserError("bad node id");
    return nodeDetail(p.db, p.store.projectId, id.data);
  });

  app.get<{ Params: { slug: string; id: string }; Querystring: { page?: string; page_size?: string } }>("/api/projects/:slug/nodes/:id/traces", async (req) => {
    const p = project(req.params.slug);
    const id = z.coerce.number().int().positive().safeParse(req.params.id);
    if (!id.success) throw new UserError("bad node id");
    const q = z.object({ page: z.coerce.number().int().min(1).default(1), page_size: z.coerce.number().int().min(1).max(50).default(15) }).safeParse(req.query);
    if (!q.success) throw new UserError("bad page or page_size (page 1 or more, page_size 1 to 50)");
    return readTraces(p.db, p.store.projectId, id.data, q.data.page, q.data.page_size);
  });

  app.get<{ Params: { slug: string; key: string } }>("/api/projects/:slug/decisions/:key", async (req) => {
    const p = project(req.params.slug);
    const key = keySchema.safeParse(req.params.key);
    if (!key.success) throw new UserError("bad decision key");
    return decisionThread(p.db, p.store.projectId, key.data);
  });

  app.get<{ Params: { slug: string }; Querystring: { q?: string } }>("/api/projects/:slug/search", async (req) => {
    const p = project(req.params.slug);
    const q = String(req.query.q ?? "").slice(0, 200);
    return { results: p.store.search(q) };
  });

  // Find (Ctrl+F): every kind of item the canvas and the left panel can show, each with the place to go.
  app.get<{ Params: { slug: string }; Querystring: { q?: string } }>("/api/projects/:slug/find", async (req) => {
    const p = project(req.params.slug);
    return { results: await findAll(p.store, String(req.query.q ?? "").slice(0, 200)) };
  });

  app.get<{ Params: { slug: string } }>("/api/projects/:slug/inbox", async (req) => {
    const p = project(req.params.slug);
    return { lines: readInbox(inboxPath(p.dir)), pending: p.store.pendingHumanActions() };
  });

  // Server-Sent Events. A fingerprint of the newest rows is polled once a second, so a write made by the
  // MCP process (a separate process) also reaches the page.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/events", async (req, reply) => {
    const p = project(req.params.slug);
    const fingerprint = () =>
      JSON.stringify([
        p.store.obs.fingerprint(),
        p.db
          .prepare(
            `SELECT (SELECT COALESCE(MAX(id),0) FROM notification) AS n,
                    (SELECT COALESCE(MAX(id),0) FROM human_action) AS h,
                    (SELECT COALESCE(MAX(id),0) FROM decision_event) AS d,
                    (SELECT COALESCE(MAX(id),0) FROM deadline) AS dl,
                    (SELECT COALESCE(MAX(last_seen_at),'') FROM presence WHERE role <> 'ui') AS seen,
                    (SELECT COUNT(*) FROM work_node) AS nodes,
                    (SELECT COUNT(*) FROM evidence) AS ev,
                    (SELECT COALESCE(MAX(id),0) FROM attempt_entry) AS att,
                    (SELECT COALESCE(MAX(id),0) FROM code_commit) AS cc,
                    (SELECT COALESCE(MAX(id),0) FROM code_event) AS ce,
                    (SELECT COUNT(*) FROM code_attempt WHERE verdict = 'in_queue' AND ended_at IS NOT NULL) AS cq,
                    (SELECT COALESCE(MAX(id),0) FROM container_move) AS cm,
                    (SELECT COALESCE(MAX(id),0) FROM commit_code_section) AS cs,
                    (SELECT COALESCE(MAX(id),0) FROM review_round) AS rr,
                    (SELECT COALESCE(MAX(id),0) FROM code_container) AS cc2,
                    (SELECT COUNT(*) FROM channel_outbox WHERE delivered_at IS NULL) AS ch,
                    (SELECT COALESCE(MAX(last_error),'') FROM channel_outbox WHERE delivered_at IS NULL) AS che`,
          )
          .get(),
      ]);
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "content-security-policy": CSP,
    });
    reply.raw.write("retry: 2000\n\n");
    let last = fingerprint();
    reply.raw.write(`event: update\ndata: ${last}\n\n`);
    // Woken by the change bus (a write by any process), never by a clock; the comment line below only keeps the connection from being closed by proxies.
    const off = busFor(opts.hub).on(p.id, () => {
      try {
        const now = fingerprint();
        if (now !== last) { last = now; reply.raw.write(`event: update\ndata: ${now}\n\n`); }
      } catch { off(); }
    });
    const keep = setInterval(() => { try { reply.raw.write(": keepalive\n\n"); } catch { clearInterval(keep); } }, 25_000);
    req.raw.on("close", () => { off(); clearInterval(keep); });
  });

  app.post<{ Params: { slug: string } }>("/api/projects/:slug/visit", async (req) => {
    const p = project(req.params.slug);
    p.store.markSeen();
    return { ok: true };
  });

  app.post<{ Params: { slug: string }; Body: { ids?: number[] } }>("/api/projects/:slug/notifications/delete", async (req) => {
    const p = project(req.params.slug);
    const ids = z.array(z.number().int().positive()).max(1000).parse(req.body?.ids ?? []);
    return { ok: true, deleted: p.store.deleteNotifications(ids) };
  });

  app.post<{ Params: { slug: string } }>("/api/projects/:slug/notifications/clear-non-decision", async (req) => {
    const p = project(req.params.slug);
    return { ok: true, deleted: p.store.clearNonDecisionNotifications() };
  });

  app.post<{ Params: { slug: string; key: string; action: string }; Body: { comment?: string } }>(
    "/api/projects/:slug/decisions/:key/:action",
    async (req) => {
      const p = project(req.params.slug);
      const key = keySchema.safeParse(req.params.key);
      const action = z.enum(["pause", "resume", "reject"]).safeParse(req.params.action);
      if (!key.success || !action.success) throw new UserError("bad decision key or action");
      const comment = z.string().max(2000).parse(req.body?.comment ?? "");
      const id = p.store.decisionAction({ key: key.data, kind: action.data, comment });
      return { ok: true, human_action_id: id };
    },
  );

  // Tantivy child process (see src/search/service.ts). Started on the first search, not at boot.
  const search = sharedSearch();
  const dirtyOf = (slug: string) => search.markDirty(project(slug).id);
  const idOf = (v: string) => z.coerce.number().int().positive().parse(v);

  app.get("/api/search/status", async () => search.status());

  // The Definition View's one data source; the definition_analytics MCP contract is this same function. Query: kinds (comma list, the link kinds to use; a kind may carry a weight as kind:2), window_minutes, resolution, runs, bucket_minutes, restart (comma list of definition ids).
  // ---------- Human references: reading is open; every write needs the page token, so only the page writes ----------
  const fromPage = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const ok = pageTokenOk(req.headers.cookie, pageToken);
    if (!ok) reply.code(403).send({ error: "only the Web UI page writes human references (the page token is missing or wrong); agents read them with get_human_reference" });
    return ok;
  };
  app.get<{ Params: { slug: string }; Querystring: { source?: string; intent?: string; q?: string; from?: string; to?: string; pushed?: string } }>("/api/projects/:slug/human-refs", async (req) => {
    const H = new HumanReferenceStore(project(req.params.slug).store), q = req.query;
    const pushed = q.pushed === "never" || q.pushed === "sent" || q.pushed === "cancelled-only" ? q.pushed : undefined;
    return { intents: H.intents(), references: H.list({ source: q.source || undefined, intent: q.intent || undefined, q: q.q || undefined, from: q.from || undefined, to: q.to || undefined, pushed }) };
  });
  app.post<{ Params: { slug: string }; Body: NewReference }>("/api/projects/:slug/human-refs", async (req, reply) => {
    if (!fromPage(req, reply)) return reply;
    const H = new HumanReferenceStore(project(req.params.slug).store), ref = H.create(req.body ?? ({} as NewReference));
    // The frozen snapshot goes into the project's by-human system of references at once. If that fails the reference is kept and the reason is returned.
    try {
      const reg = opts.hub.registry.get(req.params.slug), sys = ensureByHumanSystem({ alias: reg.alias, id: reg.id, dir: reg.dir, hasCreator: !!opts.hub.registry.creatorOf(req.params.slug) });
      const q = registerSnapshot(sys, reg.dir, ref);
      return H.setQr(ref.id, q.doc, q.uuid);
    } catch (e) { return { ...ref, qr_error: (e as Error).message }; }
  });
  app.patch<{ Params: { slug: string; id: string }; Body: EditReference & Record<string, unknown> }>("/api/projects/:slug/human-refs/:id", async (req, reply) => {
    if (!fromPage(req, reply)) return reply;
    return new HumanReferenceStore(project(req.params.slug).store).edit(Number(req.params.id), req.body ?? {});
  });
  //: the suggest-more drawer reads suggestions and the page adds one as an add-in (gathered now; the pick's details stay fixed).
  app.get<{ Params: { slug: string; id: string } }>("/api/projects/:slug/human-refs/:id/suggestions", async (req) => { const H = new HumanReferenceStore(project(req.params.slug).store), id = Number(req.params.id); return { reference: H.get(id), suggestions: H.suggestions(id) }; });
  app.post<{ Params: { slug: string; id: string }; Body: { kind?: string; value?: string; reason?: string } }>("/api/projects/:slug/human-refs/:id/addins", async (req, reply) => {
    if (!fromPage(req, reply)) return reply;
    return new HumanReferenceStore(project(req.params.slug).store).addAddin(Number(req.params.id), String(req.body?.kind ?? ""), String(req.body?.value ?? ""), String(req.body?.reason ?? ""));
  });
  app.post<{ Params: { slug: string; id: string }; Body: { clarification?: string; cancel?: string } }>("/api/projects/:slug/human-refs/:id/push", async (req, reply) => {
    if (!fromPage(req, reply)) return reply;
    const creator = opts.hub.registry.creatorOf(req.params.slug)?.name ?? null;
    return new HumanReferenceStore(project(req.params.slug).store).push(Number(req.params.id), String(req.body?.clarification ?? ""), creator, new Date().toISOString(), typeof req.body?.cancel === "string" ? req.body.cancel : undefined);
  });

  // ---- Pictures of sources. A Work item shows the pictures of the sources its tasks' Reading references cite:
  // derived from the transcript for a prompt or interview, chosen by the Creator for a web page. The picture route re-reads the original and checks its hash.
  const sourcePicturesOf = (doc: string) => { const src = sourceOf(doc); return src && (PICTURE_KINDS as readonly string[]).includes(src.kind) ? { src, pictures: picturesOf(src, webPicturesOf) } : null; };
  app.get<{ Params: { slug: string; key: string } }>("/api/projects/:slug/nodes/:key/image-references", async (req) => {
    const st = project(req.params.slug).store;
    const node = st.db.prepare("SELECT id FROM work_node WHERE project_id = ? AND key = ?").get(st.projectId, req.params.key) as { id: number } | undefined;
    if (!node) throw new UserError(`no Work item "${req.params.key}" in this project`);
    const docs = [...new Set((st.db.prepare("SELECT address FROM lab_reading WHERE node_id = ? ORDER BY id").all(node.id) as { address: string }[])
      .map((r) => /^qr:([^~\s]+)~/.exec(r.address)?.[1]).filter((d): d is string => !!d))];
    const readers = st.db.prepare("SELECT reader, state, at FROM picture_duty WHERE project_id = ? AND sha256 = ? ORDER BY id");
    const out: unknown[] = [];
    for (const doc of docs) {
      let found: ReturnType<typeof sourcePicturesOf>; try { found = sourcePicturesOf(doc); } catch (e) { out.push({ source: doc, error: (e as Error).message }); continue; }
      for (const p of found?.pictures ?? []) out.push({ source: doc, kind: found!.src.kind, title: p.label, media_type: p.media_type, bytes: p.bytes, sha256: p.sha256,
        image: `/source-pictures/${encodeURIComponent(doc)}/${p.sha256}/image`, readers: readers.all(st.projectId, p.sha256) });
    }
    return out;
  });
  app.get<{ Params: { slug: string; doc: string; sha: string } }>("/api/projects/:slug/source-pictures/:doc/:sha/image", async (req, reply) => {
    try {
      project(req.params.slug);   // the project must exist
      const p = sourcePicturesOf(req.params.doc)?.pictures.find((x) => x.sha256 === req.params.sha);
      if (!p) return await reply.code(404).send({ error: "no such picture of that source" });
      return await reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff").type(p.media_type).send(bytesAt(p.origin, p.sha256));
    } catch (e) { return reply.code(404).send({ error: (e as Error).message }); }
  });
  // qr_media_source_copy asks here (the quick-read MCP is its own process): what may this session copy? EVERY due picture in one call: a subset (picture_ids that leave one
  // out) is refused, and image_references (pictures pinned on Work items) no longer exist.
  app.post<{ Params: { slug: string }; Body: { session_id?: string; ids?: number[]; picture_ids?: number[] } }>("/api/projects/:slug/observe/image-copy", async (req) => {
    const sid = String(req.body?.session_id ?? ""); if (!/^[A-Za-z0-9._-]{8,80}$/.test(sid)) return { ok: false, reason: "session_id is required (8 to 80 characters)" };
    if (Array.isArray(req.body?.ids) && req.body.ids.length) return { ok: false, reason: "image_references no longer exist (a picture is never pinned on a Work item): copy the pictures a read made due, with picture_ids or with no ids" };
    const ids = Array.isArray(req.body?.picture_ids) ? req.body.picture_ids.map(Number) : undefined;
    try { return { ok: true, items: new PictureDue(project(req.params.slug).store, webPicturesOf).copyPlan(sid, ids) }; } catch (e) { return { ok: false, reason: (e as Error).message }; }
  });
  app.post<{ Params: { slug: string }; Body: { session_id?: string; copies?: { id: number; path: string; kind?: string }[] } }>("/api/projects/:slug/observe/image-copied", async (req) => {
    const sid = String(req.body?.session_id ?? ""); if (!/^[A-Za-z0-9._-]{8,80}$/.test(sid)) return { ok: false, reason: "session_id is required (8 to 80 characters)" };
    const all = (req.body?.copies ?? []).map((c) => ({ id: Number(c.id), path: String(c.path), kind: String(c.kind ?? "picture") }));
    if (all.some((c) => c.kind !== "picture")) return { ok: false, reason: "only pictures a read made due are copied (image_references no longer exist)" };
    try { new PictureDue(project(req.params.slug).store, webPicturesOf).markCopied(sid, all); return { ok: true }; } catch (e) { return { ok: false, reason: (e as Error).message }; }
  });
  // The hook lets a Read of one copied path through and says so here: that is when the copy counts as read.
  app.post<{ Params: { slug: string }; Body: { session_id?: string; path?: string } }>("/api/projects/:slug/observe/image-read", async (req) => {
    const sid = String(req.body?.session_id ?? ""), p = String(req.body?.path ?? ""); if (!/^[A-Za-z0-9._-]{8,80}$/.test(sid) || !p) return { ok: false, reason: "session_id and path are required" };
    project(req.params.slug);
    return { ok: true, read: allPictureStores().reduce((n, P) => n + P.markRead(sid, p), 0) };   // a picture copied for another project is read here too
  });
  // A quick-read `read` of DOC~UUID: on the FIRST read of the source DOC in this session every picture of it becomes due. The quick-read MCP calls this for
  // every read, project by project, and stops at the first that records it, so a picture id names one project. A project this session is a member of records it; when the
  // session is a member of none, the MCP asks again with fallback=1 and the first project records it (the read gate counts every project), so no reader escapes the rule.
  app.post<{ Params: { slug: string }; Querystring: { fallback?: string }; Body: { session_id?: string; ref?: string } }>("/api/projects/:slug/observe/picture-due", async (req) => {
    const sid = String(req.body?.session_id ?? ""), ref = String(req.body?.ref ?? ""), m = /^([^~\s]+)~([0-9a-fA-F-]{8,36})$/.exec(ref);
    if (!/^[A-Za-z0-9._-]{8,80}$/.test(sid) || !m) return { ok: false, reason: "session_id and ref (DOC~UUID) are required" };
    const entry = opts.hub.registry.list().find((x) => x.alias === req.params.slug || x.id === req.params.slug);
    if (!entry) return { ok: false, reason: `no project ${req.params.slug}` };
    const lastSendAt = (p: ProjectEntry, peer: string) => (project(p.alias).db.prepare("SELECT max(at) AS at FROM obs_send WHERE project_id = ? AND peer = ?").get(project(p.alias).store.projectId, peer) as { at: string | null }).at;
    const member = entry.creator?.session_id === sid || !!projectOfSession([entry], opts.hub.comm.load(), sid, lastSendAt).project;
    if (!member && req.query.fallback !== "1") return { ok: false, reason: `session ${sid} is not a member of project ${req.params.slug}` };
    // Already read in this session (in any project, or just now by the read event): the pictures of the source still due, so the reply can name them.
    try { return { ok: true, ...notePictureRead(entry.alias, sid, ref) }; } catch (e) { return { ok: false, reason: (e as Error).message }; }
  });

  app.post<{ Params: { slug: string }; Body: { graph?: string; node?: string } }>("/api/projects/:slug/complete-faster", async (req) => {
    const p = project(req.params.slug);
    const body = z.object({ graph: keySchema.optional(), node: keySchema.optional() }).parse(req.body ?? {});
    const res = p.store.completeFaster({ graphKey: body.graph, nodeKey: body.node });
    return { ok: true, human_action_id: res.id, already: res.already };
  });

  app.post<{ Params: { slug: string; key: string }; Body: { action?: string; comment?: string } }>(
    "/api/projects/:slug/nodes/:key/control",
    async (req) => {
      const p = project(req.params.slug);
      const key = keySchema.safeParse(req.params.key);
      if (!key.success) throw new UserError("bad node key");
      const body = z.object({ action: z.enum(["pause", "resume", "block", "unblock"]), comment: z.string().max(2000).default("") }).parse(req.body ?? {});
      // Build plan graphs and nodes (every graph that is not an Original-idea, Idea-implementation or Experiment graph) are edited by agents only.
      if (!p.store.db.prepare("SELECT 1 FROM work_node n JOIN lab_graph lg ON lg.graph_id = n.graph_id WHERE n.project_id = ? AND n.key = ?").get(p.store.projectId, key.data)) throw new UserError("Build plan graphs and nodes are edited by agents only. You can read them, comment, and answer or reject decisions.");
      const id = p.store.nodeControl({ key: key.data, action: body.action, comment: body.comment });
      return { ok: true, human_action_id: id };
    },
  );

  app.post<{ Params: { slug: string; key: string }; Body: { options?: string[]; other?: string; comment?: string } }>(
    "/api/projects/:slug/open-decisions/:key/reply",
    async (req) => {
      const p = project(req.params.slug);
      const key = keySchema.safeParse(req.params.key);
      if (!key.success) throw new UserError("bad question key");
      const body = z
        .object({
          options: z.array(z.string().max(200)).max(20).default([]),
          other: z.string().max(2000).optional(),
          comment: z.string().max(2000).optional(),
        })
        .parse(req.body ?? {});
      const id = p.store.replyOpenDecision({ key: key.data, optionLabels: body.options, otherText: body.other?.trim() || undefined, comment: body.comment });
      return { ok: true, human_action_id: id };
    },
  );

  // A question addressed to the Creator: the human takes it over (Unanswered: it turns the human's; answered by the Creator: it is asked again for the human). And "Switch to Research" tells the agent what to research.
  for (const action of ["hand-over", "switch-to-research", "switch-to-claude"] as const) {
    app.post<{ Params: { slug: string; key: string } }>(`/api/projects/:slug/open-decisions/:key/${action}`, async (req) => {
      const p = project(req.params.slug);
      const key = keySchema.safeParse(req.params.key);
      if (!key.success) throw new UserError("bad question key");
      return { ok: true, ...(action === "hand-over" ? p.store.handOverToHuman(key.data) : action === "switch-to-research" ? p.store.switchToResearch(key.data) : p.store.switchToClaude(key.data)) };
    });
  }

  // Read-only: the versions of an Experiment graph, each with the diff against the version before it; and whether a Verified conclusion on the graph would be accepted (with the then-and-now of every report).
  const expGraph = (slug: string, key: string) => {
    const p = project(slug);
    const g = p.store.db.prepare("SELECT g.id FROM work_graph g JOIN lab_graph l ON l.graph_id = g.id AND l.kind = 'experiment' WHERE g.project_id = ? AND g.key = ?").get(p.store.projectId, key) as { id: number } | undefined;
    if (!g) throw new UserError(`"${key}" is not an Experiment graph`);
    ensureVersion(p.store.db, p.store.projectId, g.id, "system");
    return { p, id: g.id };
  };
  app.get<{ Params: { slug: string; graph: string } }>("/api/projects/:slug/lab/graphs/:graph/versions", async (req) => {
    const { p, id } = expGraph(req.params.slug, req.params.graph);
    const versions = listVersions(p.store.db, id).reverse();    // oldest first
    return { graph: req.params.graph, versions: versions.map((v, i) => ({ ...v, diff_against_previous: i === 0 ? null : diffSpecs(versionSpec(p.store.db, id, versions[i - 1]!.id).spec, versionSpec(p.store.db, id, v.id).spec) })) };
  });
  // The project mode, the halt and the system log (Piece 4). The human may switch to any mode; build_plan halts everything.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/mode", async (req) => { const none = unknownProject(req.params.slug, "mode", () => ({ mode: "execution" as const })); if (none) return none; const s = project(req.params.slug).store; const m = getMode(s); return { ...m, label: MODE_LABEL[m.mode], allowed_classes: ALLOWED[m.mode], modes: MODES.map((x) => ({ mode: x, label: MODE_LABEL[x] })) }; });
  // The Interviews corner: the human-interview extractions of the systems this project subscribes to. Reading is open; nothing is written.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/interviews", async (req) => listInterviews(project(req.params.slug).store.uuid));
  app.post<{ Params: { slug: string }; Body: { mode?: string; reason?: string } }>("/api/projects/:slug/mode", async (req) => ({ ok: true, ...switchMode(project(req.params.slug).store, String(req.body?.mode ?? "") as Mode, "human", String(req.body?.reason ?? "")) }));
  app.get<{ Params: { slug: string }; Querystring: { kind?: string; limit?: string; before?: string } }>("/api/projects/:slug/system-log", async (req) => listSystemLog(project(req.params.slug).store, { kind: req.query.kind || undefined, limit: Number(req.query.limit) || undefined, before: Number(req.query.before) || undefined }));
  // A Claude Code hook reports a tool call it saw (hooks/mode-gate.mjs); the back-end records it and says whether the mode allows it. Never blocks: refusing is the MCP tools' job.
  app.post<{ Params: { slug: string }; Body: { tool?: string; session?: string } }>("/api/projects/:slug/hook", async (req) => {
    const none = unknownProject(req.params.slug, "hook", () => ({ mode: "execution" as const, allowed: true })); if (none) return none;
    const s = project(req.params.slug).store, tool = String(req.body?.tool ?? "").slice(0, 120), { mode } = getMode(s);
    const cls = TOOL_CLASS[tool.replace(/^mcp__[^_]+(?:_[^_]+)*__/, "")];
    const allowed = !cls || ALLOWED[mode].includes(cls);
    if (!allowed) logSystem(s, "hook", String(req.body?.session ?? "hook").slice(0, 120), `${tool} seen in ${MODE_LABEL[mode]} mode`, `class ${cls}: not allowed in this mode`);
    return { mode, allowed };
  });

  // The headless Creator and its read-only terminal (Piece 8, the Claude drawer). Nothing here types into the terminal.
  const creatorRun = (): CreatorRun => opts.creatorRun ?? realCreatorRun;
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/creator", async (req) => {
    const st = project(req.params.slug).store, entry = opts.hub.registry.list().find((e) => e.alias === req.params.slug || e.id === req.params.slug);
    return { ...(await creatorStatus(st, creatorRun())), default_folder: entry?.dir ?? "", bypass_phrase: BYPASS_PHRASE };
  });
  // Who is the Creator, and which sessions could be.
  const sessionList = (): SessionLister => opts.sessions ?? (() => runningSessions());
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/creator/sessions", async (req) => { project(req.params.slug); return creatorView(opts.hub, req.params.slug, sessionList()); });
  app.post<{ Params: { slug: string }; Body: { session_id?: string } }>("/api/projects/:slug/creator/adopt", async (req) =>
    ({ ok: true, creator: adoptCreator(opts.hub, project(req.params.slug).store, req.params.slug, String(req.body?.session_id ?? ""), sessionList(), opts.hooksRoot) }));
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/creator/terminal", async (req) => captureTerminal(project(req.params.slug).store, creatorRun()));
  app.post<{ Params: { slug: string }; Body: { folder?: string; bypass?: boolean; confirm?: string } }>("/api/projects/:slug/creator/start", async (req) =>
    startCreator(project(req.params.slug).store, { folder: String(req.body?.folder ?? ""), bypass: req.body?.bypass === true, confirm: typeof req.body?.confirm === "string" ? req.body.confirm : undefined }, creatorRun()));
  // The Creator's transcript (session-host's view, adopted) and the human's typed message. The session is the tmux run's, else the registered Creator.
  const creatorTarget = async (slug: string, want?: string): Promise<{ id: string | null; tmux: string | null; typeable: string | null }> => {
    const st = await creatorStatus(project(slug).store, creatorRun()), list = sessionList()();
    const tmuxId = st.running && st.tmux_name ? list.filter((x) => x.cwd === st.folder).sort((a, b) => b.pid - a.pid)[0]?.session_id ?? null : null;
    const registered = opts.hub.registry.creatorOf(slug)?.session_id ?? null;
    const id = want === "tmux" ? tmuxId : want && /^[0-9a-f-]{36}$/.test(want) ? want : registered && list.some((x) => x.session_id === registered) ? registered : tmuxId ?? registered;   // the registered Creator first: what the page shows is the Creator, unless the human picks another
    return { id, tmux: id && id === tmuxId ? st.tmux_name : null, typeable: tmuxId };
  };
  app.get<{ Params: { slug: string }; Querystring: { since?: string; session?: string } }>("/api/projects/:slug/creator/transcript", async (req) => {
    const t = await creatorTarget(req.params.slug, req.query.session); if (!t.id) return { session_id: null, events: [], next: 0, found: false, tmux: t.tmux, typeable: t.typeable };
    return { session_id: t.id, tmux: t.tmux, typeable: t.typeable, ...readTranscript(t.id, Math.max(0, Number(req.query.since) || 0)) };
  });
  app.post<{ Params: { slug: string }; Body: { text?: string } }>("/api/projects/:slug/creator/chat", async (req) => {
    const t = await creatorTarget(req.params.slug, (req.body as { session?: string } | undefined)?.session);
    return chatToCreator(project(req.params.slug).store, t.tmux, String(req.body?.text ?? ""), creatorRun(), t.id);
  });
  app.post<{ Params: { slug: string } }>("/api/projects/:slug/creator/stop", async (req) => stopCreator(project(req.params.slug).store, "human", creatorRun()));
  app.post<{ Params: { slug: string }; Body: { on?: boolean; confirm?: string } }>("/api/projects/:slug/creator/intervention", async (req) =>
    setIntervention(project(req.params.slug).store, req.body?.on === true, typeof req.body?.confirm === "string" ? req.body.confirm : undefined, creatorRun()));

  // Everything a session on a Cloud VM needs for its hooks (this server cannot reach its settings file): the scripts, the settings block and the two variables.
  app.get<{ Params: { slug: string }; Querystring: { role?: string; url?: string } }>("/api/projects/:slug/hook-bundle", async (req) => {
    project(req.params.slug);
    const role = req.query.role === "worker" ? "worker" : "creator", url = typeof req.query.url === "string" && /^https?:\/\/[A-Za-z0-9.:\-[\]]{1,200}$/.test(req.query.url) ? req.query.url : "http://127.0.0.1:18640";
    return hookBundle(opts.hooksRoot ?? SERVER_ROOT, req.params.slug, role, url);
  });
  // Worker sessions the back-end stopped (migration 096): the Web UI lists them and only the human lifts one.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/worker-stops", async (req) => ({ stops: listStops(project(req.params.slug).store) }));
  app.post<{ Params: { slug: string }; Body: { session?: string } }>("/api/projects/:slug/worker-stops/lift", async (req) => { liftStop(project(req.params.slug).store, String(req.body?.session ?? "")); return { ok: true }; });

  // The epoch THIS server drives each project under (Round 4: fencing). Claimed the first time this server needs it, so a server that starts later takes the project over and an older one is fenced.
  const epochs = new Map<string, number>();
  const myEpoch = (st: Store): number => { let e = epochs.get(st.uuid); if (e === undefined) { e = claimEpoch(st); epochs.set(st.uuid, e); } return e; };
  // The lease a session renews (hooks/lease-gate.mjs): 2 minutes, renewed every 40 s; an epoch the session last saw may be sent, and a stale one is answered with the current epoch so the session re-acquires.
  app.post<{ Params: { slug: string }; Body: { session?: string; epoch?: number | null } }>("/api/projects/:slug/lease", async (req) => {
    const none = unknownProject(req.params.slug, "lease", () => ({ ok: true as const, epoch: 1, expires_at: new Date(Date.now() + 120_000).toISOString(), ttl_s: 120, renew_in_s: 40 })); if (none) return none;
    const st = project(req.params.slug).store, b = z.object({ session: z.string().min(8).max(80), epoch: z.number().int().min(1).nullish() }).parse(req.body);
    myEpoch(st);   // a server that answers leases drives the project: it claims its epoch before the first answer
    return leaseRenew(st, b.session, b.epoch ?? null);
  });
  // The execution queue on the page, and the peer's web-search hook (hooks/peer-search.mjs: PreToolUse charges a search to a confusing trace, PostToolUse records its content).
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/execution", async (req) => { const st = project(req.params.slug).store; return { ...nextWork(st), grants: listGrants(st), searches: peerSearches(st).slice(0, 50) }; });
  app.post<{ Params: { slug: string }; Body: { session?: string; query?: string; event?: string; content?: string } }>("/api/projects/:slug/peer-search", async (req) => {
    const none = unknownProject(req.params.slug, "peer-search", () => ({ allow: true, recorded: false })); if (none) return none;
    const st = project(req.params.slug).store, session = String(req.body?.session ?? "").slice(0, 80), query = String(req.body?.query ?? "").slice(0, 1000);
    if (req.body?.event === "post") return { recorded: peerSearchRecord(st, session, query, String(req.body?.content ?? "")) };
    return peerSearchGate(st, session, query);
  });

  app.post<{ Params: { slug: string }; Body: { node?: string; due_at?: string; interval_minutes?: number; reason?: string } }>(
    "/api/projects/:slug/deadlines",
    async (req) => {
      const p = project(req.params.slug);
      const body = z
        .object({
          node: keySchema,
          due_at: z.string().max(40).optional(),
          interval_minutes: z.number().int().min(1).max(525600).optional(),
          reason: z.string().max(2000).default(""),
        })
        .parse(req.body ?? {});
      const id = p.store.setDeadline({ nodeKey: body.node, dueAt: body.due_at, intervalMinutes: body.interval_minutes, reason: body.reason, author: "human" });
      return { ok: true, deadline_id: id };
    },
  );

  // The human's cached prompts (top-right "Prompts" button). Reply sends one to the agent through the inbox.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/prompts", async (req) => {
    const p = project(req.params.slug);
    return { prompts: p.store.prompts() };
  });

  app.post<{ Params: { slug: string; key: string }; Body: { text?: string } }>("/api/projects/:slug/prompts/:key/send", async (req) => {
    const p = project(req.params.slug);
    const key = keySchema.safeParse(req.params.key);
    if (!key.success) throw new UserError("bad prompt key");
    const body = z.object({ text: z.string().max(4000).optional() }).parse(req.body ?? {});
    const id = p.store.sendPrompt(key.data, body.text);
    return { ok: true, human_action_id: id };
  });

  // Save keeps the human's edited text as the prompt itself; it never reaches the agent.
  app.post<{ Params: { slug: string; key: string }; Body: { text: string } }>("/api/projects/:slug/prompts/:key/save", async (req) => {
    const p = project(req.params.slug);
    const key = keySchema.safeParse(req.params.key);
    if (!key.success) throw new UserError("bad prompt key");
    const body = z.object({ text: z.string().min(1).max(4000) }).parse(req.body ?? {});
    p.store.savePromptText(key.data, body.text);
    return { ok: true };
  });

  // The Optional features queue: nodes set aside so the core ships first.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/optional", async (req) => {
    const p = project(req.params.slug);
    const rows = p.db.prepare(
      `SELECT n.id, n.key, n.title, n.state, g.key AS graph, g.title AS graph_title, q.reason, q.created_at
         FROM v_optional_queue q JOIN work_node n ON n.id = q.node_id JOIN work_graph g ON g.id = n.graph_id
        WHERE q.project_id = ? ORDER BY g.title, n.title`,
    ).all(p.store.projectId);
    return { nodes: rows };
  });

  // Deleting a prompt moves it to the trash; it never goes back to the agent. Restore brings it back.
  app.get<{ Params: { slug: string } }>("/api/projects/:slug/trash/prompts", async (req) => {
    const p = project(req.params.slug);
    return { prompts: p.store.deletedPrompts() };
  });

  app.post<{ Params: { slug: string; key: string; action: string } }>("/api/projects/:slug/prompts/:key/:action", async (req) => {
    const p = project(req.params.slug);
    const key = keySchema.safeParse(req.params.key);
    const action = z.enum(["delete", "restore"]).safeParse(req.params.action);
    if (!key.success || !action.success) throw new UserError("bad prompt key or action");
    p.store.setPromptDeleted(key.data, action.data === "delete");
    return { ok: true };
  });

  app.post<{ Params: { slug: string }; Body: { node?: string; decision?: string; body: string } }>("/api/projects/:slug/comments", async (req) => {
    const p = project(req.params.slug);
    const body = z
      .object({ node: keySchema.optional(), decision: keySchema.optional(), body: z.string().min(1).max(4000) })
      .parse(req.body ?? {});
    const id = p.store.comment({ nodeKey: body.node, decisionKey: body.decision, body: body.body, author: "human" });
    return { ok: true, comment_id: id };
  });

  return app;
}

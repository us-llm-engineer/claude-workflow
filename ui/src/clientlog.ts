// The Web UI's own errors go into the server's event log: a script error, an unhandled promise rejection, and an API call that
// never reached the server. (An API call the server answered with an error is logged by the server itself; its log id comes back in the x-cw-log-id header and is
// added to the error text.) Each report gets a log id, shown in the error snackbar, so the human can quote it and the failure is found with scripts/logs.mjs.
import { snack } from "./dom.js";

const MAX_PER_PAGE = 50;   // a broken render loop must not post forever
let sent = 0, installed = false;

const projectOfPage = (): string | null => {
  try { const p = new URLSearchParams(location.search).get("project"); if (p && /^[a-z0-9]+([-_][a-z0-9]+)*$|^[0-9a-f-]{36}$/.test(p)) return p; } catch { /* no location */ }
  const host = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.localhost$/.exec(location.hostname);   // the per-project browser view
  return host ? host[1]! : null;
};

/** Posts one report; resolves to the log id, or null when it could not be logged. Never throws. */
export async function reportClientError(kind: "error" | "rejection" | "api" | "console" | "csp", message: string, extra: { stack?: string; context?: Record<string, unknown> } = {}): Promise<string | null> {
  if (sent >= MAX_PER_PAGE) return null;
  sent++;
  const project = projectOfPage();
  try {
    const res = await fetch(project ? `/api/projects/${encodeURIComponent(project)}/client-log` : "/api/client-log", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, message: message.slice(0, 2000), stack: extra.stack?.slice(0, 6000), page: (location.pathname + location.search).slice(0, 500), ua: navigator.userAgent.slice(0, 300), context: extra.context }),
    });
    const j = (await res.json().catch(() => ({}))) as { id?: string | null };
    return j.id ?? null;
  } catch { return null; }
}

/** An error event the browser raised itself, not the page's code: no Error object and no script position (ResizeObserver loop warnings, a cross-origin "Script error."). */
export const browserNotice = (hasError: boolean, line?: number, col?: number): boolean => !hasError && !line && !col;

/** Once, at start-up: every uncaught error and unhandled rejection of the page is logged and shown with its log id. */
export function installClientLog(): void {
  if (installed) return;
  installed = true;
  // (log mwwaoiml-e62a8a, "ResizeObserver loop completed with undelivered notifications"): the browser itself raises some error events that are not a fault of
  // the page's code: no Error object, no stack and no script position (line 0). The ResizeObserver loop warnings and the cross-origin "Script error." are of that kind. They
  // are still logged (once per message per page load), but never shown as "Something went wrong": a real fault of the page's code always carries a stack or a line.
  const seenNoise = new Set<string>();
  window.addEventListener("error", (e) => {
    const err = e.error as Error | undefined, message = err?.message ?? e.message ?? "script error";
    const noise = browserNotice(Boolean(err), e.lineno, e.colno);
    if (noise) { if (seenNoise.has(message)) return; seenNoise.add(message); }
    void reportClientError("error", message, { stack: err?.stack, context: { file: e.filename, line: e.lineno, col: e.colno, ...(noise ? { browser_notice: true } : {}) } })
      .then((id) => { if (id && !noise) snack(`Something went wrong on the page; it was logged (log id ${id}).`, { error: true }); });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason as Error | string | undefined;
    const message = typeof r === "string" ? r : r?.message ?? "unhandled rejection";
    if (/\(log id [0-9a-z]+-[0-9a-f]{6}\)/.test(message)) return;   // an API error the server already logged
    void reportClientError("rejection", message, { stack: typeof r === "object" ? r?.stack : undefined })
      .then((id) => { if (id) snack(`Something went wrong on the page; it was logged (log id ${id}).`, { error: true }); });
  });
  // A Content Security Policy block of the page's OWN code (a new inline style, an outside script or fetch) breaks a feature without any script error, so it is logged
  // too (2026-11-25, logging audit). Not logged: blocks of a browser extension's resources (the live page showed 40 font blocks per load from a dark-mode extension's
  // Google font; the page itself loads no outside font) and repeats: one report per directive and blocked origin per page load, no snackbar.
  const seenCsp = new Set<string>();
  document.addEventListener("securitypolicyviolation", (e) => {
    if (/^(chrome|moz|safari-web)-extension:/.test(e.sourceFile || "") || e.effectiveDirective === "font-src") return;
    let origin = e.blockedURI || "";
    try { origin = new URL(origin).origin; } catch { /* "inline", "eval" or empty */ }
    const key = `${e.effectiveDirective}|${origin}`;
    if (seenCsp.has(key)) return;
    seenCsp.add(key);
    void reportClientError("csp", `the page's security policy blocked ${origin || "an inline resource"} (${e.effectiveDirective})`,
      { context: { directive: e.effectiveDirective, blocked: (e.blockedURI || "").slice(0, 300), source: (e.sourceFile || "").slice(0, 300), line: e.lineNumber, sample: (e.sample || "").slice(0, 120) } });
  });
}

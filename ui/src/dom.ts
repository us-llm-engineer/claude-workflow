// Small DOM helpers. Every string from the database goes in through textContent, never innerHTML.
export type Child = Node | string | number | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, string | number | boolean | ((ev: Event) => void) | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    // Inline style is blocked by the content security policy (style-src 'self'). Use a CSS class instead.
    if (k === "style") throw new Error("el(): inline style is not allowed; add a CSS class in style.css");
    if (v === undefined || v === false) continue;
    if (typeof v === "function") node.addEventListener(k.replace(/^on/, ""), v);
    else if (k === "class") node.className = String(v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return node;
}

export function bar(pct: number): HTMLElement {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const fill = el("span", { class: "fill" });
  fill.style.width = `${clamped}%`;
  return el("span", { class: "bar", role: "progressbar", "aria-valuenow": String(clamped), "aria-valuemin": "0", "aria-valuemax": "100" }, fill);
}

export const pill = (kind: string, text = kind): HTMLElement => el("span", { class: `pill pill-${kind}` }, text);

export interface SnackOptions {
  error?: boolean;
  action?: { label: string; run: () => void };
  ms?: number;
}

const MAX_SNACKS = 3;

// A snackbar: short, bottom-left, gone by itself. An error stays longer than a confirmation.
export function snack(message: string, opts: SnackOptions = {}): void {
  const host = document.getElementById("snacks");
  if (!host) return;
  while (host.children.length >= MAX_SNACKS) host.firstElementChild?.remove();
  const box = el("div", { class: opts.error ? "snack error" : "snack" });
  const close = () => box.remove();
  box.append(el("span", { class: "snack-text" }, message));
  if (opts.action) {
    const action = opts.action;
    box.append(el("button", { type: "button", onclick: () => { close(); action.run(); } }, action.label));
  }
  box.append(el("button", { type: "button", "aria-label": "Dismiss", onclick: close }, "×"));
  host.append(box);
  window.setTimeout(close, opts.ms ?? (opts.error ? 12_000 : opts.action ? 10_000 : 5_000));
}

export async function api<T = unknown>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init?.method ?? "GET",
      headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch (e) {
    // The request never reached the server (it is down or restarting): the page logs it itself, once the server answers again.
    const { reportClientError } = await import("./clientlog.js");
    void reportClientError("api", `request did not reach the server: ${(e as Error).message}`, { context: { method: init?.method ?? "GET", path: path.split("?")[0] } });
    throw new Error(`the server did not answer (${(e as Error).message}); is it restarting?`);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  // The server logged the failed request; its log id comes back in a header and goes into the text the snackbar shows, so the human can quote it.
  const logId = res.headers.get("x-cw-log-id");
  if (!res.ok) throw new Error(`${data.error ?? `request failed (${res.status})`}${logId ? ` (log id ${logId})` : ""}`);
  return data;
}

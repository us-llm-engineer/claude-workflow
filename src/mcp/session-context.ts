// Who is calling, when the call arrives through the tool bridge instead of straight from Claude Code, the plan graph sd-mcp-sessions).
// A direct stdio server finds its caller by walking up its own process tree to the Claude Code session file. The daemon that now owns the databases is NOT a child of that session, so the thin bridge
// (which is) reads the session id on every call and sends it with the request; the daemon runs the handler inside this context.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage<{ session: string | null }>();
/** Run `fn` (and everything it awaits) as the forwarded session; `null` means the bridge found none. */
export const runAsSession = <T>(session: string | null, fn: () => T): T => als.run({ session }, fn);
/** The forwarded session of the current call: undefined when the call is not forwarded (a direct stdio server). */
export const forwardedSession = (): string | null | undefined => als.getStore()?.session;

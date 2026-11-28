// Pushes waiting human changes into the agent's Claude Code session, oldest first, retrying until each is accepted.
import { deadWorkOrder } from "../store/execution.js";
import type { ProjectHub } from "../project.js";
import type { Store } from "../store/store.js";
import { UserError } from "../util/errors.js";
import type { ChangeBus } from "../http/change-bus.js";
import { defaultChannelEnv, resolveReceiver, type ChannelEnv } from "./session.js";

export const RETRY_MS = 4000;
export const RETRY_MAX_MS = 60_000;
const PUSH_TIMEOUT_MS = 5000;

/** Wakes on a Send (a queued message, or any write to a project through the change bus). A retry timer exists only after a transport failure, backs off, and is cleared by the next success. */
export class ChannelSender {
  private running = false;
  private again = false;
  private retry: NodeJS.Timeout | undefined;
  private backoff = RETRY_MS;
  private unsubs: (() => void)[] = [];

  constructor(
    private readonly hub: ProjectHub,
    private readonly env: ChannelEnv = defaultChannelEnv(),
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  start(bus?: ChangeBus): void {
    if (bus) {
      const attach = () => { for (const p of this.hub.registry.list()) if (!this.attached.has(p.id)) { this.attached.add(p.id); this.unsubs.push(bus.on(p.id, () => void this.tick())); } };
      attach(); bus.onRegistry(attach);
    }
    void this.tick();
  }
  private attached = new Set<string>();

  stop(): void {
    clearTimeout(this.retry);
    for (const u of this.unsubs) u();
    this.unsubs = []; this.attached.clear();
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    let failed = false;
    try {
      do {
        this.again = false;
        failed = false;
        for (const p of this.hub.registry.list()) {
          try {
            if ((await this.deliver(this.hub.open(p.id).store)) === "retry") failed = true;
          } catch (err) {
            if (!(err instanceof UserError)) console.error(`channel delivery failed for ${p.id}:`, (err as Error).message);
          }
        }
      } while (this.again);
    } finally {
      this.running = false;
    }
    clearTimeout(this.retry); this.retry = undefined;
    if (failed) {                         // a failed push is retried later, with a longer wait each time; a success resets it
      this.retry = setTimeout(() => { this.retry = undefined; void this.tick(); }, this.backoff);
      this.retry.unref();
      this.backoff = Math.min(this.backoff * 2, RETRY_MAX_MS);
    } else this.backoff = RETRY_MS;
  }

  private async deliver(store: Store): Promise<"none" | "ok" | "retry" | "blocked"> {
    const waiting = store.waitingChannelMessages();
    if (waiting.length === 0) return "none";
    // Each target (the bound Creator session, or the Worker a message names) is delivered on its own and in order: one session that is absent or refuses never holds back another's messages.
    const groups = new Map<string | null, typeof waiting>();
    for (const m of waiting) (groups.get(m.target_session) ?? groups.set(m.target_session, []).get(m.target_session)!).push(m);
    let result: "ok" | "retry" | "blocked" = "ok";
    for (const [target, msgs] of groups) {
      const session = target ?? store.boundAgentSession();
      if (!session) {
        store.noteChannelFailure(msgs[0]!.id, "no agent session is bound to this project");
        if (result === "ok") result = "blocked";          // binding a session is a write, which wakes the sender: no timer needed
        continue;
      }
      const to = resolveReceiver(session, this.env);
      if ("problem" in to) { store.noteChannelFailure(msgs[0]!.id, to.problem); deadWorkOrder(store, msgs[0]!.id); result = "retry"; continue; }
      // Stops at the first refusal of this target, so the session always sees its changes in the order they were made.
      for (const m of msgs) {
        try {
          const res = await this.fetchImpl(new URL("/claude/channel", to.url), {
            method: "POST",
            headers: { "content-type": "application/json", "x-bridge-token": to.token },
            body: JSON.stringify({
              content: m.content,
              meta: { from: "claude-workflow", project: store.alias(), project_id: store.uuid, kind: m.kind, subject: m.subject, ...(m.action_id !== null ? { action_id: String(m.action_id) } : {}) },
            }),
            signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
          });
          if (!res.ok) { store.noteChannelFailure(m.id, `the channel refused the message (HTTP ${res.status})`); deadWorkOrder(store, m.id); result = "retry"; break; }
          store.markChannelDelivered(m.id);
        } catch {
          store.noteChannelFailure(m.id, "the channel receiver could not be reached"); deadWorkOrder(store, m.id);
          result = "retry"; break;
        }
      }
    }
    return result;
  }
}

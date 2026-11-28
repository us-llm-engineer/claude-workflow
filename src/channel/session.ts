// Finds Claude Code sessions and their development-channel receivers from the files Claude Code and the bridge keep.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CHANNEL_SERVER = "peer-channel";

export interface ChannelEnv {
  configDir: string;
  runtimeDir: string;
  // The command line of a live process, or null when it is gone.
  cmdline: (pid: number) => string[] | null;
}

export function defaultChannelEnv(env: NodeJS.ProcessEnv = process.env): ChannelEnv {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return {
    configDir: env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    runtimeDir: env.CS_CHANNEL_RUNTIME_DIR || path.join("/tmp", `codex-opencode-bridge-${uid}`),
    cmdline: (pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      } catch {
        return null;
      }
    },
  };
}

function parentPid(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[1]);
    return Number.isInteger(ppid) && ppid > 1 ? ppid : null;
  } catch {
    return null;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// The session of the Claude Code process this one runs under, or null when there is none.
export function ownSessionId(env: ChannelEnv = defaultChannelEnv(), start = process.pid): string | null {
  let pid = parentPid(start);
  for (let depth = 0; pid !== null && depth < 6; depth++) {
    const entry = readJson(path.join(env.configDir, "sessions", `${pid}.json`));
    if (entry?.pid === pid && typeof entry.sessionId === "string") return entry.sessionId;
    pid = parentPid(pid);
  }
  return null;
}

export type Resolved = { url: string; token: string } | { problem: string };

// Where to push for a session right now. Every refusal says why, so the page can show it.
export function resolveReceiver(sessionId: string, env: ChannelEnv): Resolved {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(env.configDir, "sessions"));
  } catch {
    return { problem: "the Claude Code session list cannot be read" };
  }
  const live = names
    .filter((n) => n.endsWith(".json"))
    .map((n) => readJson(path.join(env.configDir, "sessions", n)))
    .filter((e): e is Record<string, unknown> => e?.sessionId === sessionId && typeof e.pid === "number" && env.cmdline(e.pid as number) !== null)
    .sort((a, b) => Number(b.startedAt ?? 0) - Number(a.startedAt ?? 0));
  const pid = live[0]?.pid as number | undefined;
  if (pid === undefined) return { problem: "the agent's Claude Code session is not running" };
  if (!(env.cmdline(pid) ?? []).some((arg) => arg.split(/[\s,=]+/).includes(`server:${CHANNEL_SERVER}`))) {
    return { problem: `the agent's session was not started with --dangerously-load-development-channels server:${CHANNEL_SERVER}` };
  }
  let files: string[];
  try {
    files = fs.readdirSync(env.runtimeDir);
  } catch {
    return { problem: "no channel receiver has registered yet" };
  }
  // The folder is shared with other bridges for the same session; a push into one of those would be dropped.
  const receivers = files
    .filter((n) => n.startsWith(`claude-channel-${pid}-`) && n.endsWith(".json"))
    .map((n) => readJson(path.join(env.runtimeDir, n)))
    .filter((e): e is Record<string, unknown> => e?.server === CHANNEL_SERVER && e.claudePid === pid && env.cmdline(e.bridgePid as number) !== null)
    .sort((a, b) => Number(b.bridgePid) - Number(a.bridgePid));
  const best = receivers[0];
  if (!best || typeof best.serverUrl !== "string" || typeof best.token !== "string") return { problem: `no ${CHANNEL_SERVER} receiver is running in the agent's session` };
  return { url: best.serverUrl, token: best.token };
}

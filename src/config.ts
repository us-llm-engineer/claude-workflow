import { DEFAULT_PORT, DEFAULT_REGISTRY } from "./paths.js";

export interface Config {
  host: "127.0.0.1";
  port: number;
  registry: string;
}

// The server binds only to 127.0.0.1. Any other CW_HOST value stops startup.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.CW_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new Error(`refusing to start: CW_HOST=${host}. This server binds only to 127.0.0.1.`);
  }
  const port = Number(env.CW_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`invalid CW_PORT ${env.CW_PORT}`);
  return { host: "127.0.0.1", port, registry: env.CW_REGISTRY ?? DEFAULT_REGISTRY };
}

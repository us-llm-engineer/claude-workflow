import path from "node:path";
import { fileURLToPath } from "node:url";

// Both src/<dir>/x.ts and dist/<dir>/x.js sit two folders below the server root.
export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const UI_DIST = path.join(SERVER_ROOT, "dist", "ui");
// CW_MIGRATIONS_DIR is for the compatibility run only: the PREVIOUS release's store tests run against the NEW migrations.
export const MIGRATIONS_DIR = process.env.CW_MIGRATIONS_DIR ?? path.join(SERVER_ROOT, "migrations");
// Every Stack's codebase folder lives under this root; a registered folder resolving elsewhere is refused.
export const STACKS_ROOT = path.join(SERVER_ROOT, "stacks");
export const DEFAULT_REGISTRY = path.join(SERVER_ROOT, "data", "registry.json");
export const DEFAULT_PORT = 18640;

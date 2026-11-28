// Bundles the Web UI into <server>/dist/ui (run from the server folder: `vite build --config <this file>`). Every library is bundled locally; nothing is loaded from a CDN.
// This folder is outside ~/.claude/mcp-servers; during a build it is linked as <server>/ui, and libraries are found from the server's node_modules.
import { defineConfig } from "vite";
import path from "node:path";

const server = process.cwd();

export default defineConfig({
  root: path.join(server, "ui"),
  resolve: { preserveSymlinks: true },
  build: { outDir: path.join(server, "dist", "ui"), emptyOutDir: true },
  server: { host: "127.0.0.1" },
});

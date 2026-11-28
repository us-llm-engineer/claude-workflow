import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "ui/**"],
    setupFiles: ["src/test-setup.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});

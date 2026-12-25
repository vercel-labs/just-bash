import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "just-bash": fileURLToPath(
        new URL("../just-bash/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    globals: true,
    exclude: ["**/node_modules/**", "**/dist/**"],
    pool: "threads",
    isolate: false,
  },
});

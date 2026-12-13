import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { markdownItAlias } from "./apps/web/markdown-it-path";

export default defineConfig({
  resolve: {
    alias: [
      // Tests run against core sources so `npm test` works without a build.
      {
        find: "@gumply/core",
        replacement: fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      },
      // Tests run against workspace sources; the packages' `dist` may not exist.
      {
        find: "@gumply/sync-crypto",
        replacement: fileURLToPath(new URL("./packages/sync-crypto/src/index.ts", import.meta.url)),
      },
      {
        // Subpaths first so the root alias below does not swallow them.
        find: /^@gumply\/sync-engine\/(.+)$/,
        replacement: `${fileURLToPath(new URL("./packages/sync-engine/src/", import.meta.url))}$1`,
      },
      {
        find: "@gumply/sync-engine",
        replacement: fileURLToPath(new URL("./packages/sync-engine/src/index.ts", import.meta.url)),
      },
      // The markdown-it the editor ships (see apps/web/markdown-it-path.ts).
      markdownItAlias,
    ],
  },
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "e2e/support/*.test.ts", "scripts/*.test.ts"],
    // #dzvty329: the keystroke-budget tests run on their own after this run (vitest.budget.config.ts).
    exclude: [...configDefaults.exclude, "**/*.budget.test.ts"],
    // Install the Node platform once per test file before any engine call. A
    // missing install is loud: `platform()` throws instead of silently working.
    setupFiles: [fileURLToPath(new URL("./packages/sync-engine/src/node-platform.ts", import.meta.url))],
    reporters: "default",
  },
});

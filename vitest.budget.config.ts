import { configDefaults, defineConfig } from "vitest/config";
import base from "./vitest.config";

/**
 * #dzvty329: the keystroke-budget tests (`*.budget.test.ts`) time work on a large page. Next to the
 * other files of a parallel run they measure the machine, not the code, so `npm test` runs them
 * here after that run, one file at a time.
 */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["packages/*/test/**/*.budget.test.ts", "apps/*/test/**/*.budget.test.ts"],
    exclude: [...configDefaults.exclude],
    fileParallelism: false,
  },
});

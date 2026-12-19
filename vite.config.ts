import { cachedTests } from "effect-config/cached-tests";
import { defineConfig } from "vite-plus";

export default defineConfig(
  cachedTests({
    test: {
      include: ["tests/**/*.test.ts"],
      // Most tests start several runs of a test runner, which can take long on a busy machine.
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  }),
);

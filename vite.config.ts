import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    dir: "tests",
    // Most tests start several runs of a test runner, which can take long on a busy machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

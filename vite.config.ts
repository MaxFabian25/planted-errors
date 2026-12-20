import { defineConfig } from "vite-plus";

const suffix = "[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(
  /[a-z]/g,
  (letter) => `[${letter}${letter.toUpperCase()}]`,
);

export default defineConfig({
  envDir: false,
  oxc: { include: /\.([cm]?ts|[jt]sx)$/ },
  test: {
    env: { NODE_ENV: process.env["BUN_TEST_CALLER_MODE"] || "test" },
    execArgv: ["--no-env-file"],
    include: [`**/*tests*/**/*${suffix}`, `**/*tests*${suffix}`],
    exclude: ["**/node_modules/**", "**/.*/**"],
    // Most tests start several runs of a test runner, which can take long on a busy machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

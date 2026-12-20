import { defineConfig } from "vite-plus";
import { ForksPoolWorker } from "vite-plus/test/node";

const suffix = "[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(
  /[a-z]/g,
  (letter) => `[${letter}${letter.toUpperCase()}]`,
);

const callerMode = process.env["BUN_TEST_CALLER_MODE"];
const options = process.env["BUN_TEST_OPTIONS"];
const files = /(?:^|\s)["']?--(?:no-)?env-file(?:=|["']?(?:\s|$))/.test(
  options ?? "",
)
  ? []
  : ["--env-file=.env", "--env-file=.env.test", "--env-file=.env.test.local"];

export default defineConfig({
  envDir: false,
  envPrefix: [],
  oxc: { include: /\.([cm]?ts|[jt]sx)$/ },
  test: {
    // test.env would overwrite changes made by Bun preloads.
    pool: {
      name: "bun",
      createPoolWorker(worker) {
        const env = { ...worker.env };
        if (callerMode !== undefined) {
          env["NODE_ENV"] = callerMode;
          if (options === undefined) delete env["BUN_OPTIONS"];
          else env["BUN_OPTIONS"] = options;
          delete env["BUN_TEST_OPTIONS"];
          delete env["BUN_TEST_CALLER_MODE"];
        }
        return new ForksPoolWorker({ ...worker, env });
      },
    },
    ...(callerMode === undefined
      ? { env: { NODE_ENV: "test" }, execArgv: ["--no-env-file"] }
      : { execArgv: files }),
    include: [`**/*tests*/**/*${suffix}`, `**/*tests*${suffix}`],
    exclude: ["**/node_modules/**", "**/.*/**"],
    // Most tests start several runs of a test runner, which can take long on a busy machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

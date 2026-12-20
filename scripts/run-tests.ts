import { spawn } from "bun";

// Load test files before preloads can set defaults for the same variables.
const { BUN_TEST_OPTIONS: options = "", ...env } = process.env;
const files = /(?:^|\s)["']?--(?:no-)?env-file(?:=|["']?(?:\s|$))/.test(options)
  ? []
  : ["--env-file=.env", "--env-file=.env.test", "--env-file=.env.test.local"];

const tests = spawn(
  [process.execPath, ...files, "run", "test:vitest", ...Bun.argv.slice(2)],
  {
    env: { ...env, BUN_OPTIONS: options, NODE_ENV: env["NODE_ENV"] ?? "test" },
    stdio: ["inherit", "inherit", "inherit"],
  },
);
process.exitCode = await tests.exited;

import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Schema } from "effect";
import { splitLines } from "../src/stdio.ts";

// Other programs commit while the tool runs. Here one does at each step of a run, and the results may never name code
// other than what was tested.

const SCRIPT = path.resolve(import.meta.dirname, "../src/plant.ts");
const COMMITTER = path.resolve(import.meta.dirname, "commit-at-step.ts");
const UNPROTECTED = process.platform === "win32" ? ["--no-sandbox"] : [];
const AT_ONCE = 4;

const TEST =
  'import { expect, test } from "bun:test";\nimport { total } from "./total.ts";\n' +
  'test("adds a fee", () => { expect([total(5), total(20)]).toEqual([7, 20]); });\n';
const NONE = { "src/total.ts": "", "src/limit.ts": "" };
const ONE = {
  "src/total.ts":
    'import { limit } from "./limit.ts";\nexport const total = (n: number) => (n < limit - 4 ? n + 2 : n);\n',
  "src/limit.ts": "export const limit = 10;\nexport const more = 1;\n",
};
// The diff holds other lines here, and the errors in them read otherwise. The test catches a 4 that became a 5 only with
// the limit of the first version, so a mix of the two versions has results of its own.
const TWO = {
  "src/total.ts":
    '// Another version\n// of this file\nimport { limit } from "./limit.ts";\nexport const total = (n: number) => (limit - 4 > n ? 2 + n : n);\n',
  "src/limit.ts":
    "// Higher\nexport const limit = 12;\nexport const more = 1;\n",
};

const readResults = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      files: Schema.Record(Schema.String, Schema.String),
      possible: Schema.Int,
      errors: Schema.Array(
        Schema.Struct({
          file: Schema.String,
          kind: Schema.String,
          tests: Schema.Array(Schema.String),
          line: Schema.Int,
          says: Schema.String,
          outcome: Schema.String,
        }),
      ),
    }),
  ),
  { onExcessProperty: "error" },
);

let base = "";
beforeAll(() => {
  base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "plant-commit-")),
  );
});
afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const git = (root: string, ...args: ReadonlyArray<string>) => {
  const done = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
};

const commit = (root: string, code: typeof NONE) => {
  for (const [file, text] of Object.entries(code)) {
    fs.writeFileSync(path.join(root, file), text);
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "a change");
};

// Runs the tool on a repository with these versions of the code, and commits TWO right before the step.
const runWith = async (
  versions: ReadonlyArray<typeof NONE>,
  range: string,
  step: number,
) => {
  const folder = fs.mkdtempSync(path.join(base, "run-"));
  const root = path.join(folder, "root");
  const log = path.join(folder, "steps");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(root, "src/total.test.ts"), TEST);
  for (const code of versions) commit(root, code);
  const run = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--preload=${COMMITTER}`,
      SCRIPT,
      ...UNPROTECTED,
      "--diff",
      range,
      "--results=results.json",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        STEP: String(step),
        STEP_ROOT: root,
        STEP_LOG: log,
        STEP_CODE: JSON.stringify(TWO),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [output, error] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const file = path.join(root, "results.json");
  return {
    said: `${error}${output}`,
    steps: splitLines(fs.readFileSync(log, "utf8").trim()),
    results: fs.existsSync(file)
      ? readResults(fs.readFileSync(file, "utf8"))
      : undefined,
  };
};

for (const range of ["HEAD~1..HEAD", "HEAD~1"]) {
  test(`--diff ${range} names the code that it tested, whenever another program commits`, async () => {
    // Runs that nobody disturbs say what is right for each version, and for both sets of lines that TWO can have.
    const calm = await Promise.all([
      runWith([NONE, ONE], range, 0),
      runWith([NONE, ONE, TWO], range, 0),
      runWith([NONE, TWO], range, 0),
    ]);
    const right = calm.map(({ results }) => results);
    expect(new Set(right.map((one) => JSON.stringify(one))).size).toBe(3);

    // The first program that the tool only starts, without waiting, belongs to the unchanged copy, and the second at most
    // to the first planted error. Later commits meet nothing new.
    const starts = calm[0].steps.flatMap((name, at) =>
      name === "spawn" ? at + 1 : [],
    );
    const steps = starts[1] ?? 0;
    expect(steps).toBeGreaterThan(0);
    const tested = new Set<string>();
    let next = 1;
    const work = async () => {
      while (next <= steps) {
        const step = next;
        next += 1;
        const { results, said } = await runWith([NONE, ONE], range, step);
        expect(right, `step ${String(step)}: ${said}`).toContainEqual(results);
        tested.add(results?.files["src/total.ts"] ?? "");
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    // Some commits came before the code was read, and some after.
    expect(tested.size).toBe(2);
  }, 600_000);
}

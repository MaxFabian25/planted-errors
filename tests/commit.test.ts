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
const ONE =
  "export const total = (n: number) => (n < 10 ? n + 2 : n);\nexport const more = 1;\n";
// Its errors read otherwise, and stand one line further down.
const TWO =
  "// Another version\nexport const total = (n: number) => (10 > n ? 2 + n : n);\nexport const more = 1;\n";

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

const commit = (root: string, code: string) => {
  fs.writeFileSync(path.join(root, "src/total.ts"), code);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "a change");
  return git(root, "rev-parse", "HEAD:src/total.ts");
};

// Runs the tool on a repository with these versions of the code, and commits TWO right before the step.
const runWith = async (
  versions: ReadonlyArray<string>,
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
      "--limit=3",
      "--results=results.json",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        STEP: String(step),
        STEP_ROOT: root,
        STEP_LOG: log,
        STEP_CODE: TWO,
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
      runWith(["", ONE], range, 0),
      runWith(["", ONE, TWO], range, 0),
      runWith(["", TWO], range, 0),
    ]);
    const right = calm.map(({ results }) => results);
    expect(new Set(right.map((one) => JSON.stringify(one))).size).toBe(3);

    const steps = calm[0].steps.length;
    const tested = new Set<string>();
    let next = 1;
    const work = async () => {
      while (next <= steps) {
        const step = next;
        next += 1;
        const { results, said } = await runWith(["", ONE], range, step);
        expect(right, `step ${String(step)}: ${said}`).toContainEqual(results);
        tested.add(results?.files["src/total.ts"] ?? "");
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    // Some commits came before the code was read, and some after.
    expect(tested.size).toBe(2);
  }, 600_000);
}

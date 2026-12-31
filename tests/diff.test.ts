import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Schema } from "effect";
import {
  changedLines,
  readDiff,
  reasonToSkip,
  testFinder,
} from "../src/diff.ts";
import { splitLines } from "../src/stdio.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../src/plant.ts");
// Windows has no sandbox that the tool knows.
const UNPROTECTED = process.platform === "win32" ? ["--no-sandbox"] : [];

let base = "";
let root = "";

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plant-diff-")));
  root = base;
  git("init", "-q");
  git("config", "core.autocrlf", "false");
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const git = (...args: ReadonlyArray<string>) => {
  const done = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
};

const write = (files: Readonly<Record<string, string>>) => {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
};

const commit = (files: Readonly<Record<string, string>>) => {
  write(files);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "a change");
};

const plant = (...args: ReadonlyArray<string>) => {
  const done = Bun.spawnSync(
    [process.execPath, "--no-env-file", SCRIPT, ...UNPROTECTED, ...args],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  return {
    status: done.exitCode,
    lines: splitLines(done.stdout.toString()),
    error: done.stderr.toString(),
  };
};

const lines = (range: string) =>
  Object.fromEntries(
    [...readDiff(root, range).files].map(([file, change]) => [
      file,
      [...change.lines],
    ]),
  );

describe("the changed lines of a diff", () => {
  test("they are the added and changed ones on the newer side, by file", () => {
    commit({
      "a.ts": "1\n2\n3\n4\n",
      "gone.ts": "1\n",
      "old name.ts": "x\ny\nz\n",
    });
    fs.rmSync(path.join(root, "gone.ts"));
    git("mv", "old name.ts", "new name.ts");
    commit({ "a.ts": "1\nb\n3\nc\nd\n", "sub/ø.ts": "new\nfile\n" });
    expect(lines("HEAD~1..HEAD")).toEqual({
      "a.ts": [2, 4, 5],
      "sub/ø.ts": [1, 2],
    });
    expect(lines("HEAD~1..")).toEqual(lines("HEAD~1..HEAD"));
  });

  test("a line of code that looks like a header of the diff is code", () => {
    const diff =
      "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n--- a/b.ts\n+++ b/b.ts\n+@@ -1 +9 @@\n@@ -9,0 +10 @@\n+x\n";
    expect(changedLines(diff)).toEqual(
      new Map([["a.ts", { lines: new Set([1, 2, 10]), lost: [] }]]),
    );
  });

  const unix = process.platform === "win32" ? test.skip : test;
  unix("a name that Git writes in quotation marks keeps its own lines", () => {
    commit({ "a.ts": "1\n" });
    commit({
      "a.ts": "1\n2\n",
      'b "x"\\\t\x01ø.ts': "1\n2\n3\n",
      "c.ts": "1\n",
    });
    expect(lines("HEAD~1..HEAD")).toEqual({
      "a.ts": [2],
      'b "x"\\\t\x01ø.ts': [1, 2, 3],
      "c.ts": [1],
    });
  });

  test("a Git setting that joins the parts of a diff changes nothing", () => {
    commit({ "a.ts": "1\n2\n3\n4\n5\n", "b.ts": "1\n" });
    commit({ "a.ts": "one\n2\n3\nfour\n5\n", "b.ts": "1\n2\n" });
    git("config", "diff.interHunkContext", "5");
    expect(lines("HEAD~1..HEAD")).toEqual({ "a.ts": [1, 4], "b.ts": [2] });
  });

  test("three dots leave out the lines that only the older side changed", () => {
    commit({ "a.ts": "1\n2\n3\n4\n5\n6\n7\n8\n" });
    git("branch", "older");
    commit({ "a.ts": "1\n2\n3\n4\n5\n6\n7\nmine\n" });
    git("branch", "newer");
    git("checkout", "-q", "older");
    commit({ "a.ts": "theirs\n2\n3\n4\n5\n6\n7\n8\n" });
    git("checkout", "-q", "newer");
    expect(lines("older..newer")).toEqual({ "a.ts": [1, 8] });
    expect(lines("older...newer")).toEqual({ "a.ts": [8] });
  });

  test("one commit is compared with the files, committed or not", () => {
    commit({ "a.ts": "1\n" });
    write({ "a.ts": "1\n2\n" });
    expect(lines("HEAD")).toEqual({ "a.ts": [2] });
  });

  test("files that aren't those of the newer commit stop the tool, but others may differ", () => {
    commit({ "a.ts": "1\n", "b.ts": "1\n" });
    commit({ "a.ts": "1\n2\n" });
    write({ "b.ts": "2\n" });
    expect(lines("HEAD~1..HEAD")).toEqual({ "a.ts": [2] });
    write({ "a.ts": "0\n1\n2\n" });
    expect(() => lines("HEAD~1..HEAD")).toThrow(
      "These files differ from HEAD, so its line numbers don't fit them: a.ts",
    );
  });

  test("a folder of the repository has its own part of the diff, with paths from there", () => {
    commit({});
    commit({ "a.ts": "1\n", "app/b.ts": "1\n" });
    expect([
      ...readDiff(path.join(root, "app"), "HEAD~1..HEAD").files.keys(),
    ]).toEqual(["b.ts"]);
  });

  test("a range that Git doesn't know or would take for an option stops the tool", () => {
    commit({});
    expect(() => lines("nowhere..HEAD")).toThrow("nowhere..HEAD");
    expect(() => lines("--output=x")).toThrow("names no commits");
  });
});

test("tests, generated files and other languages get no errors", () => {
  const generated =
    "#!/usr/bin/env bun\n// Generated by a build. Do not edit.\n";
  for (const [file, source, reason] of [
    ["src/a.ts", "", undefined],
    ["src/latest.ts", "// Do edit.", undefined],
    ["src/a.test.ts", "", "tests"],
    ["tests/helper.ts", "", "tests"],
    ["dist/a.mjs", generated, "generated"],
    ["a.py", "", "no JavaScript or TypeScript"],
    ["a.d.ts", "", "no JavaScript or TypeScript"],
  ] as const) {
    expect([file, reasonToSkip(file, source)]).toEqual([file, reason]);
  }
});

describe("the tests of a file", () => {
  const testsOf = (source: string, changed: ReadonlyArray<string> = []) =>
    testFinder(root, new Set(changed))(source);

  test("those that import it come from near to far, with a changed one first", () => {
    write({
      "src/a.ts": "export const a = 1;\n",
      "src/b/index.ts": '#!/usr/bin/env bun\nexport * from "../a.js";\n',
      "src/a.test.ts": 'import { a } from "./a";\n',
      "test/direct.test.ts": 'import { a } from "../src/a.ts";\n',
      "test/far.test.ts": 'import { a } from "../src/b";\n',
      "test/starts.test.ts": 'Bun.spawn(["bun", "src/a.ts"]);\n',
      "test/other.test.ts": 'import "node:fs";\n',
    });
    expect(testsOf("src/a.ts")).toEqual({
      tests: ["src/a.test.ts", "test/direct.test.ts", "test/starts.test.ts"],
      others: 1,
    });
    expect(testsOf("src/a.ts", ["test/far.test.ts"]).tests[0]).toBe(
      "test/far.test.ts",
    );
    expect(testsOf("src/none.ts")).toEqual({ tests: [], others: 0 });
  });

  test("an import may leave out the ending or name the one of the compiled file, also in a ROOT inside node_modules", () => {
    root = path.join(root, "node_modules/app");
    write({
      "view.tsx": "export {};\n",
      "old.cjs": "",
      "view.test.ts": 'import "./view.js";\n',
      "old.test.ts": 'import "./old";\n',
    });
    expect(testsOf("view.tsx").tests).toEqual(["view.test.ts"]);
    expect(testsOf("old.cjs").tests).toEqual(["old.test.ts"]);
  });
});

const TOTAL = `export const total = (n: number) => {
  if (n < 10) {
    return n + 2;
  }
  return n;
};
`;
const CACHED = `const cache = new Map<number, number>();
export const cached = (n: number) => {
  const known = cache.get(n);
  if (known) return known;
  cache.set(n, n);
  return n;
};
export const unused = (n: number) => -n;
`;

describe("a run on a diff", () => {
  beforeEach(() => {
    commit({
      "src/total.ts": "export const total = (n: number) => n;\n",
      "README.md": "Total\n",
    });
  });

  test("it scores errors of its own choice and names each one that no test caught", () => {
    commit({
      "README.md": "The total\n",
      "src/total.ts": TOTAL,
      "src/total.test.ts":
        'import { expect, test } from "bun:test";\nimport { total } from "./total.ts";\n' +
        'test("adds a fee", () => { expect([total(5), total(20)]).toEqual([7, 20]); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect(run.lines, run.error).toEqual([
      "MISSED src/total.ts:2: `n < 10` became `n <= 10`",
      "MISSED src/total.ts:2: `10` became `11`",
      "Score: 5 of 7 errors caught (71%)",
      "  2 missed. The tests ran each of those and passed, so read its line: it is a gap in the tests, unless the code means the same with the error in it",
    ]);
    expect(run.status).toBe(1);
    expect(run.error).toContain(
      "src/total.ts is tested with src/total.test.ts\n",
    );
    expect(run.error).toContain(
      "Nothing planted in 1 file with no JavaScript or TypeScript: README.md\n",
    );
    expect(run.error).toMatch(
      /^Planting 7 of the 7 errors that the changed lines in 1 file can hold\. That takes up to about \d+\.\d s\.$/m,
    );
    // Windows has no reader for a run's memory.
    expect(run.error.includes("only the limit of 120 s stops")).toBe(
      process.platform === "win32",
    );
    expect(plant("--diff", "HEAD~1..HEAD", "--limit=3").lines).toEqual(
      plant("--diff=HEAD~1..HEAD", "--limit", "3", root).lines,
    );
    expect(fs.readFileSync(path.join(root, "src/total.ts"), "utf8")).toBe(
      TOTAL,
    );
  });

  test("a line that no test runs is told apart from one that a test runs", () => {
    commit({
      "src/cached.ts": CACHED,
      "src/cached.test.ts":
        'import { expect, test } from "bun:test";\nimport { cached } from "./cached.ts";\n' +
        'test("answers", () => { expect(cached(4)).toBe(4); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect(run.lines, run.error).toContain(
      "MISSED src/cached.ts:5: `cache.set(n, n);` was removed",
    );
    expect(run.lines).toContain(
      "NOT REACHED src/cached.ts:4: `return known;` became `return undefined`",
    );
    expect(run.lines).toContain(
      "NOT REACHED src/cached.ts:8: `=> -n` became `=> undefined`",
    );
    // Each kind has its line under the score, also when there is only one of it.
    const count = (start: string) =>
      run.lines.filter((line) => line.startsWith(start)).length;
    expect(count("MISSED ")).toBe(1);
    expect(run.lines.at(-2)).toStartWith("  1 missed. ");
    expect(run.lines.at(-1)).toBe(
      `  ${String(count("NOT REACHED "))} not reached, because no test ran the line`,
    );
  });

  test("a test file that runs no test here is left out, unless the caller named it", () => {
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts":
        'import { test } from "bun:test";\nimport "./total.ts";\ntest.skip("elsewhere", () => {});\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD", "--limit=1");
    expect([run.status, run.lines[1]], run.error).toEqual([
      1,
      "Score: 0 of 1 errors caught (0%)",
    ]);
    expect(run.error).toContain("total.test.ts runs no test here");
    const named = plant("--diff", "HEAD~1..HEAD", "--test=src/total.test.ts");
    expect([named.status, named.lines]).toEqual([2, []]);
    expect(named.error).toContain("No tests ran");
  });

  test("a file without a test counts, and a test that the caller names is used", () => {
    commit({
      "src/total.ts": TOTAL,
      "tests/all.ts":
        'const { total } = await import("../src/" + "total" + ".ts");\n' +
        'if (total(5) !== 7) { console.log("FAIL  adds a fee"); process.exit(1); }\n',
    });
    const none = plant("--diff", "HEAD~1..HEAD", "--limit=2", "src");
    expect(none.status).toBe(1);
    expect(none.lines.at(1)).toMatch(/^NOT REACHED total\.ts:\d+: /);
    expect(none.lines.at(2)).toBe("Score: 0 of 2 errors caught (0%)");
    expect(none.error).toContain("No test file imports or names total.ts");

    const named = plant(
      "--diff",
      "HEAD~1..HEAD",
      "--test=tests/all.ts",
      "--limit=100",
    );
    expect(named.lines, named.error).toContainEqual(
      "Score: 4 of 7 errors caught (57%)",
    );
    expect(named.lines.join("\n")).not.toContain("`return n + 2;`");
    expect(named.lines.join("\n")).toContain("src/total.ts:5: `return n;`");
  });

  test("an error that breaks the run without failing a test is listed and doesn't count", () => {
    commit({
      "src/strict.ts":
        'export const limit = 5;\nif (limit > 5) throw new Error("too high");\n',
      "src/strict.test.ts":
        'import { expect, test } from "bun:test";\nimport { limit } from "./strict.ts";\n' +
        'test("is small", () => { expect(limit).toBeLessThan(9); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect(run.lines.join("\n"), run.error).toMatch(
      /^CRASHED src\/strict\.ts:2: `limit > 5` became `limit >= 5`; no failed test was named/m,
    );
    expect(run.lines.at(-1)).toMatch(
      /^ {2}\d+ crashed or stopped the run, with no failed test named$/,
    );
  });

  test("an error that no assertion caught counts and is listed with the type of the test's error", () => {
    commit({
      "src/box.ts": "export const box = (size: number) => ({ size });\n",
      "src/box.test.ts":
        'import { expect, test } from "bun:test";\nimport { box } from "./box.ts";\n' +
        'test("holds its size", () => { expect(box(3).size).toBe(3); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "CAUGHT src/box.ts:1: `=> ({ size })` became `=> undefined`: holds its size [TypeError] failed, but not at an assertion",
        "Score: 1 of 1 errors caught (100%), 1 of them not at an assertion",
      ],
    ]);
  });

  test("a passing test that prints a line like a failed one's catches nothing", () => {
    // Bun writes such a line for a failed test, and a script of its own writes the second kind.
    commit({
      "src/lines.ts":
        'export const line = (ok: boolean) => (ok ? "(pass) x" : "(fail) x\\nFAIL  x");\n',
      "src/lines.test.ts":
        'import { expect, test } from "bun:test";\nimport { line } from "./lines.ts";\n' +
        'test("prints", () => { console.log("\\n" + line(true)); expect(line(true)).toContain("x"); });\n',
      "tests/script.ts":
        'import { line } from "../src/lines.ts";\nconsole.log(line(true));\nif (!line(true)) process.exit(1);\n',
    });
    // The other error returns nothing, which fails the test and crashes the script.
    for (const [file, caught] of [
      ["src/lines.test.ts", 1],
      ["tests/script.ts", 0],
    ] as const) {
      const run = plant("--diff", "HEAD~1..HEAD", `--test=${file}`);
      expect(run.lines, run.error).toContain(
        "MISSED src/lines.ts:1: `ok` became `!(ok)`",
      );
      expect(run.lines.join("\n")).toContain(
        `Score: ${String(caught)} of 2 errors caught`,
      );
    }
  });

  test("an error that ends the run early is no catch, also when a test had failed", () => {
    commit({
      "src/state.ts": "export const ready = true;\n",
      "src/state.test.ts":
        'import { expect, test } from "bun:test";\nimport { ready } from "./state.ts";\n' +
        'test("is ready", () => { expect(ready).toBe(true); });\n' +
        'test("goes on", () => { if (!ready) process.exit(1); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect(run.lines.join("\n"), run.error).toMatch(
      /^CRASHED src\/state\.ts:1: `true` became `false`; bun test ended early/,
    );
    expect(run.lines).toContain("Score: 0 of 1 errors caught (0%)");
  });

  test("it names the code that the score leaves out: deleted lines, and what Git takes for binary", () => {
    // Long enough for Git to see that the file was renamed.
    const odd = Array.from(
      { length: 40 },
      (_, at) => `export const odd${String(at)} = ${String(at)};\n`,
    ).join("");
    commit({
      "src/kept.ts":
        "first();\nexport const a = 1;\nexport const b = 1;\nsecond();\nthird();\nexport const c = 1;\n",
      "src/gone.ts": "guard();\n",
      "src/gone.test.ts": "guard();\n",
      "src/odd.ts": odd,
      "notes.md": "one\ntwo\n",
      ".gitattributes": "src/odd.ts -diff\nlogo.png -diff\n",
    });
    fs.rmSync(path.join(root, "src/gone.ts"));
    fs.rmSync(path.join(root, "src/gone.test.ts"));
    git("mv", "src/odd.ts", "src/odder.ts");
    commit({
      "src/kept.ts":
        "export const a = 1;\nexport const b = 1;\nexport const c = 1;\n",
      "src/odder.ts": `${odd}export const more = 1;\n`,
      "src/new.ts": "export const d = 1;\n",
      "logo.png": "x",
      "notes.md": "one\n",
      ".gitattributes": "src/odd*.ts -diff\nlogo.png -diff\n",
    });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect(run.error).toContain(
      "The score covers no deleted line. The diff only deletes lines at these places, so plant an error of your own where a guard went: src/gone.ts (the whole file) src/kept.ts:1,2\n",
    );
    expect(run.error).toContain(
      "Nothing planted in 1 file with content that Git takes for binary: src/odder.ts\n",
    );
    expect(run.lines, run.error).toContain("Score: 0 of 1 errors caught (0%)");
  });

  test("an error that leaves something outside its copy costs the score", () => {
    const mark = path.join(root, ".git/left-over");
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts":
        'import { expect, test } from "bun:test";\nimport * as fs from "node:fs";\nimport { total } from "./total.ts";\n' +
        `const mark = ${JSON.stringify(mark)};\n` +
        'test("adds a fee", () => { expect(fs.existsSync(mark)).toBe(false); if (total(5) !== 7) fs.writeFileSync(mark, ""); expect(total(5)).toBe(7); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD", "--no-sandbox");
    expect(run.status, run.error).toBe(2);
    expect(run.lines.join("\n")).not.toContain("Score");
    expect(run.error).toContain(
      "the unchanged copy passed before the first plant and fails after the last",
    );
  });

  test("a diff that changes no code, or only adds a symlink to some, has no score and passes", () => {
    commit({ "README.md": "The total\n" });
    if (process.platform !== "win32") {
      fs.symlinkSync("total.ts", path.join(root, "src/link.ts"));
    }
    commit({ "README.md": "The new total\n" });
    const run = plant("--diff", "HEAD~1..HEAD");
    expect([run.status, run.lines], run.error).toEqual([
      0,
      [
        "No score: no changed line in HEAD~1..HEAD can hold an error that the tool knows",
      ],
    ]);
  });

  const ignoresCase = fs.existsSync(os.tmpdir().toUpperCase());
  test.skipIf(!ignoresCase)(
    "a file is planted and finds its test when the disk spells its name in another case than Git",
    () => {
      commit({
        "src/total.ts": TOTAL,
        "src/total.test.ts":
          'import { expect, test } from "bun:test";\nimport { total } from "./total";\n' +
          'test("adds a fee", () => { expect([total(5), total(20)]).toEqual([7, 20]); });\n',
      });
      fs.renameSync(
        path.join(root, "src/total.ts"),
        path.join(root, "src/Total.ts"),
      );
      const run = plant("--diff", "HEAD~1..HEAD");
      expect(run.lines, run.error).toContain(
        "Score: 5 of 7 errors caught (71%)",
      );
    },
  );

  const FAILING =
    'import { test } from "bun:test";\nimport "./total.ts";\ntest("fails", () => { throw new Error("no"); });\n';
  const readResults = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        head: Schema.String,
        possible: Schema.Int,
        errors: Schema.Array(
          Schema.Struct({
            file: Schema.String,
            line: Schema.Int,
            kind: Schema.String,
            says: Schema.String,
            tests: Schema.Array(Schema.String),
            outcome: Schema.String,
          }),
        ),
      }),
    ),
    { onExcessProperty: "error" },
  );
  const results = () =>
    readResults(fs.readFileSync(path.join(root, "results.json"), "utf8"));

  test("a test file that fails without an error is left out, and what only it might catch is unclear", () => {
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts": FAILING,
      "src/other.test.ts":
        'import { expect, test } from "bun:test";\nimport { total } from "./total.ts";\n' +
        'test("adds a fee", () => { expect([total(5), total(20)]).toEqual([7, 20]); });\n',
    });
    const run = plant("--diff", "HEAD~1..HEAD", "--results=results.json");
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "UNCLEAR src/total.ts:2: `n < 10` became `n <= 10`",
        "UNCLEAR src/total.ts:2: `10` became `11`",
        "Score: 5 of 7 errors caught (71%)",
        "  2 unclear, because a test file was left out",
      ],
    ]);
    expect(run.error).toContain(
      "src/total.test.ts is left out, because the unchanged copy fails",
    );
    expect(results()).toMatchObject({ possible: 7 });
    expect(
      results()
        .errors.map(({ outcome }) => outcome)
        .toSorted(),
    ).toEqual([
      ...Array.from({ length: 5 }, () => "caught"),
      "unclear",
      "unclear",
    ]);
  });

  test("the results name each error and the commit", () => {
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts":
        'import { expect, test } from "bun:test";\nimport { total } from "./total.ts";\n' +
        'test("adds a fee", () => { expect([total(5), total(20)]).toEqual([7, 20]); });\n',
    });
    plant("--diff", "HEAD~1..HEAD", "--results=results.json");
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root });
    expect(results().head).toBe(head.stdout.toString().trim());
    expect(results().errors).toContainEqual({
      file: "src/total.ts",
      line: 2,
      kind: "boundary",
      says: "`n < 10` became `n <= 10`",
      tests: ["src/total.test.ts"],
      outcome: "missed",
    });
    commit({ "README.md": "Other\n" });
    const none = plant("--diff", "HEAD~1..HEAD", "--results=results.json");
    expect(none.status).toBe(0);
    expect(results()).toMatchObject({ possible: 0, errors: [] });
  });

  test("--seconds leaves out a slow test file, and tries nothing once they are over", () => {
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts":
        'import { test } from "bun:test";\nimport "./total.ts";\n' +
        'test("is slow", async () => { await Bun.sleep(4000); });\n',
    });
    const args = ["--diff", "HEAD~1..HEAD", "--results=results.json"];
    const slow = plant(...args, "--seconds=8", "--limit=1");
    expect(slow.error).toContain("src/total.test.ts is left out");
    expect(results().errors[0]?.outcome).toBe("unclear");
    const over = plant(...args, "--seconds=0.01");
    expect([over.status, over.lines], over.error).toEqual([
      1,
      [
        "No score: no error was tried",
        "  7 more not tried, because the 0.01 s were over",
      ],
    ]);
    expect(results().errors[6]?.outcome).toBe("not-tried");
  });

  test("--seconds also ends an endless loop that an error starts, and gives it no verdict", () => {
    commit({
      "src/count.ts":
        "export const count = () => {\n  let at = 0;\n  const step = () => { at += 1; };\n  while (at < 3) {\n    step();\n  }\n  return at;\n};\n",
      "src/count.test.ts":
        'import { expect, test } from "bun:test";\nimport { count } from "./count.ts";\n' +
        'test("counts", () => { expect(count()).toBe(3); });\n',
    });
    commit({
      "src/count.ts":
        "export const count = () => {\n  let at = 0;\n  const step = () => { at += 1; };\n  while (at < 3) {\n    step(); // once\n  }\n  return at;\n};\n",
    });
    const began = performance.now();
    const run = plant(
      "--diff",
      "HEAD~1..HEAD",
      "--seconds=6",
      "--results=results.json",
    );
    expect(performance.now() - began).toBeLessThan(40_000);
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "No score: no error was tried",
        "  1 more not tried, because the 6 s were over",
      ],
    ]);
    expect(results().errors.map(({ outcome }) => outcome)).toEqual([
      "not-tried",
    ]);
  }, 60_000);

  test("the results name the commit that was tested, also when another comes meanwhile", () => {
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts":
        'import { expect, test } from "bun:test";\nimport { total } from "./total.ts";\n' +
        `Bun.spawnSync(["git", "-C", ${JSON.stringify(root)}, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "later"]);\n` +
        'test("adds a fee", () => { expect([total(5), total(20)]).toEqual([7, 20]); });\n',
    });
    const headNow = () =>
      Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root })
        .stdout.toString()
        .trim();
    const tested = headNow();
    // Its test writes to the repository itself, which the sandbox forbids.
    plant(
      "--no-sandbox",
      "--diff",
      "HEAD~1..HEAD",
      "--results=results.json",
      "--limit=1",
    );
    expect(headNow()).not.toBe(tested);
    expect(results().head).toBe(tested);
  });

  test("the results need every tracked change in a commit", () => {
    commit({ "src/total.ts": TOTAL });
    write({ "src/total.ts": `${TOTAL}// open\n` });
    const run = plant("--diff", "HEAD~1..HEAD", "--results=results.json");
    expect(run.status).toBe(2);
    expect(run.error).toContain("commit these first: src/total.ts");
    expect(fs.existsSync(path.join(root, "results.json"))).toBe(false);
  });

  test("a named test that fails without an error stops the run, and so does a wrong range", () => {
    commit({
      "src/total.ts": TOTAL,
      "src/total.test.ts": FAILING,
    });
    const failing = plant("--diff", "HEAD~1..HEAD", "--test=src/total.test.ts");
    expect([failing.status, failing.lines]).toEqual([2, []]);
    expect(failing.error).toContain("the unchanged copy fails");
    const unknown = plant("--diff", "nowhere..HEAD");
    expect([unknown.status, unknown.lines]).toEqual([2, []]);
    expect(unknown.error).toContain("git diff failed");
  });

  test("options that don't fit together print the usage", () => {
    for (const args of [
      ["--diff"],
      ["--diff", "HEAD", "--limit=0"],
      ["--diff", "HEAD", "--seconds=soon"],
      ["a.ts", "a.test.ts", "plants.json", "--results=x.json"],
      ["--diff", "HEAD", "--lint-control=RULE"],
      ["--diff", "HEAD", "one", "two"],
      ["--diff=HEAD", "--diff=HEAD~1"],
      ["a.ts", "a.test.ts", "plants.json", "--limit=3"],
      ["a.ts", "a.test.ts", "plants.json", "--unknown"],
    ]) {
      const run = plant(...args);
      expect([args, run.status, run.lines]).toEqual([args, 2, []]);
      expect(run.error).toContain("Usage: ");
    }
  });
});

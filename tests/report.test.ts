import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { splitLines } from "../src/stdio.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../src/plant.ts");
const UNPROTECTED = process.platform === "win32" ? ["--no-sandbox"] : [];
const unix = process.platform === "win32" ? test.skip : test;

let base = "";
let root = "";

beforeEach(() => {
  base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "plant-report-")),
  );
  root = path.join(base, "project");
  fs.mkdirSync(path.join(root, "code"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

// Runs the tool on code/value.ts from a folder outside ROOT, so that only ROOT can lead to the files.
// Without a source, the file stays as it is.
const plant = (
  source: string | null,
  tests: string,
  plants: unknown,
  { options = [], ending = "ts" }: { options?: string[]; ending?: string } = {},
) => {
  const test_ = ending === "py" ? "code/test_value.py" : "code/value.test.ts";
  if (source !== null) {
    fs.writeFileSync(path.join(root, `code/value.${ending}`), source);
  }
  fs.writeFileSync(path.join(root, test_), tests);
  fs.writeFileSync(path.join(base, "plants.json"), JSON.stringify(plants));
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      SCRIPT,
      ...UNPROTECTED,
      ...options,
      `code/value.${ending}`,
      test_,
      "plants.json",
      root,
    ],
    { cwd: base, stdout: "pipe", stderr: "pipe" },
  );
  return {
    status: done.exitCode,
    lines: splitLines(done.stdout.toString()),
    error: done.stderr.toString(),
  };
};

const SOURCE =
  "export const one = () => 1;\nexport const box = () => ({ size: 2 });\nexport const wait = () => Promise.resolve();\n";
const TESTS = `import { describe, expect, test } from "bun:test";
import assert from "node:assert";
import { box, one, wait } from "./value.ts";
describe("numbers", () => {
  test("compares", () => { console.log("TypeError: a log line"); expect(one()).toBe(1); });
  test("says why", () => { expect(one(), "it is one").toBe(1); });
  test("asserts", () => { assert.equal(one(), 1); });
});
test("measures", () => { expect(box().size).toBe(2); });
test("waits", async () => { await wait(); }, 200);
`;

describe("the line of a caught plant", () => {
  test("it names the type of each error and says when none came from an assertion", () => {
    const run = plant(SOURCE, TESTS, [
      ["two", "=> 1", "=> 2"],
      ["no box", "({ size: 2 })", "undefined"],
      ["throws", "=> 1", '=> { throw new RangeError("down"); }'],
      ["throws a plain error", "({ size: 2 })", '{ throw new Error("down"); }'],
      ["never ends", "Promise.resolve()", "new Promise(() => {})"],
      [
        "breaks both",
        SOURCE.slice(0, 66),
        "export const one = () => 2;\nexport const box = () => undefined",
      ],
    ]);
    expect(run.lines, run.error).toEqual([
      "CAUGHT two: numbers > compares [AssertionError], numbers > says why [AssertionError], numbers > asserts [AssertionError] failed",
      "CAUGHT no box: measures [TypeError] failed, but not at an assertion",
      "CAUGHT throws: numbers > compares [RangeError], numbers > says why [RangeError], numbers > asserts [RangeError] failed, but not at an assertion",
      "CAUGHT throws a plain error: measures [Error] failed, but not at an assertion",
      "CAUGHT never ends: waits [timeout] failed, but not at an assertion",
      "CAUGHT breaks both: numbers > compares [AssertionError], numbers > says why [AssertionError], numbers > asserts [AssertionError] and 1 more failed",
      "6 of 6 plants caught, 4 of them not at an assertion",
    ]);
  });

  test("a plant that names its test counts only when that test fails", () => {
    const run = plant(SOURCE, TESTS, [
      ["two", "=> 1", "=> 2", { test: "asserts" }],
      ["three", "=> 1", "=> 3", { test: "numbers > says why" }],
      ["no box", "size: 2", "size: 3", { test: "waits" }],
      [
        "aimed at a crash",
        "({ size: 2 })",
        "undefined",
        { test: "measures", file: "code/value.ts" },
      ],
    ]);
    expect([run.status, run.lines], run.error).toEqual([
      1,
      [
        "CAUGHT two: numbers > asserts [AssertionError], numbers > compares [AssertionError], numbers > says why [AssertionError] failed",
        "CAUGHT three: numbers > says why [AssertionError], numbers > compares [AssertionError], numbers > asserts [AssertionError] failed",
        'CAUGHT BY ANOTHER TEST no box: measures [AssertionError] failed, but not "waits"',
        "CAUGHT aimed at a crash: measures [TypeError] failed, but not at an assertion",
        "3 of 4 plants caught, 1 of them not at an assertion",
      ],
    ]);
  });

  test("a fourth item with another key stops the tool", () => {
    const run = plant(SOURCE, TESTS, [["two", "=> 1", "=> 2", { aim: "x" }]]);
    expect([run.status, run.lines]).toEqual([2, []]);
    expect(run.error).toContain("must hold a list of at least one");
  });
});

describe("where the tool finds its files and programs", () => {
  unix("a read-only SOURCE can hold a plant and stays read-only", () => {
    fs.writeFileSync(path.join(root, "code/value.ts"), SOURCE, { mode: 0o444 });
    const tests = `${TESTS}import * as fs from "node:fs";
test("is read-only", () => { expect(fs.statSync(import.meta.dir + "/value.ts").mode & 0o777).toBe(0o444); });
`;
    for (const options of [[], ["--no-sandbox"]]) {
      const run = plant(null, tests, [["two", "size: 2", "size: 3"]], {
        options,
      });
      expect([run.status, run.lines], run.error).toEqual([
        0,
        [
          "CAUGHT two: measures [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ]);
    }
  });

  test("a relative SOURCE starts in ROOT, also when the current folder holds one too", () => {
    fs.mkdirSync(path.join(base, "code"));
    fs.writeFileSync(path.join(base, "code/value.ts"), "not this one");
    const run = plant(SOURCE, TESTS, [["two", "=> 1", "=> 2"]]);
    expect(run.status, run.error).toBe(0);
    fs.rmSync(path.join(root, "code"), { recursive: true });
    const missing = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        SCRIPT,
        ...UNPROTECTED,
        "code/value.ts",
        "code/value.ts",
        "plants.json",
        root,
      ],
      { cwd: base, stderr: "pipe" },
    );
    expect(missing.stderr.toString()).toContain(
      `${path.join(root, "code/value.ts")} is no file under ${root}`,
    );
  });

  unix(
    "a Python test runs with ROOT's .venv, or with the named program",
    () => {
      // Programs that set a variable and go on as the real Python.
      const python = Bun.which("python3") ?? "python3";
      const make = (folder: string) => {
        const file = path.join(root, folder, "bin/python");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          `#!/bin/sh\nCHOSEN=${folder} exec "$(${python} -c 'import sys; print(sys.executable)')" "$@"\n`,
          { mode: 0o755 },
        );
      };
      const run = (chosen: string, ...options: string[]) =>
        plant(
          "value = 1\n",
          "import os, sys, unittest\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).parent))\nfrom value import value\n" +
            "class Value(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(value, 1)\n" +
            `        self.assertEqual(os.environ.get("CHOSEN"), ${chosen})\nunittest.main()\n`,
          [["two", "= 1", "= 2"]],
          { options, ending: "py" },
        );
      const caught = [
        0,
        [
          "CAUGHT two: test_value [AssertionError] failed",
          "1 of 1 plants caught",
        ],
      ];
      for (const [chosen, folder, ...options] of [
        ["None", ""],
        ["'.venv'", ".venv"],
        ["'other'", "other", "--python=other/bin/python"],
        ["None", "", "--python", "python3"],
      ] as const) {
        if (folder !== "") make(folder);
        const { status, lines, error } = run(chosen, ...options);
        expect([status, lines], error).toEqual(caught);
      }
      const none = run("None", "--python=nowhere/python");
      expect([none.status, none.lines]).toEqual([2, []]);
      expect(none.error).toContain(
        "--python: there is no program nowhere/python",
      );
    },
  );
});

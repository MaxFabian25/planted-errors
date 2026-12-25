import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { splitLines } from "../src/stdio.ts";

const REPO = path.resolve(import.meta.dirname, "..");
// These tests need the real compiler, which CI's Blood job installs.
const bloodTest = Bun.which("blood") === null ? test.skip : test;

const PRICE = `namespace price

/// How many pages hold \`rows\` rows, at 25 rows a page.
pub fn page_count(rows: u64) -> u64 { (rows + 24) / 25 }

pub fn is_free(cents: u64) -> bool { cents == 0 }

pub fn halvings(cents: u64) -> u64 {
    let left = cents
    let n: u64 = 0
    while left > 1 {
        left = left / 2
        n += 1
    }
    n
}
`;
const PRICE_TESTS = `namespace price

test "a page that is partly full counts" { assert page_count(26) == 2 }

test "says \\"free\\" for nothing: 0 øre" { assert is_free(0) }

test "halves" { assert halvings(8) == 3 }
`;

let home = "";
let root = "";

beforeEach(() => {
  home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "plant-blood-")),
  );
  root = path.join(home, "price");
  fs.mkdirSync(root);
  for (const [file, text] of Object.entries({
    "package.blood": 'Package { name: "price" }\n',
    "price.blood": PRICE,
    "price_tests.blood": PRICE_TESTS,
  })) {
    fs.writeFileSync(path.join(root, file), text);
  }
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const plant = (
  plants: ReadonlyArray<ReadonlyArray<string>>,
  {
    args = [],
    env = {},
    options = [],
  }: {
    args?: string[];
    env?: Record<string, string>;
    options?: string[];
  } = {},
) => {
  fs.writeFileSync(path.join(root, "plants.json"), JSON.stringify(plants));
  const done = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      path.join(REPO, "src/plant.ts"),
      ...options,
      "price.blood",
      "price_tests.blood",
      "plants.json",
      ".",
      ...args,
    ],
    {
      cwd: root,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    status: done.exitCode,
    lines: splitLines(done.stdout.toString()),
    error: done.stderr.toString(),
  };
};

const ROUNDS_DOWN = ["rounds down", "rows + 24", "rows + 0"];

describe("a Blood test file", () => {
  bloodTest("names the tests that fail, trap, crash or never end", () => {
    const { status, lines } = plant(
      [
        ROUNDS_DOWN,
        ["traps below zero", "rows + 24", "rows - 27"],
        ["never halves", "left / 2", "left"],
        ["nothing costs something", "cents == 0", "cents != 0"],
        ["runs out of stack", "cents == 0", "!is_free(cents + 1)"],
      ],
      { args: ["--", "--timeout", "2"] },
    );
    expect(lines).toEqual([
      "CAUGHT rounds down: price.a page that is partly full counts [assertion] failed",
      "CAUGHT traps below zero: price.a page that is partly full counts [integer_overflow] failed, but not at an assertion",
      "CAUGHT never halves: price.halves [timeout] failed, but not at an assertion",
      'CAUGHT nothing costs something: price.says "free" for nothing: 0 øre [assertion] failed',
      'CAUGHT runs out of stack: price.says "free" for nothing: 0 øre [crash] failed, but not at an assertion',
      "5 of 5 plants caught, 3 of them not at an assertion",
    ]);
    expect(status).toBe(0);
    expect(fs.readFileSync(path.join(root, "price.blood"), "utf8")).toBe(PRICE);
  });

  bloodTest("a mistake that no test notices is missed", () => {
    const { status, lines } = plant([
      ["counts one more at 27", "left > 1", "left > 0 && left != 1"],
      ["a full page needs one more", "(rows + 24)", "(rows + 25)"],
    ]);
    expect([status, lines]).toEqual([
      1,
      [
        "MISSED counts one more at 27",
        "MISSED a full page needs one more",
        "0 of 2 plants caught",
      ],
    ]);
  });

  bloodTest("a mistake that Blood refuses to compile is not caught", () => {
    const { status, lines } = plant([
      ["returns the price", "cents == 0", "cents"],
      ["breaks the syntax", "/ 25 }", "/ 25"],
    ]);
    expect(status).toBe(1);
    expect(lines[0]).toStartWith(
      "CRASHED returns the price: no failed test was named, the run ended with: [check] rejected type_mismatch: expected `bool`, found `u64`",
    );
    expect(lines[1]).toStartWith("CRASHED breaks the syntax: ");
    expect(lines[2]).toBe("0 of 2 plants caught");
  });

  bloodTest(
    "an unchanged copy that fails or holds no test stops the tool",
    () => {
      const tests = path.join(root, "price_tests.blood");
      fs.writeFileSync(tests, PRICE_TESTS.replace("== 2", "== 3"));
      const failing = plant([ROUNDS_DOWN]);
      expect([failing.status, failing.lines]).toEqual([2, []]);
      expect(failing.error).toContain(
        "price.a page that is partly full counts: blood failure: assert failed",
      );
      expect(failing.error).not.toContain('"compiler_hash"');

      fs.writeFileSync(tests, "namespace price\n");
      const empty = plant([ROUNDS_DOWN]);
      expect([empty.status, empty.lines]).toEqual([2, []]);
      expect(empty.error).toContain("No tests ran");
    },
  );

  bloodTest(
    "a mistake that leaves a test without a verdict is not caught",
    () => {
      // Blood draws `cents` itself, and gives no verdict when the test turns every draw away.
      fs.appendFileSync(
        path.join(root, "price_tests.blood"),
        `
test "a free page stays free" (seed: u64, mut t: std.Tape) {
    let cents = t.pick(2)
    t.assume(is_free(cents))
    if is_free(cents) { assert page_count(cents) == 0 }
}
`,
      );
      const { status, lines } = plant(
        [
          ["nothing is free", "cents == 0", "cents > 9"],
          ["no page at all", "/ 25 }", "/ 25 + 1 }"],
        ],
        { args: ["--", "-k", "a free page stays free"] },
      );
      expect(lines[0]).toMatch(
        /^CRASHED nothing is free: no failed test was named, the run ended with: all \d+ case\(s\) were rejected$/,
      );
      expect(lines.slice(1)).toEqual([
        "CAUGHT no page at all: price.a free page stays free [assertion] failed",
        "1 of 2 plants caught",
      ]);
      expect(status).toBe(1);
    },
  );

  bloodTest(
    "an unchanged copy that Blood can't load stops the tool with Blood's reason",
    () => {
      const reason = (file: string, text: string) => {
        const before = fs.readFileSync(path.join(root, file), "utf8");
        fs.writeFileSync(path.join(root, file), text);
        const { status, lines, error } = plant([ROUNDS_DOWN]);
        fs.writeFileSync(path.join(root, file), before);
        expect([status, lines]).toEqual([2, []]);
        expect(error).not.toContain("No tests ran");
        return error;
      };
      expect(
        reason("price_tests.blood", PRICE_TESTS.replace("== 2 }", "== 2")),
      ).toContain("[load] rejected unclosed_delimiter");
      expect(
        reason("price_tests.blood", PRICE_TESTS.replace("is_free", "is_fre")),
      ).toContain("is_fre is not bound");
      expect(reason("package.blood", 'Package { nam: "price" }\n')).toContain(
        "Package has no field 'nam'",
      );
    },
  );

  bloodTest("a run that picks or runs no test stops the tool", () => {
    for (const args of [["-k", "no such test"], ["--list"]]) {
      const { status, lines, error } = plant([ROUNDS_DOWN], {
        args: ["--", ...args],
      });
      expect([status, lines]).toEqual([2, []]);
      expect(error).toContain("No tests ran");
    }
  });

  test("without a blood on PATH the tool says so", () => {
    // The other programs that the tool starts stay on PATH.
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    for (const program of ["cp", "git", "ps"]) {
      const found = Bun.which(program);
      if (found !== null) fs.symlinkSync(found, path.join(bin, program));
    }
    const { status, lines, error } = plant([ROUNDS_DOWN], {
      options: ["--no-sandbox"],
      env: { PATH: bin },
    });
    expect([status, lines]).toEqual([2, []]);
    expect(error).toContain("no blood on PATH runs the test");
  });
});

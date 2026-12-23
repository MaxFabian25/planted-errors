#!/usr/bin/env -S bun --no-env-file
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schedule,
  Schema,
} from "effect";
import type { GroupMemory } from "./memory.ts";
import { groupMemory } from "./memory.ts";
import { runScript, splitLines, Stdio } from "./stdio.ts";

// What a program that holds this engine says in its own words.
export interface Program {
  // The command that starts it.
  readonly command: string;
  // What its users can do when the machine is busy, as one sentence.
  readonly whenBusy: string;
}

const usage = ({
  command,
}: Program) => `Plant one defect at a time in a copy of a source file and run its test file on each copy.

Usage: ${command} [--keep-git] [--lint-control=RULE] SOURCE TEST PLANTS_JSON [ROOT] [-- TEST_ARGUMENT...]

PLANTS_JSON holds a list of [label, old, new] or [label, old, new, file]: each plant replaces the one place where \`old\`
occurs in SOURCE (or in \`file\`, a path relative to ROOT) with \`new\`. ROOT is snapshotted once and cloned into an
isolated copy for each run (using copy-on-write where supported, falling back to a full copy); it must hold SOURCE,
TEST, every planted \`file\` and every file TEST reads, and defaults to SOURCE's folder. Symlinks that escape ROOT or the
copy are rejected. Each copy leaves out every \`__pycache__\`, \`.git\` and Python virtual environment in ROOT, so a TEST
that runs git in its copy fails there. With --keep-git the copies keep \`.git\`; a ROOT whose \`.git\` is a file, as in a
linked worktree, then stops the run, because its copies would share the original's index and branches.
TEST runs in the copy of the folder you are in, or of ROOT when you are outside it, so it finds the same bunfig.toml,
.env and relative paths as your own runs. A \`.py\` file runs as with \`python3 -I -B -u TEST\`, or \`python\` on Windows,
through a small file that reports what unittest finds, so a unittest file has to call \`unittest.main()\` itself. A
\`.blood\` file runs as \`blood --json test TEST\`, with the \`blood\` on your PATH, and SOURCE, TEST and package.blood belong
in ROOT. For any other file, what TEST itself imports decides how it runs. A file that imports \`vitest\`, \`vite-plus/test\` or
\`@effect/vitest\` runs under Vitest on Bun, as \`vp test run TEST\` when ROOT holds Vite+ and as \`vitest run TEST\`
otherwise. A file that imports \`bun:test\`, or none of these, runs as \`bun test TEST\` when its name is \`*.test.*\`,
\`*_test.*\`, \`*.spec.*\` or \`*_spec.*\`, and as \`bun TEST\` otherwise. TEST must find SOURCE by a path relative to itself.
NO_COLOR is set and FORCE_COLOR and PYTHON_COLORS are removed, so the output stays plain. VP_VERSION, which \`vp\` sets,
is removed, because Oxlint ignores .oxlintrc.json when it is there. PWD points into the copy, and so does each absolute
path under ROOT in another variable that holds a path or a list of paths, such as PATH. A path in a Python virtual
environment stays as it is, because no copy holds it. So does a value that Bun loads from .env, so an absolute path there
still names the original file.
Everything after \`--\` is passed to TEST as its arguments. In each of them, \`{fresh}\` becomes the path of a folder that
does not exist yet, a new one for each run, for a TEST that writes its results to a folder it must create itself. The
folder goes when its run ends.

The tool stops when \`bun test\`, Vitest, unittest or Blood runs no test on the unchanged copy. When TEST prints nothing for that
copy, the tool says so on stderr and goes on, because a file whose tests nothing starts is silent too.
For a linter, use --lint-control=RULE. Include one extra plant labelled RULE. It must cause TEST to exit 1 and print exactly
"FAIL  RULE  PATH" for that violation, where PATH is SOURCE relative to the folder TEST runs in,
with forward slashes. The control is checked before scoring and excluded from the score.
Lint runs put ROOT under a visible name in each isolated copy, preserving relative paths.

TEST runs at low priority where the system allows it. On stderr, the script warns at start when the machine's
1-minute load is above its number of CPUs, and once the unchanged copy has passed it gives an estimate of the whole run:
that run's wall and CPU time, multiplied by the number of plants that apply plus one last run, or 0 when none applies.
The run goes on either way.

A planted mistake can make a test loop for ever. The tool stops a plant's run when it takes 20 times as long as the
unchanged copy, though never before 2 minutes and always after 30 minutes, or when it holds 4 times as much memory,
though never below 2 GB. It reads the memory five times a second, on macOS and Linux only. A process in a process group
of its own isn't counted. The plant is TIMED OUT or OUT OF MEMORY, or CAUGHT when the run already named a failed
test. With --lint-control a stopped plant is never CAUGHT, because the checker has to end by itself.

Ctrl-C, a kill and a closed terminal stop the tool and TEST, and delete the copies. A closed terminal does so under
\`nohup\` too, so use a job runner such as \`tmux\` for a long run. Ctrl-Z pauses the tool, and TEST runs on.

Prints CAUGHT, CRASHED, MISSED, TIMED OUT, OUT OF MEMORY or NOT APPLIED for each plant, after the unchanged copy has
passed. A CAUGHT line names the tests that failed. For \`bun test\`, those are its \`(fail) name\` lines, without the one it
prints for a beforeAll or afterAll hook. For Vitest, they are the tests of TEST that it reports as failed to a reporter
which the tool adds. That one and Vitest's default reporter replace those in your configuration. For a Python file that
runs unittest, they are the tests that unittest reports as failed, among them one that was expected to fail and passed.
Such a test counts only when the unchanged copy ran a test of the same class, because a runner makes up a failed test
for a file that it can't load. For a Blood file, they are the tests that fail, trap or pass Blood's own time limit in its
report, and a plant that Blood refuses to compile or gives no verdict on is CRASHED. For any other file, they are the
lines that it prints as \`FAIL\`, two spaces and the check's name, which ends at the next two spaces, and the
\`(fail) name\` lines of a \`bun test\` that it runs, when Bun counts a failed test.
The tool can't see the tests of a unittest that TEST starts as another process, so such a TEST has to print those FAIL
lines itself. A name that the unchanged copy also printed does not count. Check that those are the tests of the planted
behaviour. A run that fails but names no failed test, as a plant that stops the file from loading does, or a \`bun test\`
or Vitest run that ends before its summary, is CRASHED. That line gives the run's last line, or Vitest's first error
outside a test, and the plant counts as not caught.
When a run ends, the tool ends the processes that the run left, except one in a process group of its own, such as one
started with \`detached: true\`. On Windows it ends only TEST itself. Once a plant was caught, the unchanged copy runs
again after the last plant. If it fails then, a failed test left something outside its copy or a test does not always
pass, so a CAUGHT line can be wrong and the tool prints no score.
Exits 0 when every plant was caught, 1 when one was not, and 2, with the reason on stderr, when the unchanged
copy fails or the arguments are wrong.
`;

const BUN_FAILED = /^\(fail\) (.+?)(?: \[\d+(?:\.\d+)?m?s\])?$/gm; // bun test's line for a failed test
const BUN_HOOK = /(?:^| > )\(unnamed\)$/; // the name on that line when a beforeAll or afterAll hook failed
const BUN_PASSED = /^ *(\d+) pass\r?$/gm; // bun test's count of passed tests
// bun test's count of failed tests, when there are any. With --bail it prints the second form alone.
const BUN_COUNTED = /^(?: *[1-9]\d* fail|Bailed out after \d+ failures?)\r?$/m;
const BUN_RAN = /^Ran \d+ tests? across /m; // bun test's last line, missing when the code ended the run early
const BUN_UNMATCHED = /^error: regex .* matched 0 tests\. Searched /m;
// A failed check of a TEST that prints its own lines, such as "FAIL  totals match  expected 3, got 4"
const FAILED_CHECK = /^FAIL {2}(\S.*?)(?: {2}|$)/gm;

// What a run says about its tests.
interface Results {
  readonly passed: boolean;
  readonly failed: ReadonlyArray<string>;
  // False when the code ended the run before its summary.
  readonly finished: boolean;
  // Whether no test ran although nothing went wrong.
  readonly empty: boolean;
  // The line for a run that fails without naming a failed test.
  readonly last: string;
}

// The one place that knows how to start a kind of TEST and how to read its result.
interface Runner {
  readonly name: string;
  // The command that runs TEST, as a path from the run's folder. A runner can write its own report to `report`.
  readonly command: (run: {
    readonly copy: string;
    readonly folder: string;
    readonly test: string;
    readonly report: string;
  }) => ReadonlyArray<string>;
  // `unchanged` is the unchanged copy's own run.
  readonly read: (run: RunResult, unchanged: RunResult) => Results;
  // What a person reads when the unchanged copy fails, for a runner whose output is written for programs.
  readonly explain?: (run: RunResult) => string;
}

const unique = (names: ReadonlyArray<string>) => [...new Set(names)];

const matches = (text: string, pattern: RegExp) =>
  unique([...text.matchAll(pattern)].map((match) => match[1] ?? ""));

const lastLine = (output: string) =>
  (splitLines(output.trim()).at(-1) ?? "no output").trim();

const bunFailures = (output: string) =>
  matches(output, BUN_FAILED).filter((name) => !BUN_HOOK.test(name));

// The failed tests that a program of its own names: its own lines, and those of a bun test that it ran.
const printedFailures = (output: string) =>
  unique([
    ...(BUN_COUNTED.test(output) ? bunFailures(output) : []),
    ...matches(output, FAILED_CHECK),
  ]);

const bunTest: Runner = {
  name: "bun test",
  command: ({ test }) => [process.execPath, "test", test],
  read: ({ output, status }) => {
    const finished = BUN_RAN.test(output);
    const passes = [...output.matchAll(BUN_PASSED)].at(-1)?.[1];
    return {
      passed: Option.contains(status, 0),
      failed: bunFailures(output),
      finished,
      // It also exits 0 when every test is skipped or when the code under test exits while it loads.
      empty: Option.contains(status, 0)
        ? !finished || Number(passes ?? 0) === 0
        : Option.contains(status, 1) && BUN_UNMATCHED.test(output),
      last: lastLine(output),
    };
  },
};

// A TEST that is a program of its own and prints its own lines.
const script: Runner = {
  name: "the script",
  command: ({ test }) => [process.execPath, test],
  read: ({ output, status }) => ({
    passed: Option.contains(status, 0),
    failed: printedFailures(output),
    finished: true,
    empty: false,
    last: lastLine(output),
  }),
};

// Runs a Python TEST as `python3 TEST` would and reports each unittest run in it, because the code under test can print
// anything that unittest prints. Every runner hands a result object to a suite or a test, which tells it what happens,
// so the reporter listens there. A suite or a test can have a `run` of its own, and a file can call `run` itself, so
// each of unittest's own ways in is watched. It reports when a run starts and each test that starts or fails, as a run
// that has not passed, and the verdict when the run ends, so one that the code ends early has not passed. A run inside a
// test is that test's business. A runner's own result object may have no verdict, and what it is told of may have no
// `id`, but neither may break the run. An id can hold the path of the copy, so the random end of its folder's name goes,
// and a test has the same id in each copy. The report's own functions are taken before TEST can replace them.
const PYTHON_REPORTER = `
import os, runpy, sys, unittest
from json import dumps
from os import write

report = os.open(__file__[:-3], os.O_APPEND | os.O_CREAT | os.O_WRONLY)
random = os.path.dirname(__file__)[-6:]
running = False

def tell(passed, started=[], failed=[]):
    write(report, (dumps({"passed": passed, "started": started, "failed": failed}) + "\\n").encode())

def describe(test):
    kind = type(test)
    try:
        id = str(test.id())
    except Exception:
        id = kind.__qualname__
    return [text.replace(random, "") for text in (f"{kind.__module__}.{kind.__qualname__}", id)]

def after(note, call):
    def both(*args, **kwargs):
        note(*args)
        return call(*args, **kwargs)
    return both

def watch(owner, method):
    original = getattr(owner, method)
    def run(self, result=None, *args, **kwargs):
        global running
        if running or result is None:
            return original(self, result, *args, **kwargs)
        bad = False
        def started(test):
            tell(False, started=[describe(test)])
        def failed(test, *details):
            nonlocal bad
            # A subtest that passes is told with None as its error.
            if details[-1:] != (None,):
                bad = True
                tell(False, failed=[describe(test)])
        notes = {"startTest": started, "addUnexpectedSuccess": failed, "addSubTest": failed, "addFailure": failed, "addError": failed}
        calls = {name: getattr(result, name) for name in notes if hasattr(result, name)}
        for name, call in calls.items():
            setattr(result, name, after(notes[name], call))
        running = True
        tell(False)
        try:
            returned = original(self, result, *args, **kwargs)
            tell(bool(getattr(result, "wasSuccessful", lambda: not bad)()))
            return returned
        finally:
            running = False
            for name, call in calls.items():
                setattr(result, name, call)
    setattr(owner, method, run)

watch(unittest.BaseTestSuite, "__call__")
watch(unittest.TestSuite, "run")
watch(unittest.TestCase, "__call__")
watch(unittest.TestCase, "run")
del sys.argv[0]
runpy.run_path(os.path.abspath(sys.argv[0]), run_name="__main__")
`;
// A test's Python class and its id.
const UnittestTest = Schema.Tuple([Schema.String, Schema.String]);
const unittestLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      passed: Schema.Boolean,
      started: Schema.Array(UnittestTest),
      failed: Schema.Array(UnittestTest),
    }),
  ),
  { onExcessProperty: "error" },
);
const unittestLines = ({ report }: RunResult) =>
  splitLines(report).flatMap((line) => Option.toArray(unittestLine(line)));

// The values that a subtest or a parameter adds to a test's name.
const VALUES = /[\s([].*/s;
// The name of a test's method and what comes before it, without such values. The id
// "test_value.Value.test_double (number=3)" gives "test_double" and "test_value.Value". Both can hold a dot of their own,
// so an id that starts with the class is cut there.
const nameParts = ([type, id]: typeof UnittestTest.Type) => {
  if (id.startsWith(`${type}.`)) {
    return {
      name: id.slice(type.length + 1).replace(VALUES, ""),
      before: type,
    };
  }
  const parts = id.replace(VALUES, "").split(".");
  return { name: parts.at(-1) ?? id, before: parts.slice(0, -1).join(".") };
};
// What the tests of one class share. A runner can wrap each test in a class of its own, and then the id tells them
// apart. A runner can also give a made-up test the id of a real one, and then the class does.
const kindOf = (test: typeof UnittestTest.Type) =>
  `${test[0]} ${nameParts(test).before}`;
// How unittest reports a fixture that fails, such as "setUpClass (test_value.Value)". It is no test of its own.
const FIXTURE = /^(?:setUp|tearDown)(?:Class|Module) \(/;

// A Python file, which runs its own unittest tests or prints its own lines. The report says which, because a file can
// import unittest for its mocks alone.
const python: Runner = {
  name: "Python",
  command: ({ test, report }) => {
    const [first, second] =
      process.platform === "win32"
        ? ["python", "python3"]
        : ["python3", "python"];
    const program = Bun.which(first) ?? Bun.which(second);
    if (program === null) {
      throw new Error("no python3 or python on PATH runs the test");
    }
    const reporter = `${report}.py`;
    fs.writeFileSync(reporter, PYTHON_REPORTER);
    // Without -u, what a script printed before the tool stops it is lost.
    return [program, "-I", "-B", "-u", reporter, test];
  },
  read: (run, unchanged) => {
    const { output, status } = run;
    const lines = unittestLines(run);
    const before = unittestLines(unchanged);
    // A runner makes up a failed test for a file that it can't load. The unchanged copy, which loads, ran no test of that
    // class. A mistake can change the name of a generated test, so the name itself doesn't have to be the same.
    const real = new Set(before.flatMap(({ started }) => started.map(kindOf)));
    const failed = lines
      .flatMap((line) => line.failed)
      .filter((test) => real.has(kindOf(test)) || FIXTURE.test(test[1]))
      .map((test) => nameParts(test).name);
    // A file can exit 0 when a test fails, as with `unittest.main(exit=False)`. Its last run then has to pass. pytest
    // gives each test a run of its own, so when a test failed or a class is missing, as many runs have to pass as in the
    // unchanged copy. That allows for a test that passes when it is run again, and for a suite that the code runs to see
    // it fail.
    const passes = (all: typeof lines) =>
      all.filter((line) => line.passed).length;
    const ran = new Set(lines.flatMap(({ started }) => started.map(kindOf)));
    const passed =
      (lines.at(-1)?.passed ?? true) &&
      ((failed.length === 0 && ran.isSupersetOf(real)) ||
        passes(lines) >= passes(before));
    return {
      passed: Option.contains(status, 0) && passed,
      // The unchanged copy shows whether the file runs unittest, because a mistake can end the file before it starts.
      failed: before.length > 0 ? unique(failed) : printedFailures(output),
      finished: true,
      // An error in setUpClass runs no test either. Python 3.12 and later exit 5 when no test ran.
      empty:
        lines.length > 0 &&
        lines.every(({ started }) => started.length === 0) &&
        passed &&
        (Option.contains(status, 0) || Option.contains(status, 5)),
      last: lastLine(output),
    };
  },
};

// What `blood --json test` prints: one object, with each test it picked and each one that it could not build.
// oxlint-disable-next-line anti-slop/require-excess-property-error -- the report holds much more, and a new Blood can add to it
const bloodLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      choices: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          // Null for a test that didn't run, because the compiler refused it or `--list` only names it.
          observation: Schema.NullOr(
            Schema.Struct({ stop: Schema.String, detail: Schema.String }),
          ),
        }),
      ),
      refusals: Schema.Array(
        Schema.Struct({ name: Schema.String, why: Schema.String }),
      ),
    }),
  ),
);
// How a test ends that Blood counts as failed. It gives no verdict for one that ends as "Gap" or "Drift", for example
// because the test turned every generated input away, and puts that test among the refusals.
const BLOOD_FAILED = new Set(["Failed", "Timeout", "Crash"]);
// Blood's refusals when nothing is wrong but no test was picked. Any other one is an error, such as a syntax error.
const BLOOD_UNPICKED = new Set(["no matching tests", "unknown test target"]);
const bloodReport = ({ output }: RunResult) => {
  const report = splitLines(output)
    .flatMap((line) => Option.toArray(bloodLine(line)))
    .at(-1);
  return Option.map(Option.fromUndefinedOr(report), (found) => ({
    empty:
      found.choices.every(({ observation }) => observation === null) &&
      found.refusals.every(({ why }) => BLOOD_UNPICKED.has(why)),
    failed: found.choices.flatMap(({ name, observation }) =>
      observation !== null && BLOOD_FAILED.has(observation.stop)
        ? [{ name, why: observation.detail || observation.stop }]
        : [],
    ),
    refused: found.refusals,
  }));
};

// A Blood file, run by the user's own Blood.
const blood: Runner = {
  name: "Blood",
  command: ({ test }) => {
    const program = Bun.which("blood");
    if (program === null) {
      throw new Error("no blood on PATH runs the test");
    }
    return [program, "--json", "test", test];
  },
  read: (run) =>
    Option.match(bloodReport(run), {
      // Blood prints no report when it can't read the package.
      onNone: () => ({
        passed: false,
        failed: [],
        finished: false,
        empty: false,
        last: lastLine(run.output),
      }),
      onSome: ({ empty, failed, refused }) => ({
        passed: Option.contains(run.status, 0),
        failed: unique(failed.map(({ name }) => name)),
        finished: true,
        empty,
        last: splitLines(refused[0]?.why ?? "")[0] ?? "",
      }),
    }),
  explain: (run) =>
    Option.match(bloodReport(run), {
      onNone: () => run.output,
      onSome: ({ failed, refused }) =>
        [...failed, ...refused]
          .map(({ name, why }) => `${name}: ${why}`)
          .join("\n"),
    }),
};

// The reporter that Vitest loads beside its own. It adds a line to the report when a test of TEST ends and one when the
// run ends, so that a run that the tool stops has still named the tests that failed before. Vitest takes TEST as a part
// of a path, so it can run other files too. The native realpath writes out a short Windows name such as RUNNER~1.
// It also removes VP_VERSION, which `vp` sets and which makes Oxlint ignore .oxlintrc.json, before a test starts.
const vitestReporter = (test: string, report: string) => `
import { appendFileSync, realpathSync } from "node:fs";
delete process.env.VP_VERSION;
const test = realpathSync.native(${JSON.stringify(test)});
const write = (state, text) =>
  appendFileSync(${JSON.stringify(report)}, JSON.stringify([state, text.replace(/\\s+/g, " ").trim()]) + "\\n");
export default class {
  onTestCaseResult(testCase) {
    if (realpathSync.native(testCase.module.moduleId) === test) write(testCase.result().state, testCase.fullName);
  }
  onTestRunEnd(modules, unhandled) {
    const suites = modules.flatMap((module) => [module, ...module.children.allSuites()]);
    write("end", [...suites.flatMap((suite) => suite.errors()), ...unhandled][0]?.message ?? "");
  }
}
`;
const reportLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
  { onExcessProperty: "error" },
);

// The packages that can run a Vitest file, with the program each one brings and its arguments. Vite+ comes first.
const VITEST_PROGRAMS = [
  ["vite-plus/bin/vp", ["test", "run"]],
  ["vitest/vitest.mjs", ["run"]],
] as const;

// `program` is a path from ROOT.
const vitest = (program: string, args: ReadonlyArray<string>): Runner => ({
  name: "Vitest",
  command: ({ copy, folder, test, report }) => {
    const reporter = `${report}.mjs`;
    fs.writeFileSync(reporter, vitestReporter(path.join(folder, test), report));
    return [
      process.execPath,
      "--bun",
      path.join(copy, program),
      ...args,
      test,
      "--reporter=default",
      `--reporter=${reporter}`,
    ];
  },
  read: ({ output, report, status }) => {
    const lines = splitLines(report).flatMap((line) =>
      Option.toArray(reportLine(line)),
    );
    const named = (wanted: string) =>
      lines.filter(([state]) => state === wanted).map(([, text]) => text);
    const end = named("end").at(-1);
    return {
      passed: Option.contains(status, 0),
      failed: unique(named("failed")),
      finished: end !== undefined,
      empty:
        Option.contains(status, 0) &&
        (end === undefined || named("passed").length === 0),
      last: end || lastLine(output),
    };
  },
});

// The names that `bun test` itself looks for.
const isBunTestFile = (test: string) => /[._](?:test|spec)\.[^.]+$/.test(test);

const VITEST_IMPORTS = ["vitest", "vite-plus/test", "@effect/vitest"];

// The modules that TEST imports. A file that Bun can't read as code has none, and its own run says what is wrong.
const importsOf = (test: string) => {
  try {
    return new Bun.Transpiler({ loader: test.endsWith("ts") ? "ts" : "tsx" })
      .scanImports(fs.readFileSync(test, "utf8"))
      .filter(({ kind }) => kind === "import-statement")
      .map((found) => found.path);
  } catch {
    return [];
  }
};

// The runner for TEST, or none when it needs Vitest and ROOT doesn't hold it. `bun test` can run a file that imports
// Vitest, so one that imports `bun:test` as well stays there.
const runnerOf = (test: string, root: string): Option.Option<Runner> => {
  if (test.endsWith(".py")) {
    return Option.some(python);
  }
  if (test.endsWith(".blood")) {
    return Option.some(blood);
  }
  const imports = importsOf(test);
  if (
    imports.includes("bun:test") ||
    !VITEST_IMPORTS.some((name) => imports.includes(name))
  ) {
    return Option.some(isBunTestFile(test) ? bunTest : script);
  }
  const folders = [path.dirname(test)];
  while (folders[0] !== undefined && folders[0] !== root) {
    folders.unshift(path.dirname(folders[0]));
  }
  for (const [file, args] of VITEST_PROGRAMS) {
    const program = folders
      .map((folder) => path.join(folder, "node_modules", file))
      .findLast(isFile);
    if (program !== undefined) {
      return Option.some(vitest(path.relative(root, program), args));
    }
  }
  return Option.none();
};

// How a run of the unchanged copy that failed ended.
const ending = (run: RunResult, runner: Runner) => {
  const { status, stopped } = run;
  const output = runner.explain?.(run) ?? run.output;
  return Option.match(status, {
    onNone: () =>
      Option.match(stopped, { onNone: () => output, onSome: (s) => s.reason }),
    onSome: (code) =>
      `exited ${String(code)} and ended with:\n${splitLines(output).slice(-TAIL).join("\n")}`,
  });
};
const FRESH = "{fresh}"; // in a TEST argument, the path of a folder that does not exist yet
const TAIL = 40; // lines of a failed unchanged run that stderr shows
const NAMED = 3; // failed tests a CAUGHT line names
const KEEP_GIT = "--keep-git"; // before `--`, keeps .git in each copy
const LINT_CONTROL = "--lint-control=";
// What each copy leaves out, beside each folder with a pyvenv.cfg. A virtual environment links to a Python outside ROOT,
// also when .venv is a link itself, and bytecode in __pycache__ could hide a plant.
const LEFT_OUT = [".git", ".venv", "__pycache__"];

export class PlantError extends Schema.TaggedError<
  PlantError,
  { readonly brand: unique symbol }
>()("PlantError", { message: Schema.String }) {}

// How much more than the unchanged copy a plant's run may use before the tool stops it.
const TIMES_LONGER = 20;
const TIMES_MORE_MEMORY = 4;
const BETWEEN_READINGS = Duration.millis(200);

// What the script reads from the machine, so a test can stand in for a busy machine or a short limit.
export class Machine extends Context.Service<
  Machine,
  {
    readonly loadAverage: () => Option.Option<number>;
    readonly cpuCount: () => Option.Option<number>;
    readonly groupMemory: Option.Option<GroupMemory>;
    // The most any run may take, and the least that a plant's run is allowed.
    readonly limitSeconds: number;
    readonly floorSeconds: number;
    readonly floorBytes: number;
    readonly environment: Readonly<Record<string, string | undefined>>;
  }
>()("planted-errors/plant/Machine") {
  static readonly layer = Layer.sync(Machine, () =>
    Machine.of({
      // Windows always reports a load of 0.
      loadAverage: () =>
        process.platform === "win32"
          ? Option.none()
          : Option.fromNullishOr(os.loadavg()[0]),
      cpuCount: () => {
        const count = os.availableParallelism();
        return count > 0 ? Option.some(count) : Option.none();
      },
      groupMemory: groupMemory(),
      limitSeconds: 1800,
      floorSeconds: 120,
      floorBytes: 2e9,
      environment: { ...process.env },
    }),
  );
}

// The nearest one-decimal number, with an exact tie going to the even digit.
export const fixed1 = (x: number) => {
  const quarters = x * 4; // exact, so an odd whole number of quarters is an exact tie at one decimal
  if (Number.isInteger(quarters) && Math.abs(quarters % 2) === 1) {
    const down = Math.floor(x * 10);
    return ((down % 2 === 0 ? down : down + 1) / 10).toFixed(1);
  }
  return x.toFixed(1);
};

const round1 = (x: number) => Number(fixed1(x));

const gigabytes = (bytes: number) => `${fixed1(bytes / 1e9)} GB`;

// The unchanged run's wall and CPU seconds, none where unknown, scaled to the count of plants that apply out of
// the listed ones and the last run. Each figure is rounded before it is multiplied, so the printed sums add up.
export const estimate = (
  wallSeconds: number,
  cpuSeconds: Option.Option<number>,
  count: number,
  listed: number,
) => {
  const wall = round1(wallSeconds);
  const cpu = Option.map(cpuSeconds, round1);
  const [runs, last] =
    count === 0 ? [0, ""] : [count + 1, ", and a last run if one is caught,"];
  return (
    `The unchanged copy took ${fixed1(wall)} s, so ${String(count)} plants${last} should take about ${fixed1(wall * runs)} s` +
    (listed > count ? ` (${String(listed - count)} more will not apply)` : "") +
    Option.match(cpu, {
      onNone: () => ". This system counts no CPU time of child processes.",
      onSome: (seconds) =>
        `. It used ${fixed1(seconds)} CPU seconds, so they should use about ${fixed1(seconds * runs)}.`,
    })
  );
};

// A warning when the 1-minute load is above the number of CPUs, or none, also when either cannot be read.
export const overload = (
  load: Option.Option<number>,
  cpus: Option.Option<number>,
  whenBusy: string,
) =>
  Option.flatMap(Option.all([load, cpus]), ([value, count]) =>
    value <= count
      ? Option.none()
      : Option.some(
          `The 1-minute load is ${fixed1(value)} on ${String(count)} CPUs, so each plant runs slowly and slows the other work here. ${whenBusy}`,
        ),
  );

const count = (text: string, part: string) =>
  part === "" ? text.length + 1 : text.split(part).length - 1;

const applies = (original: string, old: string, replacement: string) =>
  count(original, old) === 1 && old !== replacement;

// The line for a run with failed tests.
const caughtLine = (label: string, names: ReadonlyArray<string>) => {
  const more =
    names.length > NAMED ? ` and ${String(names.length - NAMED)} more` : "";
  return `CAUGHT ${label}: ${names.slice(0, NAMED).join(", ")}${more} failed`;
};

// The line for a failed run: CAUGHT with the tests it names, or CRASHED with its last line when it names none or ended
// early.
const outcome = (
  label: string,
  runner: Runner,
  { finished, last }: Results,
  names: ReadonlyArray<string>,
) => {
  if (names.length === 0 || !finished) {
    const reason = finished
      ? "no failed test was named"
      : `${runner.name} ended early`;
    return `CRASHED ${label}: ${reason}, the run ended with: ${last}`;
  }
  return caughtLine(label, names);
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export interface PlantEntry {
  readonly label: string;
  readonly old: string;
  readonly replacement: string;
  readonly file: Option.Option<string>;
}

const PlantTuple = Schema.Union([
  Schema.Tuple([Schema.String, Schema.String, Schema.String]),
  Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]),
]);

const decodeJsonUnknown = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);

// The plants in a JSON file, or the reason it holds none.
export const load = (file: string) =>
  Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => fs.readFileSync(file, "utf8"),
      catch: (error) =>
        new PlantError({ message: `${file}: ${message(error)}` }),
    });
    const parsed = yield* decodeJsonUnknown(text).pipe(
      Effect.mapError(
        (error) => new PlantError({ message: `${file}: ${error.message}` }),
      ),
    );
    const decoded = yield* Schema.decodeUnknownEffect(
      Schema.NonEmptyArray(PlantTuple),
    )(parsed, { onExcessProperty: "error" }).pipe(
      Effect.mapError(
        () =>
          new PlantError({
            message: `${file} must hold a list of at least one [label, old, new] or [label, old, new, file], each of strings`,
          }),
      ),
    );
    return decoded.map((tuple): PlantEntry =>
      tuple.length === 4
        ? {
            label: tuple[0],
            old: tuple[1],
            replacement: tuple[2],
            file: Option.some(tuple[3]),
          }
        : {
            label: tuple[0],
            old: tuple[1],
            replacement: tuple[2],
            file: Option.none(),
          },
    );
  });

const isAbsoluteAny = (file: string) =>
  file.length === 0 || path.isAbsolute(file) || path.win32.isAbsolute(file);

const validateLink = (linkPath: string, realRoot: string) => {
  const linkTarget = fs.readlinkSync(linkPath);
  if (isAbsoluteAny(linkTarget)) {
    throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
  }
  const logicalTarget = path.resolve(path.dirname(linkPath), linkTarget);
  if (!isUnder(logicalTarget, realRoot)) {
    throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
  }
  if (fs.existsSync(linkPath)) {
    const realTarget = fs.realpathSync(linkPath);
    if (!isUnder(realTarget, realRoot)) {
      throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
    }
  }
  return linkTarget;
};

const copyFileCow = (from: string, to: string) => {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(from, to);
  }
};

// Copies a folder with its symlinks, leaving out every entry with a name in leftOut and every virtual environment,
// rejecting symlinks that escape realRoot, and refusing a named pipe or device instead of reading it forever.
const copyTree = (
  from: string,
  to: string,
  leftOut: ReadonlySet<string>,
  realRoot: string,
) => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (
      leftOut.has(entry.name) ||
      (entry.isDirectory() && fs.existsSync(path.join(source, "pyvenv.cfg")))
    ) {
      continue;
    }
    const target = path.join(to, entry.name);
    if (entry.isSymbolicLink()) {
      const linkTarget = validateLink(source, realRoot);
      fs.symlinkSync(linkTarget, target);
    } else if (entry.isDirectory()) {
      copyTree(source, target, leftOut, realRoot);
    } else if (entry.isFile()) {
      copyFileCow(source, target);
    } else {
      throw new Error(
        `\`${source}\` is a ${entry.isFIFO() ? "named pipe" : "special file"}`,
      );
    }
  }
};

export interface CowState {
  supported: boolean;
}

// Clones an already-validated snapshot into an independent copy, using copy-on-write where supported and
// falling back to a full copy when the filesystem or platform does not support reflinks.
export const cloneSnapshot = (
  snapshot: string,
  to: string,
  cowState: CowState,
): "cow" | "copy" => {
  if (
    cowState.supported &&
    (process.platform === "darwin" || process.platform === "linux")
  ) {
    const args =
      process.platform === "darwin"
        ? ["cp", "-cR", snapshot, to]
        : ["cp", "-a", "--reflink=always", snapshot, to];
    const cloned = Bun.spawnSync(args, {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (cloned.exitCode === 0) {
      return "cow";
    }
    fs.rmSync(to, { recursive: true, force: true });
    cowState.supported = false;
  }
  const realSnapshot = fs.realpathSync(snapshot);
  copyTree(realSnapshot, to, new Set(), realSnapshot);
  return "copy";
};

const writePlantedFile = (copy: string, relPath: string, text: string) => {
  const copyReal = fs.realpathSync(copy);
  const target = path.resolve(copyReal, relPath);
  if (!isUnder(target, copyReal) || target === copyReal) {
    throw new Error(`planted file escapes copy: ${relPath}`);
  }
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    validateLink(target, copyReal);
  }
  const targetReal = fs.realpathSync(target);
  if (!isUnder(targetReal, copyReal) || targetReal === copyReal) {
    throw new Error(`planted file resolves outside copy: ${relPath}`);
  }
  fs.writeFileSync(targetReal, text);
};

// Whether a file is in a Python virtual environment in ROOT. The copies hold none.
const inEnvironment = (file: string, root: string): boolean =>
  file !== root &&
  isUnder(file, root) &&
  (path.basename(file) === ".venv" ||
    fs.existsSync(path.join(file, "pyvenv.cfg")) ||
    inEnvironment(path.dirname(file), root));

// TEST's environment, with plain output. A path under ROOT in a variable, as in PWD and npm's, points into the copy
// instead, so that a TEST that writes there leaves the original alone. PATH and others hold a list, which can start with
// an empty or a relative entry, so each absolute path in a value moves. One in a virtual environment stays, so that TEST
// finds the programs of an active one. VP_VERSION goes, because a tool that `vp` started passes it on and Oxlint then
// ignores .oxlintrc.json.
const testEnvironment = (
  environment: Machine["Service"]["environment"],
  root: string,
  copy: string,
  folder: string,
) => {
  const move = (part: string, index: number) => {
    // What follows the colon in a URL such as `http://project/` is no path.
    if (!path.isAbsolute(part) || (index > 0 && part.startsWith("//"))) {
      return part;
    }
    const real = resolved(part);
    const slash = part.endsWith(path.sep) ? path.sep : "";
    return isUnder(real, root) && !inEnvironment(real, root)
      ? path.join(copy, path.relative(root, real), slash)
      : part;
  };
  // No list can hold a path under a ROOT whose own name holds the separator.
  const parts = (value: string) =>
    root.includes(path.delimiter) ? [value] : value.split(path.delimiter);
  const moved = Object.entries(environment).map(
    ([name, value]) =>
      [name, value && parts(value).map(move).join(path.delimiter)] as const,
  );
  const result: Record<string, string | undefined> = {
    ...Object.fromEntries(moved),
    PWD: folder,
    NO_COLOR: "1",
  };
  delete result["FORCE_COLOR"];
  delete result["PYTHON_COLORS"];
  delete result["VP_VERSION"];
  return result;
};

// The limits on one run, and the verdict on a run that the tool stopped because it passed one.
interface Limits {
  readonly seconds: number;
  readonly bytes: number;
}
type Verdict = "TIMED OUT" | "OUT OF MEMORY";
interface Stopped {
  readonly verdict: Verdict;
  readonly reason: string;
}

interface RunResult {
  // The exit status, negative for a signal, or none when the run passed a limit.
  readonly status: Option.Option<number>;
  readonly stopped: Option.Option<Stopped>;
  readonly output: string;
  // What the runner's command wrote to its report, or nothing.
  readonly report: string;
  readonly cpuSeconds: Option.Option<number>;
  // The most memory that a reading found.
  readonly peakBytes: number;
}

interface Mutation {
  readonly relPath: string;
  readonly text: string;
}

// The exit status and output of TEST in a fresh copy cloned from snapshot, optionally mutating one file inside the
// copy. TEST runs in the copy of `folder` and gets the arguments, with FRESH as a path beside the copy that holds
// nothing yet.
const run = (
  snapshot: string,
  cowState: CowState,
  root: string,
  folder: string,
  test: string,
  runner: Runner,
  mutation: Option.Option<Mutation>,
  testArguments: ReadonlyArray<string>,
  copyName: string,
  limits: Limits,
) =>
  Effect.gen(function* () {
    const machine = yield* Machine;
    const scratch = yield* Effect.acquireRelease(
      Effect.try({
        try: () => fs.mkdtempSync(path.join(os.tmpdir(), "plant-")),
        catch: (error) => new PlantError({ message: message(error) }),
      }),
      removeFolder,
    );
    const copy = path.join(scratch, copyName);
    const fresh = path.join(scratch, `${copyName}.fresh`);
    const outputFile = path.join(scratch, "output");
    const report = path.join(scratch, `${copyName}.report`);
    const cwd = path.join(copy, path.relative(root, folder));
    const started = yield* Effect.try({
      try: () => {
        cloneSnapshot(snapshot, copy, cowState);
        if (Option.isSome(mutation)) {
          writePlantedFile(copy, mutation.value.relPath, mutation.value.text);
        }
        const command = [
          ...runner.command({
            copy,
            folder: cwd,
            test: `./${path.relative(folder, test).split(path.sep).join("/")}`,
            report,
          }),
          ...testArguments.map((argument) => argument.replaceAll(FRESH, fresh)),
        ];
        // One file takes both streams, so the output keeps the order TEST wrote it in.
        const fd = fs.openSync(outputFile, "w");
        try {
          return Bun.spawn(command, {
            cwd,
            env: testEnvironment(machine.environment, root, copy, cwd),
            stdin: "inherit",
            stdout: fd,
            stderr: fd,
            // A process group of its own, so that Ctrl-C reaches only the tool and `stop` can end all that TEST started.
            // Windows has no process groups.
            detached: process.platform !== "win32",
          });
        } finally {
          fs.closeSync(fd);
        }
      },
      catch: (error) => new PlantError({ message: message(error) }),
    });
    const stop = Effect.promise(() => {
      try {
        process.kill(-started.pid, "SIGKILL");
      } catch {
        // The group has already ended, or the system has no process groups.
        started.kill("SIGKILL");
      }
      return started.exited;
    });
    let peakBytes = 0;
    const tooLong = Effect.sleep(Duration.seconds(limits.seconds)).pipe(
      Effect.as<Verdict>("TIMED OUT"),
    );
    const tooMuchMemory = Option.match(machine.groupMemory, {
      onNone: () => Effect.never,
      onSome: (memoryOf) =>
        Effect.sync(() => {
          peakBytes = Math.max(peakBytes, memoryOf(started.pid));
          return peakBytes > limits.bytes;
        }).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(BETWEEN_READINGS),
            until: (passed) => passed,
          }),
          Effect.as<Verdict>("OUT OF MEMORY"),
        ),
    });
    const ended = yield* Effect.promise(() => started.exited).pipe(
      Effect.raceFirst(tooLong),
      Effect.raceFirst(tooMuchMemory),
      // Also after a run that ended by itself, because a process it left could answer the next run's test.
      Effect.ensuring(stop),
    );
    const usage = started.resourceUsage();
    const cpuSeconds = Option.map(
      Option.fromNullishOr(usage),
      (used) => (Number(used.cpuTime.user) + Number(used.cpuTime.system)) / 1e6,
    );
    const texts = {
      output: new TextDecoder().decode(fs.readFileSync(outputFile)),
      report: fs.existsSync(report) ? fs.readFileSync(report, "utf8") : "",
    };
    if (typeof ended === "string") {
      return {
        status: Option.none(),
        stopped: Option.some({
          verdict: ended,
          reason:
            ended === "TIMED OUT"
              ? `took more than ${String(limits.seconds)} s`
              : `held more than ${gigabytes(limits.bytes)} of memory`,
        }),
        ...texts,
        cpuSeconds,
        peakBytes,
      } satisfies RunResult;
    }
    const signal = started.signalCode;
    const status =
      signal === null
        ? ended
        : -(typeof signal === "number" ? signal : os.constants.signals[signal]);
    return {
      status: Option.some(status),
      stopped: Option.none(),
      ...texts,
      cpuSeconds,
      peakBytes,
    } satisfies RunResult;
  }).pipe(Effect.scoped);

const isUnder = (file: string, root: string) =>
  file === root ||
  file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The file's path without symlinks. For a file that doesn't exist yet, that is its place in the nearest folder that does.
const resolved = (file: string): string => {
  const absolute = path.resolve(file);
  const parent = path.dirname(absolute);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return parent === absolute
      ? absolute
      : path.join(resolved(parent), path.basename(absolute));
  }
};

// Lets the tool delete what a folder holds. A symlink is left alone, because it can lead out of the folder.
const makeWritable = (folder: string) => {
  fs.chmodSync(folder, 0o700);
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      makeWritable(path.join(folder, entry.name));
    }
  }
};

// Deletes a folder that the tool made, also when TEST left a read-only folder in it. One that can't be deleted is named
// on stderr, and the run goes on.
const removeFolder = (folder: string) =>
  Effect.try({
    try: () => {
      try {
        fs.rmSync(folder, { recursive: true, force: true });
      } catch {
        makeWritable(folder);
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
    catch: (error) => new PlantError({ message: message(error) }),
  }).pipe(
    Effect.catchTag("PlantError", (error) =>
      Effect.flatMap(Stdio, (stdio) =>
        stdio.err(`The tool couldn't delete ${folder}: ${error.message}\n`),
      ),
    ),
  );

// Drops the script's own priority ten steps, so that each TEST it starts inherits it. On Windows that is the
// below-normal priority class.
const lowerPriority = () => {
  try {
    if (process.platform === "win32") {
      os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
    } else {
      os.setPriority(Math.min(19, os.getPriority() + 10));
    }
  } catch {
    // A system that refuses the change runs TEST at the caller's priority.
  }
};

export const main = (argv: ReadonlyArray<string>, program: Program) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const machine = yield* Machine;
    const split = argv.indexOf("--");
    const before = split === -1 ? argv : argv.slice(0, split);
    const testArguments = split === -1 ? [] : argv.slice(split + 1);
    const keepGit = before.includes(KEEP_GIT);
    const flags = before.filter((argument) =>
      argument.startsWith(LINT_CONTROL),
    );
    const rule = flags[0]?.slice(LINT_CONTROL.length);
    const positional = before.filter(
      (argument) => argument !== KEEP_GIT && !argument.startsWith(LINT_CONTROL),
    );
    const leftOut = new Set(
      LEFT_OUT.filter((name) => !(keepGit && name === ".git")),
    );
    if (
      (positional.length !== 3 && positional.length !== 4) ||
      flags.length > 1 ||
      (rule !== undefined && !/^\S+$/.test(rule))
    ) {
      yield* stdio.err(`${usage(program)}\n`);
      return 2;
    }
    const [
      sourceArgument = "",
      testArgument = "",
      plantsFile = "",
      rootArgument,
    ] = positional;
    const source = resolved(sourceArgument);
    const test = resolved(testArgument);
    const root =
      rootArgument === undefined
        ? path.dirname(source)
        : resolved(rootArgument);
    for (const file of [source, test]) {
      if (!isFile(file) || !isUnder(file, root)) {
        yield* stdio.err(`${file} is no file under ${root}\n`);
        return 2;
      }
    }
    const here = resolved(process.cwd());
    const folder = isUnder(here, root) ? here : root;
    const found = runnerOf(test, root);
    if (Option.isNone(found)) {
      yield* stdio.err(
        `${test} imports Vitest, but no node_modules under ${root} holds vite-plus or vitest for it. Give the folder that does as ROOT.\n`,
      );
      return 2;
    }
    const runner = found.value;
    if (keepGit && isFile(path.join(root, ".git"))) {
      yield* stdio.err(
        `${path.join(root, ".git")} is a file, as in a linked worktree, so each copy would share its index and branches. ` +
          "Give a ROOT whose .git is a folder, such as a clone.\n",
      );
      return 2;
    }
    const plants = yield* Effect.result(load(plantsFile));
    if (Result.isFailure(plants)) {
      yield* stdio.err(`${plants.failure.message}\n`);
      return 2;
    }
    const copyName = rule === undefined ? path.basename(root) : "project";
    const resolvedPlants: Array<PlantEntry & { readonly targetFile: string }> =
      [];
    for (const plant of plants.success) {
      if (Option.isNone(plant.file)) {
        resolvedPlants.push({ ...plant, targetFile: source });
        continue;
      }
      const rel = plant.file.value;
      if (isAbsoluteAny(rel)) {
        yield* stdio.err(`${rel} must be a root-relative path under ${root}\n`);
        return 2;
      }
      const candidate = path.resolve(root, rel);
      if (!isUnder(candidate, root) || candidate === root) {
        yield* stdio.err(`${rel} escapes ${root}\n`);
        return 2;
      }
      if (!isFile(candidate)) {
        yield* stdio.err(`${candidate} is no file under ${root}\n`);
        return 2;
      }
      const real = resolved(candidate);
      if (!isUnder(real, root) || real === root) {
        yield* stdio.err(`${rel} resolves outside ${root}\n`);
        return 2;
      }
      resolvedPlants.push({ ...plant, targetFile: real });
    }
    lowerPriority();
    const warning = overload(
      machine.loadAverage(),
      machine.cpuCount(),
      program.whenBusy,
    );
    if (Option.isSome(warning)) {
      yield* stdio.err(`${warning.value}\n`);
    }
    const cowState: CowState = { supported: true };
    return yield* Effect.gen(function* () {
      const snapshotFolder = yield* Effect.acquireRelease(
        Effect.try({
          try: () => fs.mkdtempSync(path.join(os.tmpdir(), "plant-snapshot-")),
          catch: (error) => new PlantError({ message: message(error) }),
        }),
        removeFolder,
      );
      const snapshot = path.join(snapshotFolder, "root");
      const runCopy = (mutation: Option.Option<Mutation>, limits: Limits) =>
        run(
          snapshot,
          cowState,
          root,
          folder,
          test,
          runner,
          mutation,
          testArguments,
          copyName,
          limits,
        );
      // The unchanged copy does what the caller's own test run does, so only a hang stops it.
      const unchangedLimits = {
        seconds: machine.limitSeconds,
        bytes: Number.POSITIVE_INFINITY,
      };
      const originals = new Map<string, string>();
      const targetFiles = unique([
        source,
        ...resolvedPlants.map((plant) => plant.targetFile),
      ]);
      for (const targetFile of targetFiles) {
        const bytes = yield* Effect.try({
          try: () => fs.readFileSync(targetFile),
          catch: (error) => new PlantError({ message: message(error) }),
        });
        const decoded = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          catch: () =>
            new PlantError({ message: `${targetFile} is not UTF-8 text` }),
        });
        originals.set(targetFile, decoded);
      }
      yield* Effect.try({
        try: () => copyTree(root, snapshot, leftOut, root),
        catch: (error) => new PlantError({ message: message(error) }),
      });
      const missing = [folder, test, ...targetFiles].find(
        (file) =>
          !fs.existsSync(path.join(snapshot, path.relative(root, file))),
      );
      if (missing !== undefined) {
        yield* stdio.err(
          `${missing} is in a folder that the copies leave out: .git, __pycache__ or a Python virtual environment\n`,
        );
        return 2;
      }
      const began = performance.now();
      const unchanged = yield* Effect.result(
        runCopy(Option.none(), unchangedLimits),
      );
      const wall = (performance.now() - began) / 1000;
      if (Result.isFailure(unchanged)) {
        yield* stdio.err(
          `no copy of ${root} could run with ${source}: ${unchanged.failure.message}\n`,
        );
        return 2;
      }
      const result = unchanged.success;
      const baseline = runner.read(result, result);
      if (baseline.empty) {
        yield* stdio.err(
          "No tests ran: check the filter, skipped tests, and whether the code exits when it is imported.\n",
        );
        return 2;
      }
      if (!baseline.passed) {
        yield* stdio.err(
          `the unchanged copy fails, so a failing plant would prove nothing. Its run ${ending(result, runner)}\n`,
        );
        return 2;
      }
      if (result.output.trim() === "" && rule === undefined) {
        yield* stdio.err(
          `${test} printed nothing for the unchanged copy. That is fine if it prints only what fails. ` +
            "But a file whose tests nothing starts is silent too, such as a pytest file or a unittest file without unittest.main(). Then no plant can be caught.\n",
        );
      }
      const plantLimits = {
        seconds: Math.min(
          machine.limitSeconds,
          Math.ceil(Math.max(machine.floorSeconds, wall * TIMES_LONGER)),
        ),
        bytes: Math.max(
          machine.floorBytes,
          result.peakBytes * TIMES_MORE_MEMORY,
        ),
      };
      // The unchanged copy passed, so a failed test that it names is only text that a passing test printed.
      const printed = new Set(baseline.failed);
      const newlyFailed = ({ failed }: Results) =>
        failed.filter((name) => !printed.has(name));
      const scored = resolvedPlants.filter((plant) => plant.label !== rule);
      // A linter's run has to end by itself, because its exit status says whether it worked.
      const stoppedCanBeCaught = rule === undefined;
      const relativeTarget = (file: string) =>
        path.relative(folder, file).split(path.sep).join("/");
      if (rule !== undefined) {
        const control = resolvedPlants.find((plant) => plant.label === rule);
        const controlOriginal =
          control !== undefined ? originals.get(control.targetFile) : undefined;
        if (
          !control ||
          controlOriginal === undefined ||
          scored.length === 0 ||
          scored.length + 1 !== resolvedPlants.length ||
          !applies(controlOriginal, control.old, control.replacement)
        ) {
          yield* stdio.err(
            `Provide one applicable lint control labelled ${rule} and at least one other plant.\n`,
          );
          return 2;
        }
        const controlTarget = relativeTarget(control.targetFile);
        const diagnostic = `FAIL  ${rule}  ${controlTarget}`;
        const probe = yield* Effect.result(
          runCopy(
            Option.some({
              relPath: path.relative(root, control.targetFile),
              text: controlOriginal.replace(
                control.old,
                () => control.replacement,
              ),
            }),
            plantLimits,
          ),
        );
        if (
          Result.isFailure(probe) ||
          !Option.contains(probe.success.status, 1) ||
          !splitLines(probe.success.output).includes(diagnostic) ||
          splitLines(result.output).includes(diagnostic)
        ) {
          const detail = Result.isFailure(probe)
            ? probe.failure.message
            : Option.match(probe.success.stopped, {
                onNone: () =>
                  splitLines(probe.success.output).slice(-TAIL).join("\n"),
                onSome: ({ reason }) => `The checker ${reason}.`,
              });
          yield* stdio.err(
            `Lint control failed: expected exit 1 and a new "${diagnostic}". Check ignored paths and the checker.\n${detail}\n`,
          );
          return 2;
        }
        yield* stdio.err(
          `Verified lint control: ${rule} on ${controlTarget}.\n`,
        );
      }
      const applying = scored.filter((plant) =>
        applies(
          originals.get(plant.targetFile) ?? "",
          plant.old,
          plant.replacement,
        ),
      ).length;
      yield* stdio.err(
        `${estimate(wall, result.cpuSeconds, applying, scored.length)}\n`,
      );
      if (Option.isNone(machine.groupMemory)) {
        yield* stdio.err(
          `The tool can't read a run's memory on this system, so only the limit of ${String(plantLimits.seconds)} s stops a planted endless loop.\n`,
        );
      }
      let caught = 0;
      for (const plant of scored) {
        const { label, old, replacement, targetFile } = plant;
        const original = originals.get(targetFile) ?? "";
        if (!applies(original, old, replacement)) {
          yield* stdio.out(
            `NOT APPLIED ${label}: the text to replace occurs ${String(count(original, old))} times` +
              (old === replacement ? " and the plant changes nothing" : "") +
              "\n",
          );
          continue;
        }
        const planted = yield* Effect.result(
          runCopy(
            Option.some({
              relPath: path.relative(root, targetFile),
              text: original.replace(old, () => replacement),
            }),
            plantLimits,
          ),
        );
        if (Result.isFailure(planted)) {
          yield* stdio.out(
            `CRASHED ${label}: no failed test was named, the run ended with: ${planted.failure.message}\n`,
          );
          continue;
        }
        const { status, stopped, output } = planted.success;
        let results = runner.read(planted.success, result);
        if (Option.isSome(stopped)) {
          const { verdict, reason } = stopped.value;
          const names = stoppedCanBeCaught ? newlyFailed(results) : [];
          caught += names.length > 0 ? 1 : 0;
          yield* stdio.out(
            names.length > 0
              ? `${caughtLine(label, names)}, and the run was stopped because it ${reason}\n`
              : `${verdict} ${label}: the run ${reason}${stoppedCanBeCaught ? " and no test had failed" : ""}, so it doesn't count as caught\n`,
          );
        } else if (results.passed && results.finished) {
          yield* stdio.out(`MISSED ${label}\n`);
        } else {
          if (rule !== undefined) {
            const target = relativeTarget(targetFile);
            const diagnostics = splitLines(output).filter((line) => {
              const match = /^FAIL  (\S+)  (.+)$/.exec(line);
              return match?.[2] === target;
            });
            if (!Option.contains(status, 1) || !diagnostics.length) {
              const last = splitLines(output.trim()).at(-1) || "no output";
              yield* stdio.out(
                `CRASHED ${label}: expected exit 1 and a diagnostic on ${target}, got exit ${String(Option.getOrElse(status, () => "none"))}: ${last}\n`,
              );
              continue;
            }
            results = {
              ...runner.read(
                { ...planted.success, output: diagnostics.join("\n") },
                result,
              ),
              finished: results.finished,
            };
          }
          const line = outcome(label, runner, results, newlyFailed(results));
          caught += line.startsWith("CAUGHT ") ? 1 : 0;
          yield* stdio.out(`${line}\n`);
        }
      }
      if (caught > 0) {
        // Runs share what is outside their copies, so a failed test can make the next one fail too.
        const again = yield* runCopy(Option.none(), unchangedLimits);
        const { passed, empty } = runner.read(again, result);
        if (!passed || empty) {
          yield* stdio.err(
            "the unchanged copy passed before the first plant and fails after the last, so a CAUGHT line can be wrong. " +
              "A failed test left something outside its copy, such as a row in a database or a running server, or a test doesn't always pass. " +
              `The last run ${ending(again, runner)}\n`,
          );
          return 2;
        }
      }
      yield* stdio.out(
        `${String(caught)} of ${String(scored.length)} plants caught\n`,
      );
      return caught === scored.length ? 0 : 1;
    }).pipe(
      Effect.scoped,
      Effect.catchTag("PlantError", (error) =>
        stdio
          .err(
            `no copy of ${root} could run with ${source}: ${error.message}\n`,
          )
          .pipe(Effect.as(2)),
      ),
    );
  });

// Runs the engine on this process's arguments as `program`, and exits with its status.
export const runProgram = (program: Program) => {
  runScript(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- this is the program's entry point
    main(process.argv.slice(2), program).pipe(Effect.provide(Machine.layer)),
  );
};

if (import.meta.main) {
  runProgram({
    command: "planted-errors",
    whenBusy: "Wait for the other work, or run this on another machine.",
  });
}

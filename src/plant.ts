#!/usr/bin/env -S bun --no-env-file
import { dlopen } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schedule,
  Schema,
} from "effect";
import type { Unreadable } from "./blood.ts";
import {
  bloodManifest,
  errorsInBlood,
  isBlood,
  markedSources,
  marksIn,
} from "./blood.ts";
import type { Code } from "./diff.ts";
import type { GroupMemory } from "./memory.ts";
import {
  MOST_TESTS,
  contentOf,
  readDiff,
  reasonToSkip,
  repositoryOf,
  testFinder,
} from "./diff.ts";
import {
  isFile,
  isUnder,
  message,
  PlantError,
  resolved,
  slashes,
} from "./files.ts";
import type { Generated } from "./generate.ts";
import {
  errorsIn,
  inPickingOrder,
  KINDS,
  pick,
  plantedText,
} from "./generate.ts";
import { groupMemory } from "./memory.ts";
import type { Sandbox } from "./sandbox.ts";
import {
  NO_SANDBOX,
  openSandbox,
  prepare,
  unprotected,
  withHandles,
} from "./sandbox.ts";
import { runScript, splitLines, Stdio } from "./stdio.ts";
import type { ManagedFolder } from "./temporary.ts";
import {
  cleanTemporaryFolders,
  createTemporaryFolder,
  removeTemporaryFolder,
} from "./temporary.ts";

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

Usage: ${command} [OPTION...] SOURCE TEST PLANTS_JSON [ROOT] [-- TEST_ARGUMENT...]
       ${command} [OPTION...] --diff A...B [--limit=N] [--seconds=N] [--results=FILE] [--test=FILE...] [ROOT] [-- TEST_ARGUMENT...]

Options, all before \`--\`:
  --diff A...B       Choose the errors: plant them in the JavaScript, TypeScript and Blood lines that the diff changes.
  --limit=N          Plant at most N errors of the diff. The default is ${String(DEFAULT_LIMIT)}.
  --seconds=N        Stop planting errors of the diff after N seconds, also in the middle of a run, and leave out each test
                     file that takes more than a quarter of them. The errors come in the order in which they were picked.
  --results=FILE     Write what became of each error of the diff to FILE as JSON.
  --test=FILE        Use this test file for every file of the diff. Give it again for more files.
  --python=PROGRAM   Run a .py TEST with this interpreter. The default is ROOT/.venv's, or else python3 on your PATH.
  --network          Let the runs use the network.
  --no-sandbox       Run without a sandbox. An error can then change your files and reach your other programs.
  --keep-git         Keep .git in the copies.
  --lint-control=RULE  Check first that a linter TEST sees a known violation.

THE SANDBOX. Each run, the unchanged copy's included, can write only to its own copy, and it gets an empty HOME and
temporary folder, and nothing on standard input. On Linux, bwrap gives it a network, processes and a /run of its own too
and cuts off sockets elsewhere, so it reaches neither the internet nor a program of yours, such as Docker or an SSH agent.
It can use Unix sockets of its own only with bwrap 0.11 or later and without --network. On macOS, sandbox-exec denies the
network, signals to other programs, changes to your settings, and starting a job of launchd's or an app. A test there that
opens a port, on localhost too, needs --network, because macOS has no separate network to give it. Your files stay readable
on both. Without a working sandbox, as on Windows, the tool stops, and only --no-sandbox runs the tests.

ERRORS FROM A DIFF. A...B is a range as \`git diff\` takes it: what B changed since it left A. A..B compares the two ends, so
it also holds the lines that only A changed since. The changed files must be as they are in B. A alone compares A with your
files, which leaves out files that Git doesn't track. ROOT defaults to the repository. The tool
flips comparisons, \`&&\` and \`||\`, arithmetic and booleans, negates conditions, adds 1 to numbers, and drops returned
values, thrown errors, fallbacks after \`??\`, loops, calls and assignments. It skips tests, generated files, types, console
calls and errors that compile to the same code. It picks one error per changed line before it gives a line a second one, in
an order that the lines' text decides, so a second run plants the same ones.
In Blood code, it flips \`==\` and \`!=\`, swaps \`&&\` and \`||\`, drops a \`!\` and negates the condition of an \`if\`. Blood picks the
tests itself: those beside each changed file, and those of its callers one step away. A test that fails without an error is
left out. The packages that the code needs have to be fetched already, as with \`blood pkg fetch\`.
Without --test, it uses up to ${String(MOST_TESTS)} test files for each changed file: those that import it, also through other files, or
that hold its name in quotes. Test files in the diff come first, then those with the same name, then the nearest. An error
runs against them one by one until a test fails.
It prints one line for each error that no test caught, as FILE:LINE, and one score. The line starts with:
  MISSED         A test ran the line and all tests passed. The tests have a gap, unless the error leaves the code's
                 meaning as it was. The tool can't tell those apart, so read the line. They count as not caught.
  NOT REACHED    No test ran the line.
  CRASHED, TIMED OUT, OUT OF MEMORY   As below.
  CAUGHT         Tests failed, but not at an assertion, for example because the sandbox refused a write. It counts as
                 caught. An error that an assertion caught has no line.
A test that compares a file's text or checksum catches every error there. Name another one with --test.
A test file that fails or takes too long on the unchanged copy is left out and named on stderr, unless you named it with
--test. An error that the other tests don't catch is then UNCLEAR, because the one left out might catch it. It counts as not
caught.
RESULTS AS DATA. The file of --results holds {"possible": N, "files": {...}, "errors": [...]}, with the errors in the order
in which the tool picked them. Each has its file, line, kind (${KINDS.join(", ")}), says, tests and
outcome: caught, not-asserted, missed, not-reached, unclear, broken, or not-tried when the time was up.
\`files\` says which code was tested. It holds the path from ROOT of each JavaScript, TypeScript and Blood file that the diff
changes and doesn't delete, with the ID that Git gives to the content that was tested. The results hold for a commit as long as
\`git rev-parse COMMIT:FILE\` prints that ID for each of its changed files, also after a rebase. A file that isn't in \`files\`
wasn't tested. When one of these files changes before the first run, the tool reads the diff again.
The score never covers a deleted line. On stderr, the tool names the places where the diff only deletes code, the files that
it can't read, and those that Git takes for binary.

ERRORS OF YOUR OWN. PLANTS_JSON holds a list of [label, old, new] or [label, old, new, file]: each plant replaces the one
place where \`old\` occurs in SOURCE (or in \`file\`, a path relative to ROOT) with \`new\`. To name the test that has to
catch it, write {"test": "its name"} or {"test": "its name", "file": "its path"} in place of \`file\`. The plant then counts
only when that test fails, and the tool prints CAUGHT BY ANOTHER TEST when only others do.
With ROOT, a relative SOURCE or TEST starts in ROOT. ROOT is snapshotted once and cloned into an
isolated copy for each run (using copy-on-write where supported, falling back to a full copy); it must hold SOURCE,
TEST, every planted \`file\` and every file TEST reads, and defaults to SOURCE's folder. Symlinks that escape ROOT or the
copy are rejected. Each copy leaves out every \`__pycache__\`, \`.git\` and Python virtual environment in ROOT, so a TEST
that runs git in its copy fails there. With --keep-git the copies keep \`.git\`; a ROOT whose \`.git\` is a file, as in a
linked worktree, then stops the run, because its copies would share the original's index and branches.
TEST runs in the copy of the folder you are in, or of ROOT when you are outside it, so it finds the same bunfig.toml,
.env and relative paths as your own runs. A \`.py\` file runs as with \`python3 -I -B -u TEST\`, through a small file that
reports what unittest finds, so a unittest file has to call \`unittest.main()\` itself. A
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
passed. A CAUGHT line names the tests that failed, each with the type of its error, as in \`doubles [AssertionError]\`, where
the runner tells it. "but not at an assertion" means that every one of them stopped at another error, such as a TypeError
of the planted code or a time limit, so no check of the tests noticed the plant.
For \`bun test\`, those are its \`(fail) name\` lines, without the one it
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

const BUN_FAILED = /^\(fail\) (.+?)(?: \[\d+(?:\.\d+)?m?s\])?$/; // bun test's line for a failed test
const BUN_ENDED = /^\((?:pass|skip|todo)\) /; // and for any other test
const BUN_TIMED_OUT = /^\s*\^ this test timed out/; // the line after that of a test that took too long
const BUN_ERROR = /^(?:error|\w*Error)(?::|$)/;
const BUN_HOOK = /(?:^| > )\(unnamed\)$/; // the name on that line when a beforeAll or afterAll hook failed
const BUN_PASSED = /^ *(\d+) pass\r?$/gm; // bun test's count of passed tests
// bun test's count of failed tests, when there are any. With --bail it prints the second form alone.
const BUN_COUNTED = /^(?: *[1-9]\d* fail|Bailed out after \d+ failures?)\r?$/m;
const BUN_RAN = /^Ran \d+ tests? across /m; // bun test's last line, missing when the code ended the run early
const BUN_UNMATCHED = /^error: regex .* matched 0 tests\. Searched /m;
// A failed check of a TEST that prints its own lines, such as "FAIL  totals match  expected 3, got 4"
const FAILED_CHECK = /^FAIL {2}(\S.*?)(?: {2}|$)/gm;

// A failed test, with the type of what it threw, or "" when the run doesn't say.
interface Failure {
  readonly name: string;
  readonly error: string;
  // Whether an assertion failed, and not the code or the test itself. Undefined when the run doesn't say.
  readonly asserted: boolean | undefined;
}

// What a run says about its tests.
interface Results {
  readonly passed: boolean;
  readonly failed: ReadonlyArray<Failure>;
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
    // The unchanged copy's own run, once there is one.
    readonly unchanged: Option.Option<RunResult>;
  }) => ReadonlyArray<string>;
  // The folder that TEST runs in, where that isn't the one you are in.
  readonly folder?: string;
  // Variables for the run. `store` is a folder for what a compiler keeps. The unchanged copy's run fills it, and each later
  // run gets a copy of it.
  readonly variables?: (store: string) => Readonly<Record<string, string>>;
  // `unchanged` is the unchanged copy's own run.
  readonly read: (run: RunResult, unchanged: RunResult) => Results;
  // What a person reads when the unchanged copy fails, for a runner whose output is written for programs.
  readonly explain?: (run: RunResult) => string;
}

const unique = (names: ReadonlyArray<string>) => [...new Set(names)];

// One failure for each test. A test can fail more than once, as with subtests, and an assertion says the most.
const distinct = (failures: ReadonlyArray<Failure>) => {
  const byName = new Map<string, Failure>();
  for (const failure of failures) {
    const known = byName.get(failure.name);
    if (!known || (failure.asserted && !known.asserted)) {
      byName.set(failure.name, failure);
    }
  }
  return [...byName.values()];
};

const lastLine = (output: string) =>
  (splitLines(output.trim()).at(-1) ?? "no output").trim();

// The error that bun test printed for a failed test, from the lines before that test's own line. The code under test can
// print there too, so the error is the line after the last mark that Bun puts under the code that threw.
const bunError = (lines: ReadonlyArray<string>): Omit<Failure, "name"> => {
  const mark = lines.findLastIndex((line) => /^\s*\^$/.test(line));
  const at =
    mark === -1
      ? lines.findLastIndex((line) => BUN_ERROR.test(line))
      : mark + 1;
  const [, type, text = ""] =
    /^([\w$]+)(?:: (.*))?$/.exec(lines[at] ?? "") ?? [];
  if (type === undefined) {
    return { error: "", asserted: undefined };
  }
  const rest = lines.slice(at + 1);
  const compares =
    rest.some((line) => /^(?:- )?Expected\b/.test(line)) &&
    rest.some((line) => /^(?:\+ )?Received\b/.test(line));
  if (type === "error" && !text.startsWith("expect(") && !compares) {
    return { error: "Error", asserted: false };
  }
  return type === "error" || type === "AssertionError"
    ? { error: "AssertionError", asserted: true }
    : { error: type, asserted: type === "UnreachableError" };
};

const bunFailures = (output: string) => {
  const lines = output.split(/\r?\n/);
  const failures: Array<Failure> = [];
  let start = 0;
  for (const [index, line] of lines.entries()) {
    const name = BUN_FAILED.exec(line)?.[1];
    if (name === undefined && !BUN_ENDED.test(line)) continue;
    if (name !== undefined && !BUN_HOOK.test(name)) {
      failures.push({
        name,
        ...(BUN_TIMED_OUT.test(lines[index + 1] ?? "")
          ? { error: "timeout", asserted: false }
          : bunError(lines.slice(start, index))),
      });
    }
    start = index + 1;
  }
  return distinct(failures);
};

// The failed tests that a program of its own names: its own lines, and those of a bun test that it ran.
const printedFailures = (output: string) =>
  distinct([
    ...(BUN_COUNTED.test(output) ? bunFailures(output) : []),
    ...[...output.matchAll(FAILED_CHECK)].map(([, name = ""]) => ({
      name,
      error: "",
      asserted: undefined,
    })),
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

def cause(test, details):
    kind = details[-1][0] if details and isinstance(details[-1], tuple) and details[-1] else None
    if not isinstance(kind, type):
        return ["", None]
    return [kind.__name__, issubclass(kind, getattr(test, "failureException", None) or AssertionError)]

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
                tell(False, failed=[describe(test) + cause(test, details)])
        def passed(test, *details):
            nonlocal bad
            bad = True
            tell(False, failed=[describe(test) + ["unexpected success", True]])
        notes = {"startTest": started, "addUnexpectedSuccess": passed, "addSubTest": failed, "addFailure": failed, "addError": failed}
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
const UnittestFailure = Schema.Tuple([
  ...UnittestTest.elements,
  Schema.String,
  Schema.NullOr(Schema.Boolean),
]);
const unittestLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      passed: Schema.Boolean,
      started: Schema.Array(UnittestTest),
      failed: Schema.Array(UnittestFailure),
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
const nameParts = ([type, id]: readonly [string, string, ...unknown[]]) => {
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
const kindOf = (test: readonly [string, string, ...unknown[]]) =>
  `${test[0]} ${nameParts(test).before}`;
// How unittest reports a fixture that fails, such as "setUpClass (test_value.Value)". It is no test of its own.
const FIXTURE = /^(?:setUp|tearDown)(?:Class|Module) \(/;

// A Python file, which runs its own unittest tests or prints its own lines. The report says which, because a file can
// import unittest for its mocks alone.
const python = (program: string): Runner => ({
  name: "Python",
  command: ({ test, report }) => {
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
      .map((test) => ({
        name: nameParts(test).name,
        error: test[2],
        asserted: test[3] ?? undefined,
      }));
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
      failed: before.length > 0 ? distinct(failed) : printedFailures(output),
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
});

// What a path or a program's name leads to, or none.
const programAt = (name: string, root: string) => {
  if (!/[\\/]/.test(name)) {
    return Option.fromNullOr(Bun.which(name));
  }
  const file = path.resolve(root, name);
  return isFile(file) ? Option.some(file) : Option.none();
};

// The interpreter for a Python TEST: the named one, ROOT's own virtual environment, or the one on PATH. What PATH holds
// can be a stand-in, such as that of mise or pyenv, which looks for its settings in HOME. A sandbox has another HOME, so
// that one says where the real interpreter is.
const pythonFor = (named: Option.Option<string>, root: string) => {
  if (Option.isSome(named)) {
    return Option.match(programAt(named.value, root), {
      onNone: () => {
        throw new Error(`--python: there is no program ${named.value}`);
      },
      onSome: python,
    });
  }
  const windows = process.platform === "win32";
  const own = path.join(
    root,
    windows ? ".venv/Scripts/python.exe" : ".venv/bin/python",
  );
  if (isFile(own)) {
    return python(own);
  }
  const [first, second] = windows
    ? ["python", "python3"]
    : ["python3", "python"];
  const program = Bun.which(first) ?? Bun.which(second);
  if (program === null) {
    throw new Error("no python3 or python on PATH runs the test");
  }
  const real = Bun.spawnSync(
    [program, "-I", "-c", "import sys; print(sys.executable)"],
    { stderr: "ignore" },
  )
    .stdout.toString()
    .trim();
  return python(isFile(real) ? real : program);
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
            Schema.Struct({
              stop: Schema.String,
              detail: Schema.String,
              stderr: Schema.String,
            }),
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
const BLOOD_PASSED = "Complete";
// Blood's refusals when nothing is wrong but no test was picked. Any other one is an error, such as a syntax error.
const BLOOD_UNPICKED = new Set(["no matching tests", "unknown test target"]);
// Blood's own words for a failed `assert`, compiled and in its virtual machine.
const BLOOD_ASSERTED = /^(?:blood failure: assert failed|assertion_failed)/;
const bloodError = ({
  stop,
  detail,
}: {
  readonly stop: string;
  readonly detail: string;
}): Omit<Failure, "name"> =>
  BLOOD_ASSERTED.test(detail)
    ? { error: "assertion", asserted: true }
    : {
        error:
          stop === "Failed"
            ? (/^(?:blood \w+: )?(.*?)(?: in \S+ at \S+)?$/m.exec(
                detail,
              )?.[1] ?? "")
            : stop.toLowerCase(),
        asserted: false,
      };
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
        ? [
            {
              name,
              why: observation.detail || observation.stop,
              ...bloodError(observation),
            },
          ]
        : [],
    ),
    passed: found.choices.flatMap(({ name, observation }) =>
      observation?.stop === BLOOD_PASSED
        ? [{ name, printed: observation.stderr }]
        : [],
    ),
    // The tests that ran and did not pass.
    unusable: found.choices.flatMap(({ name, observation }) =>
      observation === null || observation.stop === BLOOD_PASSED ? [] : [name],
    ),
    refused: found.refusals,
  }));
};

// The tests that passed in a run.
const bloodPassed = (run: RunResult) =>
  Option.match(bloodReport(run), {
    onNone: () => [],
    onSome: ({ passed }) => passed,
  });

// Where Blood keeps the packages that it fetched for the user. The sandbox has another HOME.
const bloodPackages = (environment: Machine["Service"]["environment"]) => {
  const home = environment["HOME"] ?? environment["USERPROFILE"] ?? "";
  const cache = environment["XDG_CACHE_HOME"] ?? path.join(home, ".cache");
  return environment["BLOOD_PKG_CACHE"] ?? path.resolve(cache, "blood/v1/pkgs");
};

// Blood files, run by the user's own Blood in `folder`. With `sources`, TEST is only the file that describes their
// package, and Blood picks the tests that stand beside each source or call it.
const bloodFor = (
  folder: string,
  packages: string,
  sources: ReadonlyArray<string> = [],
  options: ReadonlyArray<string> = [],
  // The tests to run, in place of all those that passed on the unchanged copy.
  chosen: ReadonlyArray<string> = [],
): Runner => ({
  name: "Blood",
  folder,
  variables: (store) => ({
    BLOOD_DB: path.join(store, "db"),
    // The compiled objects. Without them each run would compile them all again.
    BLOOD_CACHE_DIR: path.join(store, "cache"),
    BLOOD_PKG_CACHE: packages,
  }),
  command: ({ test, unchanged }) => {
    const program = Bun.which("blood");
    if (program === null) {
      throw new Error("no blood on PATH runs the test");
    }
    if (sources.length === 0) return [program, "--json", "test", test];
    // Picking the tests takes most of the time, so only the first run does it.
    const names = chosen[0]
      ? chosen
      : Option.match(unchanged, {
          onNone: () => [],
          onSome: (run) => bloodPassed(run).map(({ name }) => name),
        });
    return [
      program,
      "--json",
      "test",
      ...options,
      ...(names[0] ? names : sources),
    ];
  },
  read: (run, unchanged) =>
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
        // Where Blood picked the tests, those that don't pass on the unchanged copy are left out, and the others can still catch.
        passed:
          Option.contains(run.status, 0) ||
          (run === unchanged &&
            sources.length > 0 &&
            bloodPassed(run).length > 0),
        failed: distinct(failed),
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
});

// The reporter that Vitest loads beside its own. It adds a line to the report when a test of TEST ends and one when the
// run ends, so that a run that the tool stops has still named the tests that failed before. Vitest takes TEST as a part
// of a path, so it can run other files too. The native realpath writes out a short Windows name such as RUNNER~1.
// It also removes VP_VERSION, which `vp` sets and which makes Oxlint ignore .oxlintrc.json, before a test starts.
const vitestReporter = (test: string, report: string) => `
import { appendFileSync, realpathSync } from "node:fs";
delete process.env.VP_VERSION;
const test = realpathSync.native(${JSON.stringify(test)});
const write = (state, text, error = "") =>
  appendFileSync(${JSON.stringify(report)}, JSON.stringify([state, text.replace(/\\s+/g, " ").trim(), error]) + "\\n");
export default class {
  onTestCaseResult(testCase) {
    if (realpathSync.native(testCase.module.moduleId) !== test) return;
    const { state, errors } = testCase.result();
    write(state, testCase.fullName, String(errors?.[0]?.name ?? ""));
  }
  onTestRunEnd(modules, unhandled) {
    const suites = modules.flatMap((module) => [module, ...module.children.allSuites()]);
    write("end", [...suites.flatMap((suite) => suite.errors()), ...unhandled][0]?.message ?? "");
  }
}
`;
const reportLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Tuple([Schema.String, Schema.String, Schema.String]),
  ),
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
      failed: distinct(
        lines
          .filter(([state]) => state === "failed")
          .map(([, name, error]) => ({
            name,
            error,
            asserted: error === "" ? undefined : error === "AssertionError",
          })),
      ),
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
const runnerOf = (
  test: string,
  root: string,
  interpreter: Option.Option<string>,
): Option.Option<Runner> => {
  if (test.endsWith(".py")) {
    return Option.some(pythonFor(interpreter, root));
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
const NAMED = 3; // names that a line shows, such as failed tests
const KEEP_GIT = "--keep-git"; // before `--`, keeps .git in each copy
const NETWORK = "--network";
const LINT_CONTROL = "--lint-control";
const PYTHON = "--python";
const DIFF = "--diff";
const LIMIT = "--limit";
const SECONDS = "--seconds";
const RESULTS = "--results";
const TESTS = "--test"; // the one option that can come more than once
const SWITCHES = new Set([KEEP_GIT, NETWORK, NO_SANDBOX]);
const OPTIONS = new Set([
  LINT_CONTROL,
  PYTHON,
  DIFF,
  LIMIT,
  SECONDS,
  RESULTS,
  TESTS,
]);
const SHARE_OF_ONE_TEST = 4; // of the time that --seconds gives
const SHARE_OF_BLOOD = 1.5; // its first run compiles the package, and the later ones are several times as fast
const DEFAULT_LIMIT = 30; // errors that --diff plants
// What each copy leaves out, beside each folder with a pyvenv.cfg. A virtual environment links to a Python outside ROOT,
// also when .venv is a link itself, and bytecode in __pycache__ could hide a plant.
const LEFT_OUT = [".git", ".venv", "__pycache__"];

// How much more than the unchanged copy a plant's run may use before the tool stops it.
const TIMES_LONGER = 20;
const TIMES_MORE_MEMORY = 4;
const BETWEEN_READINGS = Duration.millis(200);

// What the script reads from the machine, so a test can stand in for a busy machine or a short limit.
export class Machine extends Context.Service<
  Machine,
  {
    readonly loadAverage: () => Option.Option<number>;
    readonly cpuCount: () => number;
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
      cpuCount: () => os.availableParallelism(),
      groupMemory: groupMemory(),
      limitSeconds: 1800,
      floorSeconds: 120,
      floorBytes: 2e9,
      environment: { ...process.env },
    }),
  );
}

const fixed1 = (x: number) => x.toFixed(1);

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

// A warning when the 1-minute load is above the number of CPUs, or none, also when the load cannot be read.
const overload = (
  load: Option.Option<number>,
  cpus: number,
  whenBusy: string,
) =>
  Option.map(
    Option.filter(load, (value) => value > cpus),
    (value) =>
      `The 1-minute load is ${fixed1(value)} on ${String(cpus)} CPUs, so each plant runs slowly and slows the other work here. ${whenBusy}`,
  );

const count = (text: string, part: string) =>
  part === "" ? text.length + 1 : text.split(part).length - 1;

const applies = (original: string, old: string, replacement: string) =>
  count(original, old) === 1 && old !== replacement;

// Whether each of these tests stopped at an error of the code or its own, such as a TypeError or a time limit. A test that
// doesn't say why it failed is given the benefit of the doubt.
const missedAssertions = (failures: ReadonlyArray<Failure>) =>
  failures.length > 0 && failures.every(({ asserted }) => asserted === false);

// Whether a test has this name, alone or after the names of the groups that it is in.
const isCalled = (name: string, wanted: string) =>
  name === wanted ||
  name.endsWith(` > ${wanted}`) ||
  name.endsWith(`.${wanted}`);

const some = (names: ReadonlyArray<string>) =>
  names.slice(0, NAMED).join(", ") +
  (names.length > NAMED ? ` and ${String(names.length - NAMED)} more` : "");

// The line for a run with failed tests, and whether it counts as caught. A plant that names the test it is aimed at
// counts only when that test failed.
const caught = (
  { label, aim }: Pick<PlantEntry, "label" | "aim">,
  failures: ReadonlyArray<Failure>,
  ending = "",
) => {
  const aimed = Option.match(aim, {
    onNone: () => failures,
    onSome: (wanted) => failures.filter(({ name }) => isCalled(name, wanted)),
  });
  const first = [
    ...aimed,
    ...failures.filter((failure) => !aimed.includes(failure)),
  ];
  const names = first.map(({ name, error }) =>
    error === "" ? name : `${name} [${error}]`,
  );
  const failed = `${label}: ${some(names)} failed`;
  if (aimed.length === 0) {
    return {
      counts: false,
      unasserted: false,
      line: `CAUGHT BY ANOTHER TEST ${failed}, but not "${Option.getOrElse(aim, () => "")}"${ending}`,
    };
  }
  const unasserted = missedAssertions(aimed);
  return {
    counts: true,
    unasserted,
    line: `CAUGHT ${failed}${unasserted ? ", but not at an assertion" : ""}${ending}`,
  };
};

// Why a failed run is no catch, when it names no failed test or ended early.
const crashReason = (runner: Runner, { finished, last }: Results) =>
  `${finished ? "no failed test was named" : `${runner.name} ended early`}, the run ended with: ${last}`;

export interface PlantEntry {
  readonly label: string;
  readonly old: string;
  readonly replacement: string;
  readonly file: Option.Option<string>;
  // The test that has to catch it.
  readonly aim: Option.Option<string>;
}

const PlantTuple = Schema.Union([
  Schema.Tuple([Schema.String, Schema.String, Schema.String]),
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Struct({
        file: Schema.optionalKey(Schema.String),
        test: Schema.optionalKey(Schema.String),
      }),
    ]),
  ]),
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
            message: `${file} must hold a list of at least one [label, old, new] or [label, old, new, file], each of strings, where { "file": ..., "test": ... } can take the place of file`,
          }),
      ),
    );
    return decoded.map(([label, old, replacement, last]): PlantEntry => {
      const { file, test } =
        typeof last === "string" ? { file: last } : (last ?? {});
      return {
        label,
        old,
        replacement,
        file: Option.fromUndefinedOr(file),
        aim: Option.fromUndefinedOr(test),
      };
    });
  });

const isAbsoluteAny = (file: string) =>
  file.length === 0 || path.isAbsolute(file) || path.win32.isAbsolute(file);

const validateLink = (linkPath: string, realRoot: string) => {
  const linkTarget = fs.readlinkSync(linkPath);
  const logicalTarget = path.resolve(path.dirname(linkPath), linkTarget);
  if (
    isAbsoluteAny(linkTarget) ||
    !isUnder(logicalTarget, realRoot) ||
    (fs.existsSync(linkPath) && !isUnder(fs.realpathSync(linkPath), realRoot))
  ) {
    throw new Error(`escaping symlink ${linkPath} -> ${linkTarget}`);
  }
  return linkTarget;
};

// Copies one directory entry, leaving out names in leftOut and virtual environments, rejecting escaping symlinks and
// special files, and returning a subdirectory pair when the entry should be walked.
const copyEntry = (
  from: string,
  to: string,
  entry: fs.Dirent,
  leftOut: ReadonlySet<string>,
  realRoot: string,
): readonly [string, string] | undefined => {
  const source = path.join(from, entry.name);
  if (
    leftOut.has(entry.name) ||
    (entry.isDirectory() && fs.existsSync(path.join(source, "pyvenv.cfg")))
  ) {
    return undefined;
  }
  const target = path.join(to, entry.name);
  if (entry.isSymbolicLink()) {
    const linkTarget = validateLink(source, realRoot);
    fs.symlinkSync(linkTarget, target);
    return undefined;
  }
  if (entry.isDirectory()) {
    return [source, target];
  }
  if (entry.isFile()) {
    // This makes a full copy where the file system can't clone.
    fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE);
    return undefined;
  }
  throw new Error(
    `\`${source}\` is a ${entry.isFIFO() ? "named pipe" : "special file"}`,
  );
};

// Folders in node_modules that hold packages although their name starts with a dot. The other ones hold caches, and
// programs rewrite those in place.
const PACKAGE_STORES = new Set([".bun", ".pnpm"]);

// Whether a folder, as a path from ROOT, holds files of installed packages. Installers replace such a file and don't
// rewrite it. The files straight in node_modules belong to no package and can be caches.
const holdsPackages = (folder: string) => {
  const names = folder.split(path.sep);
  return (
    names.includes("node_modules") &&
    names.at(-1) !== "node_modules" &&
    names.every(
      (name, index) =>
        names[index - 1] !== "node_modules" ||
        !name.startsWith(".") ||
        PACKAGE_STORES.has(name),
    )
  );
};

// How often a large copy gives way to the event loop so SIGTERM/SIGINT interrupt it within a fraction of a second.
const COPY_YIELD_MS = 15;

// Copies a folder and yields between files, so that signals stop large copies promptly. With `linkPackages`, the files of
// installed packages are hard links to the originals where the system allows it, so nothing may write to the copy.
const copyTree = Effect.fnUntraced(function* (
  from: string,
  to: string,
  leftOut: ReadonlySet<string>,
  realRoot: string,
  linkPackages: boolean,
) {
  const pending: Array<readonly [string, string]> = [[from, to]];
  let canLink = linkPackages;
  let lastYield = performance.now();
  for (;;) {
    const next = pending.pop();
    if (next === undefined) return;
    const [dirFrom, dirTo] = next;
    const entries = yield* Effect.try({
      try: () => {
        fs.mkdirSync(dirTo, { recursive: true });
        return fs.readdirSync(dirFrom, { withFileTypes: true });
      },
      catch: (error) => new PlantError({ message: message(error) }),
    });
    if (performance.now() - lastYield >= COPY_YIELD_MS) {
      yield* Effect.yieldNow;
      lastYield = performance.now();
    }
    const packages = holdsPackages(path.relative(from, dirFrom));
    let index = 0;
    while (index < entries.length) {
      yield* Effect.try({
        try: () => {
          while (index < entries.length) {
            const entry = entries[index];
            index += 1;
            if (entry === undefined) break;
            let linked = false;
            if (
              canLink &&
              packages &&
              entry.isFile() &&
              !leftOut.has(entry.name)
            ) {
              try {
                fs.linkSync(
                  path.join(dirFrom, entry.name),
                  path.join(dirTo, entry.name),
                );
                linked = true;
              } catch {
                // Mostly the temporary folder is on another disk, where every link is refused. So copy the rest.
                canLink = false;
              }
            }
            const child = linked
              ? undefined
              : copyEntry(dirFrom, dirTo, entry, leftOut, realRoot);
            if (child !== undefined) pending.push(child);
            if (performance.now() - lastYield >= COPY_YIELD_MS) break;
          }
        },
        catch: (error) => new PlantError({ message: message(error) }),
      });
      if (performance.now() - lastYield >= COPY_YIELD_MS) {
        yield* Effect.yieldNow;
        lastYield = performance.now();
      }
    }
  }
});

export interface CowState {
  supported: boolean;
}

// Clones a folder with one call on macOS, and says whether the system did. `cp -cR` makes a call for each file, which takes
// ten times as long. Apple advises against the call for folders, but nothing else uses this one.
const cloneFolder = (from: string, to: string) =>
  Effect.try({
    try: () => {
      const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
        clonefile: { args: ["ptr", "ptr", "u32"], returns: "i32" },
      });
      const cString = (file: string) => Buffer.from(`${file}\0`);
      return symbols.clonefile(cString(from), cString(to), 0) === 0;
    },
    catch: (error) => new PlantError({ message: message(error) }),
  }).pipe(Effect.orElseSucceed(() => false));

// Runs `cp`, which copies no data on Linux where the file system can share it, and says whether it did.
const reflinkFolder = Effect.fnUntraced(function* (from: string, to: string) {
  const spawned = yield* Effect.try({
    try: () =>
      Bun.spawn(["cp", "-a", "--reflink=always", from, to], {
        stdout: "ignore",
        stderr: "ignore",
      }),
    catch: (error) => new PlantError({ message: message(error) }),
  });
  const exitCode = yield* Effect.promise(() => spawned.exited).pipe(
    Effect.onInterrupt(() =>
      Effect.promise(() => {
        spawned.kill("SIGKILL");
        return spawned.exited;
      }),
    ),
  );
  return exitCode === 0;
});

// Clones an already-validated snapshot into an independent copy, using copy-on-write where supported and
// falling back to a full copy when the filesystem or platform does not support reflinks.
export const cloneSnapshot = Effect.fnUntraced(function* (
  snapshot: string,
  to: string,
  cowState: CowState,
) {
  if (
    cowState.supported &&
    (process.platform === "darwin" || process.platform === "linux")
  ) {
    const cloned =
      process.platform === "darwin"
        ? yield* cloneFolder(snapshot, to)
        : yield* reflinkFolder(snapshot, to);
    if (cloned) {
      return;
    }
    yield* Effect.try({
      try: () => {
        fs.rmSync(to, { recursive: true, force: true });
      },
      catch: (error) => new PlantError({ message: message(error) }),
    });
    cowState.supported = false;
  }
  const realSnapshot = yield* Effect.try({
    try: () => fs.realpathSync(snapshot),
    catch: (error) => new PlantError({ message: message(error) }),
  });
  yield* copyTree(realSnapshot, to, new Set(), realSnapshot, false);
});

// The file that takes the planted text: one of the copy, or for an overlay a new one in the folder that holds the copy's
// changes.
const fileToPlant = (copy: string, relPath: string, changes?: string) => {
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
  if (changes === undefined) return targetReal;
  const changed = path.join(changes, path.relative(copyReal, targetReal));
  fs.mkdirSync(path.dirname(changed), { recursive: true });
  fs.copyFileSync(targetReal, changed); // keeps the file's mode
  return changed;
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
  // Whether the code left the file that a generated error writes when it is run.
  readonly reached: boolean;
}

interface Mutation {
  readonly relPath: string;
  // The planted source, given a path that the code can write to.
  readonly text: (reached: string) => string;
}

// What the runs of one start of the tool share.
interface Bench {
  readonly snapshot: string;
  // What a compiler kept in the run of an unchanged copy, if it is there.
  readonly store: string;
  readonly cowState: CowState;
  readonly sandbox: Sandbox;
  readonly root: string;
  readonly folder: string;
  readonly copyName: string;
  readonly testArguments: ReadonlyArray<string>;
}

// The exit status and output of TEST in a fresh copy cloned from snapshot, optionally mutating one file inside the
// copy. TEST runs in the copy of `folder` and gets the arguments, with FRESH as a path beside the copy that holds
// nothing yet.
const run = (
  bench: Bench,
  test: string,
  runner: Runner,
  mutations: ReadonlyArray<Mutation>,
  limits: Limits,
  unchanged: Option.Option<RunResult> = Option.none(),
) =>
  Effect.gen(function* () {
    const { snapshot, sandbox, root, copyName, testArguments } = bench;
    const folder = runner.folder ?? bench.folder;
    const machine = yield* Machine;
    const scratchFolder = yield* Effect.acquireRelease(
      createTemporaryFolder("plant-"),
      removeFolder,
    );
    const scratch = scratchFolder.path;
    const copy = path.join(scratch, copyName);
    const beside = (name: string) => path.join(scratch, `${copyName}.${name}`);
    const outputFile = beside("output");
    const report = beside("report");
    const reached = beside("reached");
    const cwd = path.join(copy, path.relative(root, folder));
    const place = { scratch, snapshot, root, copy, cwd, beside };
    yield* Effect.try({
      try: () => {
        prepare(place, sandbox.overlay);
      },
      catch: (error) => new PlantError({ message: message(error) }),
    });
    if (!sandbox.overlay) {
      yield* cloneSnapshot(snapshot, copy, bench.cowState);
    }
    const store = beside("store");
    if (runner.variables) {
      yield* fs.existsSync(bench.store)
        ? cloneSnapshot(bench.store, store, bench.cowState)
        : Effect.sync(() => fs.mkdirSync(store));
    }
    const started = yield* Effect.try({
      try: () => {
        for (const { relPath, text } of mutations) {
          const file = sandbox.overlay
            ? fileToPlant(snapshot, relPath, beside("changes"))
            : fileToPlant(copy, relPath);
          const mode = fs.statSync(file).mode & 0o777;
          const readOnly = (mode & 0o200) === 0;
          if (readOnly) fs.chmodSync(file, mode | 0o200);
          fs.writeFileSync(file, text(reached));
          if (readOnly) fs.chmodSync(file, mode);
        }
        const command = sandbox.command(place, [
          ...runner.command({
            copy,
            folder: cwd,
            test: `./${slashes(path.relative(folder, test))}`,
            report,
            unchanged,
          }),
          ...testArguments.map((argument) =>
            argument.replaceAll(FRESH, beside("fresh")),
          ),
        ]);
        // One file takes both streams, so the output keeps the order TEST wrote it in.
        const fd = fs.openSync(outputFile, "w");
        try {
          return withHandles(sandbox, place, (handles) =>
            Bun.spawn([...command], {
              // An overlay is mounted only once the sandbox runs, which then goes to `cwd` itself.
              cwd: sandbox.overlay ? scratch : cwd,
              env: {
                ...sandbox.variables(
                  place,
                  testEnvironment(machine.environment, root, copy, cwd),
                ),
                ...runner.variables?.(store),
              },
              stdio: ["ignore", fd, fd, ...handles],
              // A process group of its own, so that Ctrl-C reaches only the tool and `stop` can end all that TEST started.
              // Windows has no process groups.
              detached: process.platform !== "win32",
            }),
          );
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
    const cpuSeconds = Option.orElse(sandbox.cpuSeconds(place), () =>
      Option.map(
        Option.fromNullishOr(usage),
        (used) =>
          (Number(used.cpuTime.user) + Number(used.cpuTime.system)) / 1e6,
      ),
    );
    const texts = {
      output: new TextDecoder().decode(fs.readFileSync(outputFile)),
      report: fs.existsSync(report) ? fs.readFileSync(report, "utf8") : "",
      reached: fs.existsSync(reached),
    };
    if (
      typeof ended === "number" &&
      mutations.length === 0 &&
      Option.isNone(unchanged) &&
      fs.existsSync(store)
    ) {
      fs.rmSync(bench.store, { recursive: true, force: true });
      fs.renameSync(store, bench.store);
    }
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
  }).pipe(
    Effect.scoped,
    // bwrap names each folder of the disk that it covers, and another program can delete one before bwrap gets there, such
    // as a lock in the user's home. Then TEST never started.
    Effect.repeat({
      times: 4,
      while: ({ output }) =>
        bench.sandbox.overlay &&
        output.startsWith("bwrap: Can't find source path"),
    }),
  );

// Deletes a folder that the tool made, also when TEST left a read-only folder in it. One that can't be deleted is named
// on stderr, and the run goes on.
const removeFolder = (folder: ManagedFolder) =>
  removeTemporaryFolder(folder).pipe(
    Effect.catchTag("PlantError", (error) =>
      Effect.flatMap(Stdio, (stdio) =>
        stdio.err(
          `The tool couldn't delete ${folder.path}: ${error.message}\n`,
        ),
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

// The command's arguments, or none when they fit no form of the command.
const readArguments = (argv: ReadonlyArray<string>) => {
  const split = argv.indexOf("--");
  const before = split === -1 ? argv : argv.slice(0, split);
  const switches = new Set<string>();
  const options = new Map<string, Array<string>>();
  const positional: Array<string> = [];
  for (let at = 0; at < before.length; at += 1) {
    const argument = before[at] ?? "";
    const equals = argument.indexOf("=");
    const name = equals === -1 ? argument : argument.slice(0, equals);
    if (SWITCHES.has(argument)) {
      switches.add(argument);
    } else if (OPTIONS.has(name)) {
      if (equals === -1) at += 1;
      const value = equals === -1 ? before[at] : argument.slice(equals + 1);
      if (!value) return Option.none();
      options.set(name, [...(options.get(name) ?? []), value]);
    } else if (argument.startsWith("--")) {
      return Option.none();
    } else {
      positional.push(argument);
    }
  }
  const one = (name: string) => Option.fromUndefinedOr(options.get(name)?.[0]);
  const read = {
    keepGit: switches.has(KEEP_GIT),
    network: switches.has(NETWORK),
    protect: !switches.has(NO_SANDBOX),
    rule: options.get(LINT_CONTROL)?.[0],
    interpreter: one(PYTHON),
    range: one(DIFF),
    limit: Number(options.get(LIMIT)?.[0] ?? DEFAULT_LIMIT),
    seconds: Number(options.get(SECONDS)?.[0] ?? Infinity),
    results: one(RESULTS),
    tests: options.get(TESTS) ?? [],
    positional,
    testArguments: split === -1 ? [] : argv.slice(split + 1),
  };
  const fits = Option.isSome(read.range)
    ? positional.length <= 1 && read.rule === undefined
    : (positional.length === 3 || positional.length === 4) &&
      ![LIMIT, SECONDS, RESULTS, TESTS].some((name) => options.has(name));
  const repeated = [...options].some(
    ([name, values]) => name !== TESTS && values.length > 1,
  );
  return fits &&
    !repeated &&
    Number.isInteger(read.limit) &&
    read.limit > 0 &&
    read.seconds > 0 &&
    !/\s/.test(read.rule ?? "")
    ? Option.some(read)
    : Option.none();
};
type Arguments = Option.Option.Value<ReturnType<typeof readArguments>>;

// A reason to stop without a score, as the user reads it.
class Halt extends Schema.TaggedError<
  Halt,
  { readonly brand: unique symbol }
>()("Halt", {
  message: Schema.String,
  // Whether the reason is only that TEST runs no test here.
  noTests: Schema.optionalKey(Schema.Boolean),
  // Whether the code changed before the first run, so that starting again can help.
  changed: Schema.optionalKey(Schema.Boolean),
}) {}

const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) => new Halt({ message: message(error) }),
  });

const readSource = (file: string) =>
  Effect.gen(function* () {
    const bytes = yield* Effect.try({
      try: () => fs.readFileSync(file),
      catch: (error) => new PlantError({ message: message(error) }),
    });
    return yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => new PlantError({ message: `${file} is not UTF-8 text` }),
    });
  });

// A SOURCE or TEST that the user named, relative to ROOT.
const fileUnder = Effect.fnUntraced(function* (root: string, name: string) {
  const file = resolved(path.resolve(root, name));
  if (!isFile(file) || !isUnder(file, root)) {
    return yield* new Halt({ message: `${file} is no file under ${root}` });
  }
  return file;
});

const chooseRunner = Effect.fnUntraced(function* (
  { interpreter }: Arguments,
  root: string,
  test: string,
) {
  if (isBlood(test)) {
    const about = (yield* bloodManifest(root, test)) ?? test;
    const { environment } = yield* Machine;
    return bloodFor(path.dirname(about), bloodPackages(environment));
  }
  const found = yield* attempt(() => runnerOf(test, root, interpreter));
  if (Option.isNone(found)) {
    return yield* new Halt({
      message: `${test} imports Vitest, but no node_modules under ${root} holds vite-plus or vitest for it. Give the folder that does as ROOT.`,
    });
  }
  return found.value;
});

// Every path that this start can use, so that the cleanup keeps the folders that hold one. An argument or a variable that
// is no path does no harm here.
const pathsInUse = (
  { positional, tests, interpreter, testArguments }: Arguments,
  environment: Machine["Service"]["environment"],
  root: string,
): ReadonlyArray<string> => {
  const here = process.cwd();
  const named = [
    ...positional,
    ...tests,
    ...Option.toArray(interpreter),
    // An argument can be an option with a path, as in `--config=FILE`.
    ...testArguments.flatMap((argument) => [
      argument,
      argument.slice(argument.indexOf("=") + 1),
    ]),
  ];
  const variables = Object.entries(environment)
    // Only the shell's memory of where it was before.
    .filter(([name]) => name !== "OLDPWD")
    .flatMap(([, value]) => [
      value ?? "",
      ...(value ?? "").split(path.delimiter),
    ])
    .filter((part) => path.isAbsolute(part));
  return [
    here,
    root,
    process.execPath,
    Bun.main,
    ...named.flatMap((name) => [
      path.resolve(here, name),
      path.resolve(root, name),
    ]),
    ...variables,
  ];
};

// Clears what earlier runs left, says that the machine is busy, starts the sandbox and takes the snapshot that every run
// starts from.
const openBench = Effect.fnUntraced(function* (
  options: Arguments,
  program: Program,
  root: string,
  needed: ReadonlyArray<string>,
) {
  const { keepGit, network, protect, rule, testArguments } = options;
  const stdio = yield* Stdio;
  const machine = yield* Machine;
  if (keepGit && isFile(path.join(root, ".git"))) {
    return yield* new Halt({
      message:
        `${path.join(root, ".git")} is a file, as in a linked worktree, so each copy would share its index and branches. ` +
        "Give a ROOT whose .git is a folder, such as a clone.",
    });
  }
  const cleaned = yield* cleanTemporaryFolders({
    used: pathsInUse(options, machine.environment, root),
  });
  for (const folder of cleaned.kept) {
    yield* stdio.err(
      `The tool keeps ${folder}, which an earlier run left behind, because this start uses it. Delete it yourself when you don't need it any more.\n`,
    );
  }
  for (const failure of cleaned.failures) {
    yield* stdio.err(
      failure.used
        ? `The tool couldn't remove the mark of ${failure.folder}, so a later start may delete it: ${failure.reason}\n`
        : `The tool couldn't delete ${failure.folder}: ${failure.reason}\n`,
    );
  }
  if (cleaned.removed > 0) {
    yield* stdio.err(
      `Removed ${String(cleaned.removed)} temporary ${cleaned.removed === 1 ? "folder" : "folders"} left behind by earlier runs.\n`,
    );
  }
  const { sandbox, reason } = protect
    ? yield* openSandbox(network).pipe(
        Effect.mapError(({ message }) => new Halt({ message })),
      )
    : { sandbox: unprotected, reason: "" };
  if (reason !== "") {
    yield* stdio.err(
      `Each run gets a full copy of ${root} and deletes it again, which is slow, because no overlay can be mounted here. ${reason}\n`,
    );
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
  const snapshotFolder = yield* Effect.acquireRelease(
    createTemporaryFolder("plant-snapshot-"),
    removeFolder,
  );
  const here = resolved(process.cwd());
  const bench: Bench = {
    snapshot: path.join(snapshotFolder.path, "root"),
    store: path.join(snapshotFolder.path, "store"),
    cowState: { supported: true },
    sandbox,
    root,
    folder: isUnder(here, root) ? here : root,
    copyName: rule === undefined ? path.basename(root) : "project",
    testArguments,
  };
  const leftOut = new Set(
    LEFT_OUT.filter((name) => !(keepGit && name === ".git")),
  );
  // With an overlay, a run writes beside the snapshot and never to it.
  yield* copyTree(root, bench.snapshot, leftOut, root, sandbox.overlay);
  const missing = [bench.folder, ...needed].find(
    (file) =>
      !fs.existsSync(path.join(bench.snapshot, path.relative(root, file))),
  );
  if (missing !== undefined) {
    return yield* new Halt({
      message: `${missing} is in a folder that the copies leave out: .git, __pycache__ or a Python virtual environment`,
    });
  }
  return bench;
});

// The unchanged copy does what the caller's own test run does, so only a hang stops it.
const unchangedLimits = (
  { limitSeconds }: Machine["Service"],
  mostSeconds: number,
): Limits => ({
  seconds: Math.min(limitSeconds, mostSeconds),
  bytes: Number.POSITIVE_INFINITY,
});

// Runs TEST on the unchanged copy, which has to pass, and derives from it what the planted runs need.
const measure = Effect.fnUntraced(function* (
  bench: Bench,
  test: string,
  runner: Runner,
  mayBeSilent = false,
  mostSeconds: number = Infinity,
) {
  const stdio = yield* Stdio;
  const machine = yield* Machine;
  const began = performance.now();
  const result = yield* run(
    bench,
    test,
    runner,
    [],
    unchangedLimits(machine, mostSeconds),
  );
  const wall = (performance.now() - began) / 1000;
  const baseline = runner.read(result, result);
  if (baseline.empty) {
    return yield* new Halt({
      message: `No tests ran: check the filter, skipped tests, and whether the code exits when it is imported. The test file is ${test}.`,
      noTests: true,
    });
  }
  if (!baseline.passed) {
    const inSandbox =
      bench.sandbox === unprotected || Option.isSome(result.stopped)
        ? ""
        : `\nIt ran in the sandbox, with an empty HOME, and could write only to its copy. ${NETWORK} opens the network, and ${NO_SANDBOX} runs it without a sandbox.`;
    return yield* new Halt({
      message: `the unchanged copy fails, so a failing plant would prove nothing. Its run ${ending(result, runner)}${inSandbox}`,
    });
  }
  if (result.output.trim() === "" && !mayBeSilent) {
    yield* stdio.err(
      `${test} printed nothing for the unchanged copy. That is fine if it prints only what fails. ` +
        "But a file whose tests nothing starts is silent too, such as a pytest file or a unittest file without unittest.main(). Then no plant can be caught.\n",
    );
  }
  const limits: Limits = {
    seconds: Math.min(
      machine.limitSeconds,
      Math.ceil(Math.max(machine.floorSeconds, wall * TIMES_LONGER)),
    ),
    bytes: Math.max(machine.floorBytes, result.peakBytes * TIMES_MORE_MEMORY),
  };
  // The unchanged copy passed, so a failed test that it names is only text that a passing test printed.
  const printed = new Set(baseline.failed.map(({ name }) => name));
  return {
    test,
    runner,
    result,
    wall,
    limits,
    newlyFailed: ({ failed }: Results) =>
      failed.filter(({ name }) => !printed.has(name)),
  };
});
type Measured = Effect.Success<ReturnType<typeof measure>>;

// Runs share what is outside their copies, so a failed test can make the next one fail too. A last run of the unchanged
// copy shows that.
const checkAgain = Effect.fnUntraced(function* (
  bench: Bench,
  { test, runner, result }: Measured,
  mostSeconds: number = Infinity,
) {
  const again = yield* run(
    bench,
    test,
    runner,
    [],
    unchangedLimits(yield* Machine, mostSeconds),
    Option.some(result),
  );
  const { passed, empty } = runner.read(again, result);
  if (!passed || empty) {
    return yield* new Halt({
      message:
        "the unchanged copy passed before the first plant and fails after the last, so a CAUGHT line can be wrong. " +
        "A failed test left something outside its copy, such as a row in a database or a running server, or a test doesn't always pass. " +
        `The last run ${ending(again, runner)}`,
    });
  }
});

const sayUnreadMemory = Effect.fnUntraced(function* (seconds: number) {
  const { groupMemory: reader } = yield* Machine;
  if (Option.isNone(reader)) {
    const stdio = yield* Stdio;
    yield* stdio.err(
      `The tool can't read a run's memory on this system, so only the limit of ${String(seconds)} s stops a planted endless loop.\n`,
    );
  }
});

// Plants the errors of PLANTS_JSON.
const plantListed = Effect.fnUntraced(function* (
  options: Arguments,
  program: Program,
) {
  const stdio = yield* Stdio;
  const { rule, positional } = options;
  const [
    sourceArgument = "",
    testArgument = "",
    plantsFile = "",
    rootArgument,
  ] = positional;
  const root =
    rootArgument === undefined
      ? path.dirname(resolved(sourceArgument))
      : resolved(rootArgument);
  // Without a ROOT, both paths start in the folder that the user is in.
  const base = rootArgument === undefined ? process.cwd() : root;
  const source = yield* fileUnder(root, path.resolve(base, sourceArgument));
  const test = yield* fileUnder(root, path.resolve(base, testArgument));
  const runner = yield* chooseRunner(options, root, test);
  const plants = yield* load(plantsFile).pipe(
    Effect.mapError(({ message: reason }) => new Halt({ message: reason })),
  );
  const resolvedPlants: Array<PlantEntry & { readonly targetFile: string }> =
    [];
  for (const plant of plants) {
    if (Option.isNone(plant.file)) {
      resolvedPlants.push({ ...plant, targetFile: source });
      continue;
    }
    const rel = plant.file.value;
    const refuse = (reason: string) => new Halt({ message: reason });
    if (isAbsoluteAny(rel)) {
      return yield* refuse(`${rel} must be a root-relative path under ${root}`);
    }
    const candidate = path.resolve(root, rel);
    if (!isUnder(candidate, root) || candidate === root) {
      return yield* refuse(`${rel} escapes ${root}`);
    }
    if (!isFile(candidate)) {
      return yield* refuse(`${candidate} is no file under ${root}`);
    }
    const real = resolved(candidate);
    if (!isUnder(real, root) || real === root) {
      return yield* refuse(`${rel} resolves outside ${root}`);
    }
    resolvedPlants.push({ ...plant, targetFile: real });
  }
  return yield* Effect.gen(function* () {
    const originals = new Map<string, string>();
    const targetFiles = unique([
      source,
      ...resolvedPlants.map((plant) => plant.targetFile),
    ]);
    for (const targetFile of targetFiles) {
      originals.set(targetFile, yield* readSource(targetFile));
    }
    const bench = yield* openBench(options, program, root, [
      test,
      ...targetFiles,
    ]);
    const measured = yield* measure(bench, test, runner, rule !== undefined);
    const { result, newlyFailed, limits } = measured;
    const plantedRun = (file: string, text: string) =>
      run(
        bench,
        test,
        runner,
        [{ relPath: path.relative(root, file), text: () => text }],
        limits,
      );
    const scored = resolvedPlants.filter((plant) => plant.label !== rule);
    // A linter's run has to end by itself, because its exit status says whether it worked.
    const stoppedCanBeCaught = rule === undefined;
    const relativeTarget = (file: string) =>
      slashes(path.relative(bench.folder, file));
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
        return yield* new Halt({
          message: `Provide one applicable lint control labelled ${rule} and at least one other plant.`,
        });
      }
      const controlTarget = relativeTarget(control.targetFile);
      const diagnostic = `FAIL  ${rule}  ${controlTarget}`;
      const probe = yield* Effect.result(
        plantedRun(
          control.targetFile,
          controlOriginal.replace(control.old, () => control.replacement),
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
        return yield* new Halt({
          message: `Lint control failed: expected exit 1 and a new "${diagnostic}". Check ignored paths and the checker.\n${detail}`,
        });
      }
      yield* stdio.err(`Verified lint control: ${rule} on ${controlTarget}.\n`);
    }
    const applying = scored.filter((plant) =>
      applies(
        originals.get(plant.targetFile) ?? "",
        plant.old,
        plant.replacement,
      ),
    ).length;
    yield* stdio.err(
      `${estimate(measured.wall, result.cpuSeconds, applying, scored.length)}\n`,
    );
    yield* sayUnreadMemory(limits.seconds);
    let counted = 0;
    let unasserted = 0;
    const report = Effect.fnUntraced(function* (
      found: ReturnType<typeof caught>,
    ) {
      counted += found.counts ? 1 : 0;
      unasserted += found.unasserted ? 1 : 0;
      yield* stdio.out(`${found.line}\n`);
    });
    let failedRuns = 0;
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
        plantedRun(
          targetFile,
          original.replace(old, () => replacement),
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
        const failures = stoppedCanBeCaught ? newlyFailed(results) : [];
        if (failures.length > 0) {
          failedRuns += 1;
          yield* report(
            caught(
              plant,
              failures,
              `, and the run was stopped because it ${reason}`,
            ),
          );
        } else {
          yield* stdio.out(
            `${verdict} ${label}: the run ${reason}${stoppedCanBeCaught ? " and no test had failed" : ""}, so it doesn't count as caught\n`,
          );
        }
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
        const failures = newlyFailed(results);
        if (failures.length === 0 || !results.finished) {
          yield* stdio.out(
            `CRASHED ${label}: ${crashReason(runner, results)}\n`,
          );
        } else {
          failedRuns += 1;
          yield* report(caught(plant, failures));
        }
      }
    }
    if (failedRuns > 0) {
      yield* checkAgain(bench, measured);
    }
    yield* stdio.out(
      `${String(counted)} of ${String(scored.length)} plants caught${notAsserted(unasserted)}\n`,
    );
    return counted === scored.length ? 0 : 1;
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlantError", (error) =>
      Effect.fail(
        new Halt({
          message: `no copy of ${root} could run with ${source}: ${error.message}`,
        }),
      ),
    ),
  );
});

const notAsserted = (unasserted: number) =>
  unasserted === 0 ? "" : `, ${String(unasserted)} of them not at an assertion`;

const files = (count: number) =>
  `${String(count)} file${count === 1 ? "" : "s"}`;

type Outcome =
  | "caught"
  | "not-asserted"
  | "missed"
  | "not-reached"
  | "unclear"
  | "broken"
  | "not-tried";

// Writes what became of each error, for a program that decides by it.
const saveResults = Effect.fnUntraced(function* (
  { results }: Arguments,
  code: ReadonlyMap<string, Code>,
  possible: number,
  picked: ReadonlyArray<Generated>,
  read: (error: Generated) => {
    readonly outcome: Outcome;
    readonly tests: ReadonlyArray<string>;
  },
) {
  if (Option.isNone(results)) return;
  const files = Object.fromEntries(
    [...code].map(([file, { id }]) => [file, id]),
  );
  const errors = picked.map((error) => ({
    file: error.file,
    line: error.line,
    kind: error.kind,
    says: error.says,
    ...read(error),
  }));
  yield* attempt(() =>
    fs.writeFileSync(
      results.value,
      `${JSON.stringify({ possible, files, errors }, null, 2)}\n`,
    ),
  );
});

// Plants errors of the tool's own choice in the lines that a diff changes.
const plantDiff = Effect.fnUntraced(function* (
  options: Arguments,
  program: Program,
  range: string,
) {
  const stdio = yield* Stdio;
  const machine = yield* Machine;
  const root = resolved(
    options.positional[0] ??
      (yield* attempt(() => repositoryOf(process.cwd()))),
  );
  const {
    files: changed,
    binary,
    deleted,
    code,
  } = yield* readDiff(root, range).pipe(
    Effect.mapError(
      (error) =>
        new Halt({
          message: error.message,
          changed: Predicate.isTagged(error, "Changed"),
        }),
    ),
  );
  const sources = new Map<string, string>();
  const leftOut = new Map<string, Array<string>>();
  const all: Array<Generated> = [];
  const isCode = (file: string) => reasonToSkip(file, "") === undefined;
  const lostPlaces = deleted
    .filter(isCode)
    .map((file) => `${file} (the whole file)`);
  for (const file of binary) {
    const reason = "content that Git takes for binary";
    if (isCode(file)) {
      leftOut.set(reason, [...(leftOut.get(reason) ?? []), file]);
    }
  }
  for (const [file, { lines, lost }] of changed) {
    // What isn't text holds no code, so its broken characters don't matter.
    const source = code.get(file)?.content.toString() ?? "";
    let reason = reasonToSkip(file, source);
    if (reason === undefined && lost.length > 0) {
      const at = unique(lost.map((line) => String(Math.max(1, line))));
      lostPlaces.push(`${file}:${at.join(",")}`);
    }
    if (lines.size === 0) continue;
    if (reason === undefined) {
      const errors: Effect.Effect<
        ReadonlyArray<Generated>,
        Halt | Unreadable
      > = isBlood(file)
        ? Effect.fromResult(errorsInBlood(file, source, lines))
        : attempt(() => errorsIn(file, source, lines));
      const found = yield* Effect.result(errors);
      if (Result.isSuccess(found)) {
        all.push(...found.success);
        sources.set(file, source);
      } else {
        reason = `unreadable code (${found.failure.message})`;
      }
    }
    if (reason !== undefined) {
      leftOut.set(reason, [...(leftOut.get(reason) ?? []), file]);
    }
  }
  for (const [reason, names] of leftOut) {
    yield* stdio.err(
      `Nothing planted in ${files(names.length)} with ${reason}: ${some(names)}\n`,
    );
  }
  if (lostPlaces.length > 0) {
    yield* stdio.err(
      `The score covers no deleted line. The diff only deletes lines at these places, so plant an error of your own where a guard went: ${lostPlaces.join(" ")}\n`,
    );
  }
  const began = yield* Clock.currentTimeMillis;
  const secondsLeft = Effect.map(Clock.currentTimeMillis, (now) =>
    Math.max(0, options.seconds - (now - began) / 1000),
  );
  const firstPicked = pick(all, sources, options.limit);
  if (firstPicked.length === 0) {
    yield* saveResults(options, code, all.length, [], () => ({
      outcome: "not-tried",
      tests: [],
    }));
    yield* stdio.out(
      `No score: no changed line in ${range} can hold an error that the tool knows\n`,
    );
    return 0;
  }

  const shown = (test: string) => slashes(path.relative(root, test));
  const named: Array<string> = [];
  for (const test of options.tests) {
    named.push(yield* fileUnder(root, test));
  }
  // Which errors in Blood code a test gets to shows only once the tests have run, so all files with one are tested.
  const inBlood = all.filter(({ file }) => isBlood(file));
  const pickedFiles = unique(
    [...firstPicked, ...inBlood].map((error) => error.file),
  );
  const finder =
    named.length > 0
      ? undefined
      : pickedFiles.every(isBlood)
        ? () => ({ tests: [], others: 0 })
        : yield* attempt(() => testFinder(root, new Set(changed.keys())));
  const testsOf = new Map<string, ReadonlyArray<string>>();
  const packages = bloodPackages((yield* Machine).environment);
  // Blood finds the tests itself. One run does that for all the files of a package.
  const bloodSources = new Map<string, Array<string>>();
  for (const file of pickedFiles) {
    if (isBlood(file) && finder) {
      const full = path.join(root, file);
      const about = yield* bloodManifest(root, full);
      if (about === undefined) {
        testsOf.set(file, []);
        yield* stdio.err(`${file} belongs to no Blood package in ${root}\n`);
        continue;
      }
      testsOf.set(file, [about]);
      bloodSources.set(about, [
        ...(bloodSources.get(about) ?? []),
        `./${slashes(path.relative(path.dirname(about), full))}`,
      ]);
      continue;
    }
    const found = finder?.(file);
    testsOf.set(
      file,
      found?.tests.map((test) => path.join(root, test)) ?? named,
    );
    if (found) {
      yield* stdio.err(
        found.tests.length === 0
          ? `No test file imports or names ${file}, so none can catch an error there. Name one with ${TESTS}=FILE if that is wrong.\n`
          : `${file} is tested with ${found.tests.join(", ")}${found.others > 0 ? `, and not with ${String(found.others)} more that reach it. Name others with ${TESTS}=FILE` : ""}\n`,
      );
    }
  }

  return yield* Effect.gen(function* () {
    const tests = unique([...testsOf.values()].flat());
    const bench = yield* openBench(options, program, root, tests);
    const copied = new Map<string, Code>();
    for (const [file, read] of code) {
      const content = yield* contentOf(path.join(bench.snapshot, file));
      if (Option.isNone(content)) continue; // in a folder that the copies leave out
      if (!content.value.equals(read.content)) {
        return yield* new Halt({
          message: `${file} changed while the tool copied ${root}`,
          changed: true,
        });
      }
      copied.set(file, read);
    }
    const measured = new Map<string, Measured>();
    const unusable = new Set<string>();
    for (const test of tests) {
      const from = bloodSources.get(test);
      const runner = from
        ? bloodFor(path.dirname(test), packages, from)
        : yield* chooseRunner(options, root, test);
      const found = yield* Effect.result(
        measure(
          bench,
          test,
          runner,
          false,
          Math.min(
            options.seconds / (from ? SHARE_OF_BLOOD : SHARE_OF_ONE_TEST),
            yield* secondsLeft,
          ),
        ),
      );
      if (Result.isSuccess(found)) {
        const one = found.success;
        measured.set(test, one);
        const leftOut = from
          ? Option.match(bloodReport(one.result), {
              onNone: () => [],
              onSome: (report) => report.unusable,
            })
          : [];
        if (leftOut.length > 0) {
          unusable.add(test);
          yield* stdio.err(
            `Left out, because they don't pass on the unchanged copy: ${some(leftOut)}\n`,
          );
        }
      } else if (
        Predicate.isTagged(found.failure, "Halt") &&
        found.failure.noTests &&
        finder
      ) {
        // Such as a file whose tests all need another system.
        yield* stdio.err(
          `${shown(test)} runs no test here, so it is left out.\n`,
        );
      } else if (Predicate.isTagged(found.failure, "Halt") && finder) {
        unusable.add(test);
        yield* stdio.err(
          `${shown(test)} is left out, because ${found.failure.message}\n`,
        );
      } else {
        return yield* found.failure;
      }
    }
    const benchesOf = (file: string) =>
      (testsOf.get(file) ?? []).flatMap((test) => measured.get(test) ?? []);
    // One run with a mark at each error shows which ones the tests get to.
    const reachedInBlood = new Map<Generated, Array<string>>();
    const unknown = new Set(
      inBlood.filter(
        ({ probe }) => probe === undefined || finder === undefined,
      ),
    );
    for (const [test, from] of bloodSources) {
      const one = measured.get(test);
      if (one === undefined) continue;
      const here = inBlood.filter(
        ({ file }) => testsOf.get(file)?.[0] === test,
      );
      const marked = yield* run(
        bench,
        test,
        bloodFor(path.dirname(test), packages, from, ["--show-output"]),
        [...markedSources(sources, here)].map(([file, text]) => ({
          relPath: file,
          text: () => text,
        })),
        {
          ...one.limits,
          seconds: Math.min(one.limits.seconds, yield* secondsLeft),
        },
        Option.some(one.result),
      );
      if (!one.runner.read(marked, one.result).passed) {
        for (const error of here) unknown.add(error);
        yield* stdio.err(
          `The tool can't tell which lines the tests of ${shown(test)} run, because their run with a mark at each error ${ending(marked, one.runner)}\n`,
        );
        continue;
      }
      for (const { name, printed } of bloodPassed(marked)) {
        for (const at of marksIn(printed)) {
          const error = here[at];
          if (error) {
            reachedInBlood.set(error, [
              ...(reachedInBlood.get(error) ?? []),
              name,
            ]);
          }
        }
      }
    }
    const isTried = (error: Generated) =>
      reachedInBlood.has(error) ||
      (unknown.has(error) && benchesOf(error.file).length > 0);
    // An error that no test gets to needs no run, so it takes only a place that is left.
    const others = firstPicked.filter(({ file }) => !isBlood(file));
    const bloodPicks = [
      ...pick(inBlood.filter(isTried), sources, options.limit),
      ...pick(
        inBlood.filter((error) => !isTried(error)),
        sources,
        options.limit,
      ),
    ];
    const picked =
      finder === undefined || inBlood.length === 0
        ? firstPicked
        : [
            ...inPickingOrder([
              ...others,
              ...bloodPicks.slice(0, options.limit - others.length),
            ]),
          ];
    if (finder && inBlood.length > 0) {
      const unseen = inBlood.filter((error) => !isTried(error)).length;
      yield* stdio.err(
        `The tests of Blood code get to ${String(inBlood.length - unseen)} of the ${String(inBlood.length)} errors that its changed lines can hold.\n`,
      );
    }
    const most =
      picked
        .filter((error) => !isBlood(error.file) || !finder || isTried(error))
        .flatMap(({ file }) => benchesOf(file))
        .reduce((sum, { wall }) => sum + wall, 0) +
      [...measured.values()].reduce((sum, { wall }) => sum + wall, 0);
    yield* stdio.err(
      `Planting ${String(picked.length)} of the ${String(all.length)} errors that the changed lines in ${files(sources.size)} can hold. That takes up to about ${fixed1(most)} s.\n`,
    );
    yield* sayUnreadMemory(
      Math.min(
        options.seconds,
        Math.max(
          machine.floorSeconds,
          ...[...measured.values()].map(({ limits }) => limits.seconds),
        ),
      ),
    );

    const counts = {
      caught: 0,
      unasserted: 0,
      missed: 0,
      unreached: 0,
      unclear: 0,
      broken: 0,
      left: 0,
    };
    const outcomes = new Map<Generated, Outcome>();
    const failing = new Set<Measured>();
    // With a time limit, the first ones say the most, because they are spread over the lines.
    const inOrder = Number.isFinite(options.seconds)
      ? picked
      : [...picked].sort((a, b) =>
          a.file === b.file ? a.start - b.start : a.file < b.file ? -1 : 1,
        );
    for (const error of inOrder) {
      if ((yield* secondsLeft) === 0) {
        counts.left += 1;
        outcomes.set(error, "not-tried");
        continue;
      }
      const source = sources.get(error.file) ?? "";
      const place = `${error.file}:${String(error.line)}: ${error.says}`;
      let reached = reachedInBlood.has(error);
      let broken = "";
      let ranOut = false;
      let failures: ReadonlyArray<Failure> = [];
      const isUnseen = isBlood(error.file) && finder && !isTried(error);
      for (const one of isUnseen ? [] : benchesOf(error.file)) {
        const seconds = yield* secondsLeft;
        const names = reachedInBlood.get(error);
        const from = bloodSources.get(one.test);
        const planted = yield* run(
          bench,
          one.test,
          // A test that doesn't get to the error can't notice it.
          names && from
            ? bloodFor(path.dirname(one.test), packages, from, [], names)
            : one.runner,
          [
            {
              relPath: error.file,
              text: (mark) => plantedText(source, error, mark),
            },
          ],
          { ...one.limits, seconds: Math.min(one.limits.seconds, seconds) },
          Option.some(one.result),
        );
        reached ||= planted.reached;
        const results = one.runner.read(planted, one.result);
        failures = one.newlyFailed(results);
        const { stopped } = planted;
        // A run that passed names a failed test only in what the code printed.
        if (
          !results.passed &&
          failures.length > 0 &&
          (results.finished || Option.isSome(stopped))
        ) {
          failing.add(one);
          break;
        }
        failures = [];
        if (
          seconds < one.limits.seconds &&
          Option.exists(stopped, ({ verdict }) => verdict === "TIMED OUT")
        ) {
          ranOut = true;
          break;
        }
        if (Option.isSome(stopped)) {
          broken ||= `${stopped.value.verdict} ${place}; the run ${stopped.value.reason} and no test had failed`;
        } else if (!results.passed || !results.finished) {
          broken ||= `CRASHED ${place}; ${crashReason(one.runner, results)}`;
        }
      }
      if (failures.length > 0) {
        counts.caught += 1;
        const found = caught({ label: place, aim: Option.none() }, failures);
        outcomes.set(error, found.unasserted ? "not-asserted" : "caught");
        if (found.unasserted) {
          counts.unasserted += 1;
          yield* stdio.out(`${found.line}\n`);
        }
      } else if (ranOut) {
        counts.left += 1;
        outcomes.set(error, "not-tried");
      } else if (broken !== "") {
        counts.broken += 1;
        outcomes.set(error, "broken");
        yield* stdio.out(`${broken}\n`);
      } else if (
        (unknown.has(error) && !isUnseen) ||
        testsOf.get(error.file)?.some((test) => unusable.has(test))
      ) {
        counts.unclear += 1;
        outcomes.set(error, "unclear");
        yield* stdio.out(`UNCLEAR ${place}\n`);
      } else if (reached) {
        counts.missed += 1;
        outcomes.set(error, "missed");
        yield* stdio.out(`MISSED ${place}\n`);
      } else {
        counts.unreached += 1;
        outcomes.set(error, "not-reached");
        yield* stdio.out(`NOT REACHED ${place}\n`);
      }
    }
    for (const one of failing) {
      yield* checkAgain(bench, one, options.seconds);
    }
    yield* saveResults(options, copied, all.length, picked, (error) => ({
      outcome: outcomes.get(error) ?? "not-tried",
      tests: (testsOf.get(error.file) ?? []).flatMap((test) => {
        const one = measured.get(test);
        return one && bloodSources.has(test)
          ? (reachedInBlood.get(error) ??
              bloodPassed(one.result).map(({ name }) => name))
          : [shown(test)];
      }),
    }));
    const { caught: hits, missed, unreached, unclear, broken, left } = counts;
    const tried = picked.length - left;
    const rest = [
      missed > 0
        ? `${String(missed)} missed. The tests ran each of those and passed, so read its line: it is a gap in the tests, unless the code means the same with the error in it`
        : "",
      unreached > 0
        ? `${String(unreached)} not reached, because no test ran the line`
        : "",
      unclear > 0
        ? `${String(unclear)} unclear, because ${unknown.size > 0 ? "a test was left out or nothing shows whether one ran the line" : "a test file was left out"}`
        : "",
      left > 0
        ? `${String(left)} more not tried, because the ${String(options.seconds)} s were over`
        : "",
      broken > 0
        ? `${String(broken)} crashed or stopped the run, with no failed test named`
        : "",
    ].filter((part) => part !== "");
    yield* stdio.out(
      [
        tried === 0
          ? "No score: no error was tried"
          : `Score: ${String(hits)} of ${String(tried)} errors caught (${String(Math.round((100 * hits) / tried))}%)${notAsserted(counts.unasserted)}`,
        ...rest,
      ].join("\n  ") + "\n",
    );
    return tried > 0 && hits === tried ? 0 : 1;
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlantError", (error) =>
      Effect.fail(
        new Halt({
          message: `no copy of ${root} could run: ${error.message}`,
        }),
      ),
    ),
  );
});

export const main = Effect.fnUntraced(function* (
  argv: ReadonlyArray<string>,
  program: Program,
) {
  const stdio = yield* Stdio;
  const options = readArguments(argv);
  if (Option.isNone(options)) {
    yield* stdio.err(`${usage(program)}\n`);
    return 2;
  }
  const { range } = options.value;
  return yield* (
    Option.isSome(range)
      ? plantDiff(options.value, program, range.value).pipe(
          Effect.retry({ times: 2, while: ({ changed }) => changed === true }),
        )
      : plantListed(options.value, program)
  ).pipe(
    Effect.catchTag("Halt", (halt) =>
      stdio.err(`${halt.message}\n`).pipe(Effect.as(2)),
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

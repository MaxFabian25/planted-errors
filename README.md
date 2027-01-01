# planted-errors

Put one deliberate mistake at a time in a copy of your code, run a test file on each copy, and see which mistakes your tests miss. The tool is written in [Effect](https://effect.website) and runs your tests with `bun test`, [Vitest](https://vitest.dev), Python's [unittest](https://docs.python.org/3/library/unittest.html) or [Blood](https://github.com/anomalyco/blood).

## Example

[`price.ts`](examples/price/price.ts) loads a price. It tries again when a request fails, and gives up after a second:

```ts
import { Effect } from "effect";

export const loadPrice = (request: (signal: AbortSignal) => Promise<number>) =>
  Effect.tryPromise((signal) => request(signal)).pipe(
    Effect.retry({ times: 2 }),
    Effect.timeoutOption("1 second"),
  );
```

Its [two tests](examples/price/price.test.ts) pass, and `bun test --coverage` reports 100% of functions and lines. [`plants.json`](examples/price/plants.json) lists three mistakes to plant:

```json
[
  ["never tries again", "times: 2", "times: 0"],
  ["never gives up", "1 second", "1 hour"],
  [
    "leaves a slow request running",
    "request(signal)",
    "request(new AbortController().signal)"
  ]
]
```

Install `effect`, put `price.ts` and `price.test.ts` in `src` and `plants.json` in your project's folder, and run this from that folder:

```console
$ bunx planted-errors src/price.ts src/price.test.ts plants.json .
CAUGHT never tries again: tries again after a failed request [Error] failed, but not at an assertion
CAUGHT never gives up: gives up on a slow request [timeout] failed, but not at an assertion
MISSED leaves a slow request running
2 of 3 plants caught, 2 of them not at an assertion
```

Before the first mistake, the tool also prints an estimate of how long the run will take.

The tests never check that the timeout cancels the request. With this test added, the tool reports `3 of 3 plants caught`:

```ts
test("cancels a slow request", async () => {
  let cancelled = false;
  const price = loadPrice((signal) => {
    signal.addEventListener("abort", () => (cancelled = true));
    return new Promise(() => {});
  });
  await Effect.runPromise(price);
  expect(cancelled).toBe(true);
});
```

## Let the tool choose the mistakes

A score for mistakes that you chose yourself shows that your tests can fail. It doesn't show what they overlook. With `--diff`, the tool plants mistakes of its own in the lines that a diff changes:

```console
$ bunx planted-errors --diff main...HEAD
MISSED src/price.ts:2: `n < 10` became `n <= 10`
CAUGHT src/price.ts:9: `return known;` became `return undefined`: keeps a price [TypeError] failed, but not at an assertion
NOT REACHED src/price.ts:14: `=> a ? 1 : 2` became `=> undefined`
Score: 28 of 30 errors caught (93%), 1 of them not at an assertion
  1 missed. The tests ran each of those and passed, so read its line: it is a gap in the tests, unless the code means the same with the error in it
  1 not reached, because no test ran the line
```

- **What it plants.** It flips comparisons, `&&` and `||`, arithmetic and booleans, negates conditions, adds 1 to numbers, and drops returned values, thrown errors, fallbacks after `??`, loops, calls and assignments. It reads JavaScript, TypeScript and [Blood](#mistakes-in-blood), and names the changed files that it can't read.
- **How many.** It plants at most 30, one for each changed line before a line gets a second one. `--limit=N` changes that. The text of the lines decides the order, so a second run plants the same mistakes. An estimate of the time comes first. `--seconds=N` plants the mistakes in the order in which it picked them, so the first ones are spread over the lines. It leaves out a test file that takes more than a quarter of the time. When the time is up, it stops the run at work and counts the rest as not tried. Then it only runs each test file that caught something once more, on the unchanged copy.
- **Which tests.** For each changed file it uses up to three test files that import it, also through other files, or that hold its name in quotes. Those that the diff changes come first. `--test=FILE` names the test files instead. Do that when one of them compares a file's text or checksum with what it was, because such a test catches every mistake without running the code.
- **What is listed.** Each mistake that no test caught, and each one that only another error than an assertion caught. That can be the sandbox refusing a write, so no test may check for the mistake.
- **Mistakes that change nothing.** The tool skips one that compiles to the same code. It can't recognise every mistake that leaves the meaning as it was, so it tells you where to look: a test ran the line of each `MISSED` mistake, and no test ran the line of one that was `NOT REACHED`. Only a `MISSED` one can mean the same.

`A...B` is a range as `git diff` takes it. With three dots, it holds what `B` changed since it left `A`. With two dots, it compares the two ends, so it also holds the lines that only `A` changed since then. The changed files have to be as they are in `B`. `--diff A` compares `A` with your files, also when you haven't committed them.

`--results=FILE` writes what became of each mistake as JSON, for a program that decides by it. Its `files` say which code was tested: the path of each changed JavaScript, TypeScript and Blood file, with the ID that Git gives to the tested content. The results still hold for a commit when `git rev-parse COMMIT:FILE` prints the same ID for each of its changed code files, also after a rebase. A changed code file that isn't in `files` wasn't tested. You can commit while the tool runs: the IDs always belong to the code in the copies.

The score never covers a deleted line, because there is no line left to plant a mistake in. The tool names each place in your code where the diff only deletes lines, so that you can plant a mistake of your own where a guard went. It also names the code files that Git takes for binary, because Git shows no lines of those.

### Mistakes in Blood

In Blood, `--diff` turns decisions round: it flips `==` and `!=`, swaps `&&` and `||`, drops a `!`, and negates the condition of an `if`. It leaves out conditions that Blood would refuse the other way round, such as `x is .Some(v) && v > 1`, those of `while` loops, and code inside a string's `${…}`.

- **Which tests.** Blood picks them itself: those beside each changed file, and those of its callers one step away. One run picks for all changed files of a package or workspace. The later runs name only the tests that get to the mistake, and are several times as fast as the first one. Tests in another language that start your built program aren't used, so what only they cover is `NOT REACHED`. They can run with `--test=FILE` when they can build the program in the sandbox. A mistake that a test named this way doesn't catch is `UNCLEAR`, because the tool can't see whether it ran the line.
- **A test that fails or gives no verdict on the unchanged copy** is left out and named, and the others still count. A mistake that they don't catch is then `UNCLEAR`.
- **Which lines the tests run** shows in one more run, with a `dbg` at each possible mistake. So `--limit` counts the mistakes that a test can notice first. Blood allows no `dbg` in the `if` of a `match` arm, so a mistake there that no test catches is `UNCLEAR`.
- **Packages** that yours depends on have to be there already, because the sandbox has no network. `blood pkg fetch` gets them.

## The sandbox

A mistake can turn a guard round, and then your tests may delete files or start programs that they never touch otherwise. Each run is therefore in a sandbox. It can write only to its copy, and it gets an empty `HOME` and temporary folder.

| System  | Sandbox                                                                            | What a run can't do                                                                                                                        |
| ------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Linux   | [`bwrap`](https://github.com/containers/bubblewrap), from the package `bubblewrap` | write elsewhere, use the network, or reach your other programs, such as Docker or an SSH agent                                             |
| macOS   | `sandbox-exec`, which macOS contains                                               | write elsewhere, use the network, end your other programs, change your settings, or start a job of launchd's or an app outside the sandbox |
| Windows | none                                                                               | The tool stops unless you pass `--no-sandbox`                                                                                              |

- `--network` lets the runs use the network. On macOS, a test that opens a port needs it too, on localhost as well, because macOS can't give a run a network of its own.
- `--no-sandbox` runs without one. The tool never does that by itself. It first tries whether the sandbox starts and refuses a write outside, and otherwise it stops and says why.
- Your files stay readable for the tests in the sandbox.
- On Linux, a test can use Unix sockets of its own only with `bwrap` 0.11 or later and without `--network`. Otherwise all Unix sockets are closed to it, because it could reach those of your other programs too. With an older `bwrap`, a run can still write to a named pipe that another program reads.
- On macOS, a run can still lower the priority of your other programs and post notifications. It can't start `ps`, and with `--network`, `curl` fails on HTTPS with a certificate error, while `git` and Bun's `fetch` work.

On Ubuntu 24.04 and later, `bwrap` can fail with `setting up uid map: Permission denied`. Those versions forbid programs to make sandboxes until you allow it with an AppArmor profile for `bwrap` or with `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`.

## Install

You need [Bun](https://bun.sh) 1.4.5 or later. Test files for Vitest also need Vitest 4 or later in your project, or [Vite+](https://viteplus.dev), which contains it. The tool is tested with Vitest 5.1.2 and Vite+ 1.11.1. Python test files need a `.venv` in your project, or `python3` on your `PATH`, or `python` on Windows. On Linux you also need `bwrap`, from the package `bubblewrap`. Blood test files need `blood` there, and the tool is tested with Blood 0.0.28.

```bash
bun add --dev planted-errors
```

## Usage

```text
planted-errors [OPTION...] SOURCE TEST PLANTS_JSON [ROOT] [-- TEST_ARGUMENT...]
planted-errors [OPTION...] --diff A...B [--limit=N] [--seconds=N] [--results=FILE] [--test=FILE...] [ROOT] [-- TEST_ARGUMENT...]
```

`ROOT` is the folder that the tool copies. A relative `SOURCE` or `TEST` starts there. `ROOT` defaults to the folder that holds `SOURCE`, or with `--diff` to the repository. Set it to your project's folder, as the `.` in the example does, when the code or its test imports packages or files from outside the source's folder.

The test runs in the copy of the folder you're in, so it finds the same `bunfig.toml`, `.env` and fixtures as your own test run. If that folder is outside `ROOT`, the test runs in the copy of `ROOT`.

Each entry in `PLANTS_JSON` is `[label, old, new]`. The tool replaces `old` with `new` in `SOURCE`, and `old` must occur there exactly once. Add a path relative to `ROOT` as a fourth item to plant the mistake in another file. To name the test that has to catch the mistake, make the fourth item `{ "test": "its name" }`, with a `"file"` beside it if you need that too.

Run `planted-errors` without arguments to print the full reference.

### Supported test files

A file's name and the modules that it imports itself decide how it runs:

| `TEST`                                                      | Command                                                                              | Failed tests are read from                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `*.py`                                                      | `python3 -I -B -u TEST`, with the Python of `--python` or of `ROOT/.venv`            | a reporter that the tool adds to unittest, or lines that read `FAIL  the name` when the file runs no unittest |
| `*.blood`                                                   | `blood --json test TEST`                                                             | Blood's own report                                                                                            |
| imports `vitest`, `vite-plus/test` or `@effect/vitest`      | `vp test run TEST` when `ROOT` holds Vite+, otherwise `vitest run TEST`, both on Bun | a Vitest reporter that the tool adds                                                                          |
| any other `*.test.*`, `*_test.*`, `*.spec.*`, or `*_spec.*` | `bun test TEST`                                                                      | Bun's `(fail)` lines                                                                                          |
| any other file                                              | `bun TEST`                                                                           | lines that read `FAIL  the name`, and the `(fail)` lines of a `bun test` that it runs                         |

A file that imports `bun:test` never runs under Vitest.

A unittest file has to end with `unittest.main()`, because the tool runs the file itself. `-I` keeps the file's own folder off Python's path, as well as `PYTHONPATH` and packages that you installed with `pip install --user`. The file has to add its folder before it imports your code:

```python
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
```

To run several unittest files, use a Python file that calls `unittest.main(module=None, argv=["", "discover", "-s", "tests"])`. Your file can also use another runner, such as `unittest-xml-reporting`, `absltest` or Django's. A failed test counts only when the unchanged copy ran a test of the same class, because runners make up a failed test for a file that they can't load. The tool can't see the tests of a unittest that runs in another process, so a file that starts one has to print a line that reads `FAIL  the name` itself.

For Blood, `ROOT` is the folder that holds `package.blood`, or the workspace's folder:

```console
$ bunx planted-errors price.blood price_tests.blood plants.json .
```

Blood gets a store and a cache of its own, so a run never stops one of yours. Each later run starts with what the first one compiled.

### Results

| Result                   | Meaning                                                                                                                                                                                                                                 | Counts as caught |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `CAUGHT`                 | A test failed. The line names up to three of the tests that failed, each with the type of its error where the runner tells it. It ends with "but not at an assertion" when all of them stopped at another error, such as a `TypeError`. | yes              |
| `CAUGHT BY ANOTHER TEST` | Tests failed, but not the one that the mistake names.                                                                                                                                                                                   | no               |
| `MISSED`                 | The run passed, so no test noticed the mistake.                                                                                                                                                                                         | no               |
| `CRASHED`                | The run broke or ended early, for example because of an import, a `beforeAll` hook or `process.exit` under `bun test`.                                                                                                                  | no               |
| `TIMED OUT`              | The run took 20 times as long as the unchanged copy, and no test had failed. The limit is at least 2 minutes and at most 30 minutes.                                                                                                    | no               |
| `OUT OF MEMORY`          | The run held four times as much memory as the unchanged copy, and no test had failed. The limit is at least 2 GB.                                                                                                                       | no               |
| `NOT APPLIED`            | `old` doesn't occur exactly once, or `new` is the same text.                                                                                                                                                                            | no               |

Check that the tests named after `CAUGHT` are the ones that cover the planted mistake.

The tool runs the unchanged copy first, and again at the end if it caught a mistake. If that last run fails, something other than a mistake made a test fail, so the tool gives no score.

The exit code is 0 when every mistake was caught and 1 when one wasn't. It is 2 when the arguments are wrong, when the run of the unchanged code fails, or when it runs no test.

## Limits

- `--diff` plants mistakes only in changed lines. To generate them across a whole codebase, use a mutation-testing tool such as [StrykerJS](https://stryker-mutator.io).
- A test that passes only outside the sandbox stops the tool, for example because it needs Git's `user.name` from your `HOME`. Set such things in the test itself, or pass `--no-sandbox`.
- Vitest uses your configuration, except that the tool replaces its reporters. The copies hold your `node_modules` with Vitest's caches, so a run doesn't change the originals.
- On Linux, the copies share the files of your installed packages with the originals. A test can't change the originals. But if you edit a file in `node_modules` while the tool runs, the tests see the edit. `bun install` replaces files instead, so the tests keep the old ones. With `--no-sandbox`, a `bwrap` before 0.11 or a temporary folder on another disk, the copies are full ones.
- Vitest loads a file whose import names an export that is missing. A mistake that removes an export is then `CAUGHT` by the tests that use it, while `bun test` can't load the file and the mistake is `CRASHED`. Vitest also turns `process.exit` inside a test into a failed test, so that mistake is `CAUGHT` too.
- The copies leave out `.git`, `__pycache__` and Python virtual environments. Use `--keep-git` when a test needs the repository's history.
- The tool doesn't run pytest. When your file starts pytest itself, the tool sees only the tests in `unittest.TestCase` classes, but not those in Twisted's own `TestCase`, and no failing `setUpClass`. Pass pytest's exit code on, as in `sys.exit(pytest.main([__file__]))`. Without it, the tool can't stop when a test already fails without a mistake.
- Under pytest, a mistake that makes a whole class skip its tests is `CRASHED`, although pytest passes. If the last test is marked with `pytest.mark.xfail`, the tool takes the unchanged code for failing and stops, so use `unittest.expectedFailure` there.
- Blood runs one test for at most 30 seconds, so a mistake that makes it loop is `CAUGHT`. Blood writes its report when all tests have ended, so if many of them loop, the tool can stop the run first and the mistake is `TIMED OUT`. A shorter limit prevents that, as in `-- --timeout 2`.
- A mistake that Blood refuses to compile is `CRASHED`, also when it is an ownership error that no test looks for. So is a mistake that leaves Blood without a verdict and fails no other test. Examples are a test whose `assume` turns every generated input away, and an endless loop in a test that takes a `std.Tape` or runs under `std.tasks.Tasks.Deterministic`, unless a shorter `--timeout` ends it first.
- Blood counts a test as passed when the code ends the process with exit code 0 during it, so that mistake is `MISSED`.
- A Python test uses your virtual environment itself and not a copy. In the sandbox, it can't install a package there.
- If your project is installed in that environment in editable mode, a process that doesn't find the copy first imports the original code, and every mistake is `MISSED`. This happens to a test without the `sys.path` line above, and to a command of your project that a test starts. For such a command, set `PYTHONPATH` to the folder that holds your code, and the tool points it into the copy. An editable install by `scikit-build-core` wins over both. Install the project without `-e` there, which works only when it has no compiled part.
- unittest counts a test as run when a decorator or `skipTest` skips it. A Python file whose tests are all skipped that way doesn't stop the tool, and every mistake is `MISSED`.
- If a mistake changes the name of a generated unittest class, its tests are new ones, so their failures don't count as caught. The same happens when the names differ from run to run, as when `parameterized_class` gets a `set`.
- The copies hold your other files, `.env` included. They're in your temporary folder, and the tool deletes them when it ends or you press Ctrl-C. `kill -9` on the tool leaves them there, and the next start deletes them. It keeps a leftover copy that you moved, copied or name in its command. Take anything else that you need out of a leftover copy before you start the tool again. On Linux, the package files in its `plant-snapshot-` folder are your originals, so don't edit or test in there. Copy it with `cp -r` first. On macOS and with `--no-sandbox`, `kill -9` leaves the test running too, and the next start deletes the folder under it.
- A test gets nothing on standard input.
- A test changes only its copy when it writes inside `ROOT` through a relative path or a variable such as `PWD`. A test that writes to an absolute path from your code, your tests or `.env`, or to a URL such as `file:///...`, means the original file. The sandbox refuses that, and `--no-sandbox` lets it happen.
- With `--no-sandbox` or `--network`, every run shares what is outside `ROOT`, such as a database. If a test fails before it cleans up there, what it leaves can make the next result wrong. The last run of the unchanged copy notices this only when the leftovers make a test fail.
- An absolute symlink, or one that leads out of `ROOT`, stops the run. In a workspace, use the workspace's folder as `ROOT`.
- A planted mistake can make a test loop and allocate for ever. The tool checks the memory of each run five times a second, so a run can pass the limit for a moment. It doesn't count a process in a process group of its own, such as one started with `detached: true`.
- A stopped run has no exit code, so the tool judges a `bun test` run by its printed lines alone. A passing test that prints a line such as `(fail) my text`, which the unchanged copy doesn't print, then looks like a failed test.
- Vitest reports a failed test a moment after it ends. When a mistake fails one test and makes the next one loop without a pause, that report never comes, and the mistake is `TIMED OUT` instead of `CAUGHT`.
- A loop that JavaScript ends by itself with an error, such as a string that grows too long, can be `CAUGHT` in one run and `OUT OF MEMORY` in the next. It depends on which limit it reaches first.
- On Windows, the tool doesn't limit memory, and it ends only the test itself when it stops a run. A program that the test started runs on.

## Licence

[MIT](LICENSE). The built file contains code from Effect and `@babel/parser`, whose licences are in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

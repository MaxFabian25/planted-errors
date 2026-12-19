# planted-errors

Put one deliberate mistake at a time in a copy of your code, run a test file on each copy, and see which mistakes your tests miss. The tool is written in [Effect](https://effect.website) and runs your tests with `bun test`.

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
CAUGHT never tries again: tries again after a failed request failed
CAUGHT never gives up: gives up on a slow request failed
MISSED leaves a slow request running
2 of 3 plants caught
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

## Install

You need [Bun](https://bun.sh) 1.4.5 or later.

```bash
bun add --dev planted-errors
```

## Usage

```text
planted-errors [--keep-git] [--lint-control=RULE] SOURCE TEST PLANTS_JSON [ROOT] [-- TEST_ARGUMENT...]
```

`ROOT` is the folder that the tool copies. It defaults to the folder that holds `SOURCE`. Set it to your project's folder, as the `.` in the example does, when the code or its test imports packages or files from outside the source's folder.

The test runs in the copy of the folder you're in, so it finds the same `bunfig.toml`, `.env` and fixtures as your own `bun test` run. If that folder is outside `ROOT`, the test runs in the copy of `ROOT`.

Each entry in `PLANTS_JSON` is `[label, old, new]`. The tool replaces `old` with `new` in `SOURCE`, and `old` must occur there exactly once. Add a path relative to `ROOT` as a fourth item to plant the mistake in another file.

Run `planted-errors` without arguments to print the full reference.

### Supported test files

| `TEST`                                            | Command         | Failed tests are read from       |
| ------------------------------------------------- | --------------- | -------------------------------- |
| `*.test.*`, `*_test.*`, `*.spec.*`, or `*_spec.*` | `bun test TEST` | Bun's `(fail)` lines             |
| any other file                                    | `bun TEST`      | lines that read `FAIL  the name` |

### Results

| Result          | Meaning                                                                                               | Counts as caught |
| --------------- | ----------------------------------------------------------------------------------------------------- | ---------------- |
| `CAUGHT`        | A test failed. The line names up to three of the tests that failed.                                   | yes              |
| `MISSED`        | The run passed, so no test noticed the mistake.                                                       | no               |
| `CRASHED`       | The run broke or ended early, for example because of an import, a `beforeAll` hook or `process.exit`. | no               |
| `TIMED OUT`     | The run passed its time limit, and the tool ended it.                                                 | no               |
| `OUT OF MEMORY` | The run passed its memory limit, and the tool ended it.                                               | no               |
| `NOT APPLIED`   | `old` doesn't occur exactly once, or `new` is the same text.                                          | no               |

A mistake can make a test loop forever, so each run with a mistake has two limits:

- **Time:** 30 seconds, 20 times as long as the unchanged copy took, or 10 seconds for each test that passed in it, whichever is longest. It is never more than 30 minutes.
- **Memory:** 2 GB, or twice what the unchanged copy used if that is more. The tool reads the memory about five times a second, so a run can pass the limit for a moment.

Check that the tests named after `CAUGHT` are the ones that cover the planted mistake.

The tool runs the unchanged copy first, and again at the end if it caught a mistake. If that last run fails, something other than a mistake made a test fail, so the tool gives no score.

The exit code is 0 when every mistake was caught and 1 when one wasn't. It is 2 when the arguments are wrong, or when the unchanged code fails its tests or `bun test` runs none of them.

## Limits

- You write each mistake yourself. To generate them across a whole codebase, use a mutation-testing tool such as [StrykerJS](https://stryker-mutator.io).
- `bun test` runs the test files, so settings for Vitest or Jest have no effect.
- The copies leave out `.git`. Use `--keep-git` when a test needs the repository's history.
- The copies hold your other files, `.env` included. They're in your temporary folder, and the tool deletes them when it ends or you press Ctrl-C.
- A test changes only its copy when it writes inside `ROOT` through a relative path or a variable such as `PWD`. A test that writes to an absolute path from your code, your tests or `.env` changes the original file, and so does one that uses a URL such as `file:/...`.
- Every run shares what is outside `ROOT`, such as a database. If a test fails before it cleans up there, what it leaves can make the next result wrong. The last run of the unchanged copy notices this only when the leftovers make a test fail.
- An absolute symlink, or one that leads out of `ROOT`, stops the run. In a workspace, use the workspace's folder as `ROOT`.
- The memory limit works on Linux and macOS. It leaves out a process that a test starts in a process group of its own, for example with `detached: true`.
- The tool hasn't been tested on Windows.

## Licence

[MIT](LICENSE). The built file contains code from Effect, whose licence is in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

# planted-errors

A command-line tool that plants one mistake at a time in a copy of a source file and runs its test file on each copy.

- `src/plant.ts` is the program and holds its usage text. `src/stdio.ts` writes its output. `src/memory.ts` reads how much memory a run holds, on Linux from `/proc` and on macOS from `libproc`. CI runs only on Linux, so run the tests on a Mac after a change to it.
- `tests/plant.test.ts` runs the program on small projects it writes to a temporary folder. One test also runs the built file, so run `bun run build` first. `bun run verify` builds, typechecks, lints and tests.
- `examples/price/` is the Effect example in the README, and a test checks its output. After a change to the output, update the README from what it printed.
- `dist/` is built by `bun run build` and is not committed.
- The built file contains Effect. When the bundled packages change, update `THIRD_PARTY_LICENSES.md`.
- Read `node_modules/effect/AGENTS.md` before you edit Effect code.

# planted-errors

A command-line tool that plants one mistake at a time in a copy of a source file and runs its test file on each copy.

- `src/plant.ts` is the program and holds its usage text. `src/stdio.ts` writes its output. `src/memory.ts` reads the memory of a run. `src/temporary.ts` marks, locks and cleans up the tool's temporary folders. `src/sandbox.ts` holds the sandboxes of Linux and macOS. For Linux, `src/outside.ts` cuts off the sockets and named pipes on the disk, and `src/filter.ts` is the filter of system calls. `src/generate.ts` makes and picks the errors of `--diff`, `src/blood.ts` makes those for Blood, and `src/diff.ts` reads the diff and finds the tests.
- The `planted-error-checks` skill in `MaxFabian25/dotfiles` bundles `src/plant.ts` at a pinned commit and starts it with `runProgram`, so keep that export and its `Program` type working.
- The tests need a working sandbox: `bwrap` on Linux, where `bun run ci:sandbox` sets it up on a CI machine. On Windows they pass `--no-sandbox`.
- `tests/plant.test.ts` runs the program on small projects it writes to a temporary folder. One test also runs the built file, so run `bun run build` first. `bun run verify` builds, typechecks, lints and tests.
- `tests/blood.test.ts` runs only with a `blood` on your `PATH`. CI's `Test (Blood)` job installs the pinned release for it.
- `examples/price/` is the Effect example in the README, and a test checks its output. After a change to the output, update the README from what it printed.
- `dist/` is built by `bun run build` and is not committed.
- To release, merge the new version in `package.json` and wait until `tested` holds that commit. Then run `gh workflow run release.yml --ref tested`. The version is public only after the maintainer approves it under **Staged Packages** on npm. npm accepts the upload only while the package's settings there name `release.yml` of this repository as a trusted publisher. Leave `npm publish` off in that setting, because the approval depends on it.
- The built file contains Effect and `@babel/parser`. When the bundled packages change, update `THIRD_PARTY_LICENSES.md`.
- Read `node_modules/effect/AGENTS.md` before you edit Effect code.

## Goal

[GOALS.md](GOALS.md) has the aim of this project. Where you have the command `agent ops goals`, read what it prints before you choose between two ways or propose new work.
